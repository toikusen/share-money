-- SHARE-001f smoke test: undoing a wrong binding.
-- Run ONLY against a local/dev database, never prod (wrapped in BEGIN..ROLLBACK).
--   supabase db reset
--   psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres" \
--     -v ON_ERROR_STOP=1 -f supabase/tests/member_unbind_smoke.sql
-- Expected output: NOTICE "member unbind smoke: ALL PASS" and ROLLBACK.
-- Mutation checks: drop the "created_by = v_owner" UPDATE from unbind_member,
-- or set approval_status = 'approved' unconditionally,
-- and re-run; this file must then FAIL.

BEGIN;

-- alice = owner, bob = member, carol = the wrongly bound account
INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000001', 'alice@smoke.test'),
  ('b0000000-0000-4000-8000-000000000002', 'bob@smoke.test'),
  ('c0000000-0000-4000-8000-000000000003', 'carol@smoke.test');
INSERT INTO trips (id, name, created_by) VALUES
  ('d0000000-0000-4000-8000-000000000010', 'smoke trip', 'a0000000-0000-4000-8000-000000000001');
INSERT INTO trip_members (trip_id, user_id) VALUES
  ('d0000000-0000-4000-8000-000000000010', 'a0000000-0000-4000-8000-000000000001'),
  ('d0000000-0000-4000-8000-000000000010', 'b0000000-0000-4000-8000-000000000002');

CREATE TEMP TABLE smoke_ids (key text PRIMARY KEY, id uuid);
GRANT ALL ON smoke_ids TO authenticated;

-- Everything in trip 10 that binding touches, as rows (bound/unbound logs excluded:
-- they are the new history this feature adds).
CREATE TEMP VIEW smoke_state AS
SELECT 'e:' || e.id || ':' || e.paid_by || ':' || e.created_by || ':' || e.amount AS r
  FROM expenses e WHERE e.trip_id = 'd0000000-0000-4000-8000-000000000010'
UNION ALL
SELECT 's:' || s.expense_id || ':' || s.user_id || ':' || s.amount || ':' || s.approval_status
  FROM expense_splits s JOIN expenses e ON e.id = s.expense_id
  WHERE e.trip_id = 'd0000000-0000-4000-8000-000000000010'
UNION ALL
SELECT 'm:' || tm.user_id || ':' || p.display_name || ':' || coalesce(p.offline_trip_id::text, '-')
  FROM trip_members tm JOIN profiles p ON p.id = tm.user_id
  WHERE tm.trip_id = 'd0000000-0000-4000-8000-000000000010'
UNION ALL
SELECT 'a:' || a.id || ':' || a.details::text
  FROM activity_logs a WHERE a.trip_id = 'd0000000-0000-4000-8000-000000000010'
  AND a.action NOT IN ('member.bound', 'member.unbound');
CREATE TEMP TABLE smoke_before (r text);
GRANT SELECT ON smoke_state TO authenticated;
GRANT ALL ON smoke_before TO authenticated;

CREATE TEMP VIEW smoke_net AS
WITH approved AS (
  SELECT e.* FROM expenses e
  WHERE e.trip_id = 'd0000000-0000-4000-8000-000000000010'
    AND NOT EXISTS (SELECT 1 FROM expense_splits s
                    WHERE s.expense_id = e.id AND s.approval_status <> 'approved')
)
SELECT tm.user_id,
       coalesce((SELECT sum(amount) FROM approved WHERE paid_by = tm.user_id), 0)
     - coalesce((SELECT sum(s.amount) FROM expense_splits s JOIN approved a ON a.id = s.expense_id
                 WHERE s.user_id = tm.user_id), 0) AS net
FROM trip_members tm WHERE tm.trip_id = 'd0000000-0000-4000-8000-000000000010';
GRANT SELECT ON smoke_net TO authenticated;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- ---------- fixture: 媽媽 with ledger rows, 爸爸 for the merge case ----------
DO $$
DECLARE
  v_a uuid := 'a0000000-0000-4000-8000-000000000001';
  v_b uuid := 'b0000000-0000-4000-8000-000000000002';
  v_t uuid := 'd0000000-0000-4000-8000-000000000010';
  v_mom uuid; v_dad uuid;
