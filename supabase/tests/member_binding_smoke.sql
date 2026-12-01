-- SHARE-001d smoke test: claim links, binding and merging offline members.
-- Run ONLY against a local/dev database, never prod (wrapped in BEGIN..ROLLBACK).
--   supabase db reset
--   psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres" \
--     -v ON_ERROR_STOP=1 -f supabase/tests/member_binding_smoke.sql
-- Expected output: NOTICE "member binding smoke: ALL PASS" and ROLLBACK.
-- Mutation check: drop "AND c.expires_at > now()" from claim_offline_member
-- (or the merge DELETE) and re-run; this file must then FAIL.

BEGIN;

-- alice = owner, bob = member, carol / dave = accounts outside the trip
INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000001', 'alice@smoke.test'),
  ('b0000000-0000-4000-8000-000000000002', 'bob@smoke.test'),
  ('c0000000-0000-4000-8000-000000000003', 'carol@smoke.test'),
  ('e0000000-0000-4000-8000-000000000004', 'dave@smoke.test');

INSERT INTO trips (id, name, created_by) VALUES
  ('d0000000-0000-4000-8000-000000000010', '過年家族帳', 'a0000000-0000-4000-8000-000000000001'),
  ('d0000000-0000-4000-8000-000000000020', 'other trip', 'a0000000-0000-4000-8000-000000000001');
INSERT INTO trip_members (trip_id, user_id) VALUES
  ('d0000000-0000-4000-8000-000000000010', 'a0000000-0000-4000-8000-000000000001'),
  ('d0000000-0000-4000-8000-000000000010', 'b0000000-0000-4000-8000-000000000002'),
  ('d0000000-0000-4000-8000-000000000020', 'a0000000-0000-4000-8000-000000000001');

CREATE TEMP TABLE smoke_ids (key text PRIMARY KEY, id uuid);
CREATE TEMP TABLE smoke_before (user_id uuid PRIMARY KEY, net numeric);
CREATE TEMP TABLE smoke_other (snap text);
GRANT ALL ON smoke_ids, smoke_before, smoke_other TO authenticated;

-- Net per participant over fully-approved expenses of trip 10 — the balance
-- page rule (approvedExpenseIds + balance.ts). Keyed by anyone referenced.
CREATE TEMP VIEW smoke_net AS
WITH approved AS (
  SELECT e.* FROM expenses e
  WHERE e.trip_id = 'd0000000-0000-4000-8000-000000000010'
    AND NOT EXISTS (SELECT 1 FROM expense_splits s
                    WHERE s.expense_id = e.id AND s.approval_status <> 'approved')
), people AS (
  SELECT paid_by AS user_id FROM approved
  UNION SELECT s.user_id FROM expense_splits s JOIN approved a ON a.id = s.expense_id
)
SELECT p.user_id,
       coalesce((SELECT sum(amount) FROM approved WHERE paid_by = p.user_id), 0)
     - coalesce((SELECT sum(s.amount) FROM expense_splits s JOIN approved a ON a.id = s.expense_id
                 WHERE s.user_id = p.user_id), 0) AS net
FROM people p;
GRANT SELECT ON smoke_net TO authenticated;

-- Everything trip 20 owns, as one string: must not change at all.
CREATE TEMP VIEW smoke_other_now AS
SELECT md5(
  coalesce((SELECT string_agg(e::text, '|' ORDER BY e.id) FROM expenses e
            WHERE e.trip_id = 'd0000000-0000-4000-8000-000000000020'), '') ||
  coalesce((SELECT string_agg(s::text, '|' ORDER BY s.expense_id, s.user_id) FROM expense_splits s
            JOIN expenses e ON e.id = s.expense_id
            WHERE e.trip_id = 'd0000000-0000-4000-8000-000000000020'), '') ||
  coalesce((SELECT string_agg(a.details::text, '|' ORDER BY a.id) FROM activity_logs a
            WHERE a.trip_id = 'd0000000-0000-4000-8000-000000000020'), '') ||
  coalesce((SELECT string_agg(tm.user_id::text, '|' ORDER BY tm.user_id) FROM trip_members tm
            WHERE tm.trip_id = 'd0000000-0000-4000-8000-000000000020'), '')) AS snap;