BEGIN
  v_mom := add_offline_member(v_t, '媽媽');
  v_dad := add_offline_member(v_t, '爸爸');
  INSERT INTO smoke_ids VALUES ('mom', v_mom), ('dad', v_dad);
  PERFORM create_expense_with_splits(v_t, 'dinner', 300, 'TWD', v_a, now(),
    jsonb_build_array(jsonb_build_object('user_id', v_a, 'amount', 150),
                      jsonb_build_object('user_id', v_mom, 'amount', 150)));
  PERFORM create_expense_with_splits(v_t, 'taxi', 90, 'TWD', v_mom, now(),
    jsonb_build_array(jsonb_build_object('user_id', v_a, 'amount', 45),
                      jsonb_build_object('user_id', v_mom, 'amount', 45)));
  PERFORM create_settlement(v_t, v_a, 20, 'TWD', now(), v_mom);
  PERFORM create_expense_with_splits(v_t, 'lunch', 60, 'TWD', v_a, now(),
    jsonb_build_array(jsonb_build_object('user_id', v_a, 'amount', 30),
                      jsonb_build_object('user_id', v_dad, 'amount', 30)));
  INSERT INTO smoke_ids VALUES ('tok_mom', create_member_claim(v_mom)), ('tok_dad', create_member_claim(v_dad));
END $$;
INSERT INTO smoke_before SELECT r FROM smoke_state;