GRANT SELECT ON smoke_other_now TO authenticated;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- ---------- fixture ----------
DO $$
DECLARE
  v_a uuid := 'a0000000-0000-4000-8000-000000000001';
  v_b uuid := 'b0000000-0000-4000-8000-000000000002';
  v_t uuid := 'd0000000-0000-4000-8000-000000000010';
  v_mom uuid; v_dad uuid; v_gran uuid;
BEGIN
  v_mom := add_offline_member(v_t, '媽媽');
  v_dad := add_offline_member(v_t, '爸爸');
  v_gran := add_offline_member('d0000000-0000-4000-8000-000000000020', '阿嬤');
  INSERT INTO smoke_ids VALUES ('mom', v_mom), ('dad', v_dad), ('gran', v_gran);

  INSERT INTO smoke_ids VALUES ('e1', create_expense_with_splits(v_t, 'dinner', 300, 'TWD', v_a, now(),
    jsonb_build_array(jsonb_build_object('user_id', v_a, 'amount', 100),
                      jsonb_build_object('user_id', v_b, 'amount', 100),
                      jsonb_build_object('user_id', v_mom, 'amount', 100))));
  PERFORM create_expense_with_splits(v_t, 'taxi', 90, 'TWD', v_mom, now(),
    jsonb_build_array(jsonb_build_object('user_id', v_a, 'amount', 45),
                      jsonb_build_object('user_id', v_mom, 'amount', 45)));
  INSERT INTO smoke_ids VALUES ('e3', create_expense_with_splits(v_t, 'lunch', 60, 'TWD', v_a, now(),
    jsonb_build_array(jsonb_build_object('user_id', v_b, 'amount', 30),
                      jsonb_build_object('user_id', v_dad, 'amount', 30))));
  PERFORM create_settlement(v_t, v_a, 20, 'TWD', now(), v_mom);  -- mom → alice
  -- the other trip has its own offline member with ledger rows
  PERFORM create_expense_with_splits('d0000000-0000-4000-8000-000000000020', 'tea', 50, 'TWD', v_gran, now(),
    jsonb_build_array(jsonb_build_object('user_id', v_a, 'amount', 25),
                      jsonb_build_object('user_id', v_gran, 'amount', 25)));
END $$;

SELECT set_config('request.jwt.claims',
  '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
SELECT approve_expense((SELECT id FROM smoke_ids WHERE key = 'e1'));
SELECT approve_expense((SELECT id FROM smoke_ids WHERE key = 'e3'));

INSERT INTO smoke_before SELECT user_id, net FROM smoke_net;
INSERT INTO smoke_other SELECT snap FROM smoke_other_now;

-- 1. only the trip creator issues links
DO $$ BEGIN
  PERFORM create_member_claim((SELECT id FROM smoke_ids WHERE key = 'mom'));
  RAISE EXCEPTION 'FAIL: no error raised (non-owner claim link)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%NOT_OWNER%' THEN RAISE; END IF;
END $$;
SELECT set_config('request.jwt.claims',
  '{"sub":"c0000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
DO $$ BEGIN
  PERFORM create_member_claim((SELECT id FROM smoke_ids WHERE key = 'mom'));
  RAISE EXCEPTION 'FAIL: no error raised (outsider claim link)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%NOT_MEMBER%' THEN RAISE; END IF;
END $$;

-- 2. claim tables are RPC-only (no direct read, even of one's own link)
DO $$ BEGIN
  PERFORM 1 FROM member_claims;
  RAISE EXCEPTION 'FAIL: member_claims readable by authenticated';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
DO $$ BEGIN
  PERFORM 1 FROM member_bindings;
  RAISE EXCEPTION 'FAIL: member_bindings readable by authenticated';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;

-- 3. re-issuing kills the old token
SELECT set_config('request.jwt.claims',
  '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
DO $$ BEGIN
  INSERT INTO smoke_ids VALUES ('tok_old', create_member_claim((SELECT id FROM smoke_ids WHERE key = 'mom')));
  INSERT INTO smoke_ids VALUES ('tok_mom', create_member_claim((SELECT id FROM smoke_ids WHERE key = 'mom')));
END $$;
SELECT set_config('request.jwt.claims',
  '{"sub":"c0000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
DO $$ BEGIN
  PERFORM claim_offline_member((SELECT id FROM smoke_ids WHERE key = 'tok_old'));
  RAISE EXCEPTION 'FAIL: no error raised (re-issued old token)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%INVALID_CLAIM%' THEN RAISE; END IF;
END $$;

-- 4. peek: name, member, count, caller's current name — no trip id, no ledger rows
DO $$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM peek_member_claim((SELECT id FROM smoke_ids WHERE key = 'tok_mom'));
  IF r.trip_name <> '過年家族帳' OR r.member_name <> '媽媽' OR r.expense_count <> 3 OR r.current_name IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: peek returned %', r;
  END IF;
  IF r::text LIKE '%d0000000-0000-4000-8000-000000000010%' THEN RAISE EXCEPTION 'FAIL: peek leaks trip id'; END IF;
END $$;
DO $$ BEGIN
  IF (SELECT array_agg(n ORDER BY n) FROM unnest((SELECT proargnames FROM pg_proc WHERE proname = 'peek_member_claim')) n)
     <> ARRAY['current_name', 'expense_count', 'member_name', 'p_token', 'trip_name'] THEN
    RAISE EXCEPTION 'FAIL: peek_member_claim output columns changed';
  END IF;
END $$;

-- 5. carol (new account) binds 媽媽: placeholder id gone from trip 10, nets carried over
DO $$
DECLARE
  r record;
  v_c uuid := 'c0000000-0000-4000-8000-000000000003';
  v_mom uuid := (SELECT id FROM smoke_ids WHERE key = 'mom');
  v_t uuid := 'd0000000-0000-4000-8000-000000000010';
  v_diff int;
BEGIN
  SELECT * INTO r FROM claim_offline_member((SELECT id FROM smoke_ids WHERE key = 'tok_mom'));
  IF r.trip_id <> v_t OR r.offline_name <> '媽媽' OR r.merged THEN RAISE EXCEPTION 'FAIL: claim returned %', r; END IF;

  IF EXISTS (SELECT 1 FROM expenses WHERE trip_id = v_t AND (paid_by = v_mom OR created_by = v_mom))
     OR EXISTS (SELECT 1 FROM expense_splits s JOIN expenses e ON e.id = s.expense_id
                WHERE e.trip_id = v_t AND s.user_id = v_mom)
     OR EXISTS (SELECT 1 FROM activity_logs WHERE trip_id = v_t AND details::text LIKE '%' || v_mom || '%')
     OR EXISTS (SELECT 1 FROM trip_members WHERE trip_id = v_t AND user_id = v_mom) THEN
    RAISE EXCEPTION 'FAIL: placeholder id still referenced in trip';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = v_t AND user_id = v_c) THEN
    RAISE EXCEPTION 'FAIL: carol not a member after binding';
  END IF;
  IF is_offline_member(v_mom) THEN RAISE EXCEPTION 'FAIL: placeholder still flagged offline'; END IF;

  -- same nets, mom's now under carol
  SELECT count(*) INTO v_diff FROM (
    SELECT CASE WHEN user_id = v_mom THEN v_c ELSE user_id END AS user_id, net FROM smoke_before
    EXCEPT SELECT user_id, net FROM smoke_net) d;
  IF v_diff <> 0 OR (SELECT count(*) FROM smoke_net) <> (SELECT count(*) FROM smoke_before) THEN
    RAISE EXCEPTION 'FAIL: nets changed after binding';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM activity_logs WHERE trip_id = v_t AND action = 'member.bound'
                 AND details->>'user_id' = v_c::text AND details->>'offline_name' = '媽媽'
                 AND details->>'merged' = 'false') THEN
    RAISE EXCEPTION 'FAIL: member.bound not logged';
  END IF;
END $$;

-- 6. the link is one-time
SELECT set_config('request.jwt.claims',
  '{"sub":"e0000000-0000-4000-8000-000000000004","role":"authenticated"}', true);
DO $$ BEGIN
  PERFORM claim_offline_member((SELECT id FROM smoke_ids WHERE key = 'tok_mom'));
  RAISE EXCEPTION 'FAIL: no error raised (second use)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%INVALID_CLAIM%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  PERFORM peek_member_claim((SELECT id FROM smoke_ids WHERE key = 'tok_mom'));
  RAISE EXCEPTION 'FAIL: no error raised (peek used token)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%INVALID_CLAIM%' THEN RAISE; END IF;
END $$;

-- 7. expired link
SELECT set_config('request.jwt.claims',
  '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
DO $$ BEGIN
  INSERT INTO smoke_ids VALUES ('tok_dad_old', create_member_claim((SELECT id FROM smoke_ids WHERE key = 'dad')));
END $$;
RESET ROLE;
UPDATE member_claims SET expires_at = now() - interval '1 second'
WHERE token = (SELECT id FROM smoke_ids WHERE key = 'tok_dad_old');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"e0000000-0000-4000-8000-000000000004","role":"authenticated"}', true);
DO $$ BEGIN
  PERFORM claim_offline_member((SELECT id FROM smoke_ids WHERE key = 'tok_dad_old'));
  RAISE EXCEPTION 'FAIL: no error raised (expired)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%INVALID_CLAIM%' THEN RAISE; END IF;
END $$;

-- 8. one account binds one member per trip
SELECT set_config('request.jwt.claims',
  '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
DO $$ BEGIN
  INSERT INTO smoke_ids VALUES ('tok_dad', create_member_claim((SELECT id FROM smoke_ids WHERE key = 'dad')));
END $$;
SELECT set_config('request.jwt.claims',
  '{"sub":"c0000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
DO $$ BEGIN
  PERFORM claim_offline_member((SELECT id FROM smoke_ids WHERE key = 'tok_dad'));
  RAISE EXCEPTION 'FAIL: no error raised (second binding)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%ALREADY_BOUND_ANOTHER%' THEN RAISE; END IF;
END $$;

-- 9. bob (already a member) merges 爸爸: one split row per expense, totals kept
SELECT set_config('request.jwt.claims',
  '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
DO $$
DECLARE r record; v_e3 uuid := (SELECT id FROM smoke_ids WHERE key = 'e3');
BEGIN
  SELECT * INTO r FROM peek_member_claim((SELECT id FROM smoke_ids WHERE key = 'tok_dad'));
  IF r.current_name IS NULL OR r.expense_count <> 1 THEN RAISE EXCEPTION 'FAIL: merge peek returned %', r; END IF;

  SELECT * INTO r FROM claim_offline_member((SELECT id FROM smoke_ids WHERE key = 'tok_dad'));
  IF NOT r.merged THEN RAISE EXCEPTION 'FAIL: merge not detected'; END IF;

  IF (SELECT count(*) FROM expense_splits WHERE expense_id = v_e3) <> 1
     OR (SELECT amount FROM expense_splits WHERE expense_id = v_e3
         AND user_id = 'b0000000-0000-4000-8000-000000000002') <> 60
     OR (SELECT sum(amount) FROM expense_splits WHERE expense_id = v_e3)
        <> (SELECT amount FROM expenses WHERE id = v_e3) THEN
    RAISE EXCEPTION 'FAIL: merged splits not folded into one row';
  END IF;
  IF (SELECT approval_status FROM expense_splits WHERE expense_id = v_e3) <> 'approved' THEN
    RAISE EXCEPTION 'FAIL: merged split lost its approval';
  END IF;
  -- bob's net = bob's + 爸爸's
  IF (SELECT net FROM smoke_net WHERE user_id = 'b0000000-0000-4000-8000-000000000002')
     <> (SELECT sum(net) FROM smoke_before
         WHERE user_id IN ('b0000000-0000-4000-8000-000000000002', (SELECT id FROM smoke_ids WHERE key = 'dad'))) THEN
    RAISE EXCEPTION 'FAIL: merged net wrong';
  END IF;
  IF (SELECT count(*) FROM trip_members WHERE trip_id = 'd0000000-0000-4000-8000-000000000010') <> 3 THEN
    RAISE EXCEPTION 'FAIL: member count after merge';
  END IF;
END $$;

-- 10. the other trip is untouched (its own offline member stays offline)
DO $$ BEGIN
  IF (SELECT snap FROM smoke_other_now) <> (SELECT snap FROM smoke_other) THEN
    RAISE EXCEPTION 'FAIL: other trip changed';
  END IF;
  IF NOT is_offline_member((SELECT id FROM smoke_ids WHERE key = 'gran')) THEN
    RAISE EXCEPTION 'FAIL: other trip offline member lost its flag';
  END IF;
END $$;

DO $$ BEGIN RAISE NOTICE 'member binding smoke: ALL PASS'; END $$;

ROLLBACK;