-- carol binds 媽媽
SELECT set_config('request.jwt.claims',
  '{"sub":"c0000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
SELECT claim_offline_member((SELECT id FROM smoke_ids WHERE key = 'tok_mom'));

-- 1. only the creator unbinds
SELECT set_config('request.jwt.claims',
  '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
DO $$ BEGIN
  PERFORM unbind_member('d0000000-0000-4000-8000-000000000010', 'c0000000-0000-4000-8000-000000000003');
  RAISE EXCEPTION 'FAIL: no error raised (non-owner unbind)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%NOT_OWNER%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  PERFORM trip_member_bindings('d0000000-0000-4000-8000-000000000010');
  RAISE EXCEPTION 'FAIL: no error raised (non-owner bindings list)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%NOT_OWNER%' THEN RAISE; END IF;
END $$;

-- 2. bind → unbind restores every row exactly (ids, names, approvals, details)
SELECT set_config('request.jwt.claims',
  '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE v_n int;
BEGIN
  IF (SELECT count(*) FROM trip_member_bindings('d0000000-0000-4000-8000-000000000010')
      WHERE user_id = 'c0000000-0000-4000-8000-000000000003' AND offline_name = '媽媽' AND NOT merged) <> 1 THEN
    RAISE EXCEPTION 'FAIL: bindings list missing carol';
  END IF;
  PERFORM unbind_member('d0000000-0000-4000-8000-000000000010', 'c0000000-0000-4000-8000-000000000003');
  SELECT count(*) INTO v_n FROM (
    (SELECT r FROM smoke_before EXCEPT ALL SELECT r FROM smoke_state)
    UNION ALL
    (SELECT r FROM smoke_state EXCEPT ALL SELECT r FROM smoke_before)) d;
  IF v_n <> 0 THEN RAISE EXCEPTION 'FAIL: % rows differ from before binding', v_n; END IF;
  IF NOT is_offline_member((SELECT id FROM smoke_ids WHERE key = 'mom')) THEN
    RAISE EXCEPTION 'FAIL: placeholder not flagged offline again';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM activity_logs WHERE action = 'member.unbound'
                 AND details->>'offline_name' = '媽媽'
                 AND details->>'user_id' = 'c0000000-0000-4000-8000-000000000003') THEN
    RAISE EXCEPTION 'FAIL: member.unbound not logged';
  END IF;
  IF (SELECT net FROM smoke_net WHERE user_id = (SELECT id FROM smoke_ids WHERE key = 'mom')) <> -85 THEN
    RAISE EXCEPTION 'FAIL: mom net after unbind';  -- 90 - 150 - 45 + 20 (paid back)
  END IF;
END $$;

-- 3. bind again; carol records an expense; unbind → she is out and can't touch it
DO $$ BEGIN
  INSERT INTO smoke_ids VALUES ('tok_mom2', create_member_claim((SELECT id FROM smoke_ids WHERE key = 'mom')));
END $$;
SELECT set_config('request.jwt.claims',
  '{"sub":"c0000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
SELECT claim_offline_member((SELECT id FROM smoke_ids WHERE key = 'tok_mom2'));
DO $$
DECLARE v_c uuid := 'c0000000-0000-4000-8000-000000000003';
BEGIN
  INSERT INTO smoke_ids VALUES ('x', create_expense_with_splits('d0000000-0000-4000-8000-000000000010',
    'carol snack', 40, 'TWD', v_c, now(),
    jsonb_build_array(jsonb_build_object('user_id', v_c, 'amount', 20),
                      jsonb_build_object('user_id', 'a0000000-0000-4000-8000-000000000001', 'amount', 20))));
END $$;
SELECT set_config('request.jwt.claims',
  '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT unbind_member('d0000000-0000-4000-8000-000000000010', 'c0000000-0000-4000-8000-000000000003');

DO $$
DECLARE v_x expenses%ROWTYPE; v_mom uuid := (SELECT id FROM smoke_ids WHERE key = 'mom');
BEGIN
  SELECT * INTO v_x FROM expenses WHERE id = (SELECT id FROM smoke_ids WHERE key = 'x');
  IF v_x.paid_by <> v_mom OR v_x.created_by <> 'a0000000-0000-4000-8000-000000000001' THEN
    RAISE EXCEPTION 'FAIL: carol expense not handed back (paid_by %, created_by %)', v_x.paid_by, v_x.created_by;
  END IF;
  IF EXISTS (SELECT 1 FROM expense_splits WHERE expense_id = v_x.id AND user_id = v_mom AND approval_status <> 'approved') THEN
    RAISE EXCEPTION 'FAIL: placeholder split not approved after unbind';
  END IF;
END $$;

SELECT set_config('request.jwt.claims',
  '{"sub":"c0000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
DO $$
DECLARE v_x uuid := (SELECT id FROM smoke_ids WHERE key = 'x'); v_n int;
BEGIN
  IF EXISTS (SELECT 1 FROM trip_members
             WHERE trip_id = 'd0000000-0000-4000-8000-000000000010'
               AND user_id = 'c0000000-0000-4000-8000-000000000003') THEN
    RAISE EXCEPTION 'FAIL: carol still a member';
  END IF;
  -- RLS: she no longer sees the trip at all
  SELECT count(*) INTO v_n FROM expenses WHERE trip_id = 'd0000000-0000-4000-8000-000000000010';
  IF v_n <> 0 THEN RAISE EXCEPTION 'FAIL: carol still reads % expenses', v_n; END IF;

  BEGIN
    PERFORM update_expense_with_splits(v_x, 'hijack', 40, 'TWD', 'c0000000-0000-4000-8000-000000000003', now(),
      jsonb_build_array(jsonb_build_object('user_id', 'c0000000-0000-4000-8000-000000000003', 'amount', 40)));
    RAISE EXCEPTION 'FAIL: no error raised (edit after unbind)';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%NOT_OWNER%' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM delete_expense(v_x);
    RAISE EXCEPTION 'FAIL: no error raised (delete after unbind)';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%NOT_OWNER%' THEN RAISE; END IF;
  END;
END $$;
DELETE FROM expenses WHERE id = (SELECT id FROM smoke_ids WHERE key = 'x');
RESET ROLE;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM expenses WHERE id = (SELECT id FROM smoke_ids WHERE key = 'x') AND title = 'carol snack') THEN
    RAISE EXCEPTION 'FAIL: carol changed or deleted her old expense after unbind';
  END IF;
END $$;
SET LOCAL ROLE authenticated;

-- 4. merges from before 0030 (nothing saved) are refused; unknown bindings too.
--    Undoing newer ones: merge_smoke.sql.
RESET ROLE;
SELECT bind_offline_member('d0000000-0000-4000-8000-000000000010', (SELECT id FROM smoke_ids WHERE key = 'dad'),
                           'b0000000-0000-4000-8000-000000000002');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
DO $$ BEGIN
  PERFORM unbind_member('d0000000-0000-4000-8000-000000000010', 'b0000000-0000-4000-8000-000000000002');
  RAISE EXCEPTION 'FAIL: no error raised (merged unbind)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%MERGED_BINDING%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  PERFORM unbind_member('d0000000-0000-4000-8000-000000000010', 'a0000000-0000-4000-8000-000000000001');
  RAISE EXCEPTION 'FAIL: no error raised (not bound)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%NOT_BOUND%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = 'd0000000-0000-4000-8000-000000000010'
                 AND user_id = 'b0000000-0000-4000-8000-000000000002') THEN
    RAISE EXCEPTION 'FAIL: refused unbind still removed bob';
  END IF;
END $$;

-- 5. unbind keeps disputes: rejected stays rejected (expense and settlement,
--    and the settlement stays deletable); pending becomes approved (8-6).
--    Since 0028 only old data has a rejected expense, so that one is set by hand.
DO $$ BEGIN
  INSERT INTO smoke_ids VALUES ('tok_mom3', create_member_claim((SELECT id FROM smoke_ids WHERE key = 'mom')));
END $$;
SELECT set_config('request.jwt.claims',
  '{"sub":"c0000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
SELECT claim_offline_member((SELECT id FROM smoke_ids WHERE key = 'tok_mom3'));
SELECT set_config('request.jwt.claims',
  '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE
  v_a uuid := 'a0000000-0000-4000-8000-000000000001';
  v_c uuid := 'c0000000-0000-4000-8000-000000000003';
  v_t uuid := 'd0000000-0000-4000-8000-000000000010';
BEGIN
  INSERT INTO smoke_ids VALUES
    ('rej_exp', create_expense_with_splits(v_t, 'disputed', 100, 'TWD', v_a, now(),
      jsonb_build_array(jsonb_build_object('user_id', v_a, 'amount', 50),
                        jsonb_build_object('user_id', v_c, 'amount', 50)))),
    ('rej_set', create_settlement(v_t, v_c, 30, 'TWD', now())),
    ('pend_set', create_settlement(v_t, v_c, 40, 'TWD', now()));
END $$;
SELECT set_config('request.jwt.claims',
  '{"sub":"c0000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
SELECT reject_expense((SELECT id FROM smoke_ids WHERE key = 'rej_set'));
RESET ROLE;
UPDATE expense_splits SET approval_status = 'rejected'
WHERE expense_id = (SELECT id FROM smoke_ids WHERE key = 'rej_exp')
  AND user_id = 'c0000000-0000-4000-8000-000000000003';
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT unbind_member('d0000000-0000-4000-8000-000000000010', 'c0000000-0000-4000-8000-000000000003');
DO $$
DECLARE v_mom uuid := (SELECT id FROM smoke_ids WHERE key = 'mom'); v_s text;
BEGIN
  SELECT approval_status INTO v_s FROM expense_splits
  WHERE expense_id = (SELECT id FROM smoke_ids WHERE key = 'rej_exp') AND user_id = v_mom;
  IF v_s IS DISTINCT FROM 'rejected' THEN RAISE EXCEPTION 'FAIL: rejected expense split became %', v_s; END IF;
  SELECT approval_status INTO v_s FROM expense_splits
  WHERE expense_id = (SELECT id FROM smoke_ids WHERE key = 'rej_set') AND user_id = v_mom;
  IF v_s IS DISTINCT FROM 'rejected' THEN RAISE EXCEPTION 'FAIL: rejected settlement split became %', v_s; END IF;
  SELECT approval_status INTO v_s FROM expense_splits
  WHERE expense_id = (SELECT id FROM smoke_ids WHERE key = 'pend_set') AND user_id = v_mom;
  IF v_s IS DISTINCT FROM 'approved' THEN RAISE EXCEPTION 'FAIL: pending split became %', v_s; END IF;

  PERFORM delete_expense((SELECT id FROM smoke_ids WHERE key = 'rej_set'));
  IF EXISTS (SELECT 1 FROM expenses WHERE id = (SELECT id FROM smoke_ids WHERE key = 'rej_set')) THEN
    RAISE EXCEPTION 'FAIL: rejected settlement not deletable after unbind';
  END IF;
END $$;

DO $$ BEGIN RAISE NOTICE 'member unbind smoke: ALL PASS'; END $$;

ROLLBACK;
