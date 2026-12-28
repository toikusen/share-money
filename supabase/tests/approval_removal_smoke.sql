-- SHARE-APPROVAL-1 smoke test (migration 0028 and its rollback): expenses count
-- without approval, settlements still need the receiver.
-- Run ONLY against a local/dev database, never prod (wrapped in BEGIN..ROLLBACK).
--   supabase/tests/run_local.sh approval_removal_smoke
-- Expected output: NOTICE "approval removal smoke: ALL PASS" and ROLLBACK.
-- Sections 3 and 6 run the real migration and rollback files over old data.

BEGIN;

-- alice = owner and creator, bob = account member, carol = account member
INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000001', 'alice@smoke.test'),
  ('b0000000-0000-4000-8000-000000000002', 'bob@smoke.test'),
  ('c0000000-0000-4000-8000-000000000003', 'carol@smoke.test');
INSERT INTO trips (id, name, created_by) VALUES
  ('d0000000-0000-4000-8000-000000000010', 'smoke trip', 'a0000000-0000-4000-8000-000000000001');
INSERT INTO trip_members (trip_id, user_id) VALUES
  ('d0000000-0000-4000-8000-000000000010', 'a0000000-0000-4000-8000-000000000001'),
  ('d0000000-0000-4000-8000-000000000010', 'b0000000-0000-4000-8000-000000000002'),
  ('d0000000-0000-4000-8000-000000000010', 'c0000000-0000-4000-8000-000000000003');

CREATE TEMP TABLE smoke_ids (key text PRIMARY KEY, id uuid);
GRANT ALL ON smoke_ids TO authenticated;

-- Net per member, the rule of countsTowardBalance (src/lib/utils/expenses.ts).
CREATE TEMP VIEW smoke_net AS
WITH counted AS (
  SELECT e.* FROM expenses e
  WHERE e.trip_id = 'd0000000-0000-4000-8000-000000000010'
    AND NOT EXISTS (SELECT 1 FROM expense_splits s WHERE s.expense_id = e.id
                    AND (s.approval_status = 'rejected'
                         OR (e.kind = 'settlement' AND s.approval_status <> 'approved')))
)
SELECT tm.user_id,
       coalesce((SELECT sum(amount) FROM counted WHERE paid_by = tm.user_id), 0)
     - coalesce((SELECT sum(s.amount) FROM expense_splits s JOIN counted c ON c.id = s.expense_id
                 WHERE s.user_id = tm.user_id), 0) AS net
FROM trip_members tm WHERE tm.trip_id = 'd0000000-0000-4000-8000-000000000010';
GRANT SELECT ON smoke_net TO authenticated;

-- status of one member's split, e.g. pg_temp.st('new', 'b0…02')
CREATE FUNCTION pg_temp.st(p_key text, p_user uuid) RETURNS text LANGUAGE sql AS $$
  SELECT approval_status FROM expense_splits
  WHERE expense_id = (SELECT id FROM smoke_ids WHERE key = p_key) AND user_id = p_user;
$$;

-- ------------------------------------------------------------
-- 1. a new expense counts at once, for account and guest members alike
-- ------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE
  v_a uuid := 'a0000000-0000-4000-8000-000000000001';
  v_b uuid := 'b0000000-0000-4000-8000-000000000002';
  v_t uuid := 'd0000000-0000-4000-8000-000000000010';
  v_g uuid;
BEGIN
  v_g := add_offline_member(v_t, '媽媽');
  INSERT INTO smoke_ids VALUES ('guest', v_g), ('new',
    create_expense_with_splits(v_t, 'dinner', 300, 'TWD', v_a, now(),
      jsonb_build_array(jsonb_build_object('user_id', v_a, 'amount', 100),
                        jsonb_build_object('user_id', v_b, 'amount', 100),
                        jsonb_build_object('user_id', v_g, 'amount', 100))));
  IF EXISTS (SELECT 1 FROM expense_splits WHERE expense_id = (SELECT id FROM smoke_ids WHERE key = 'new')
             AND approval_status <> 'approved') THEN
    RAISE EXCEPTION 'FAIL: a new expense still waits for approval';
  END IF;
  IF (SELECT net FROM smoke_net WHERE user_id = v_a) <> 200
     OR (SELECT net FROM smoke_net WHERE user_id = v_b) <> -100
     OR (SELECT net FROM smoke_net WHERE user_id = v_g) <> -100
     OR (SELECT sum(net) FROM smoke_net) <> 0 THEN
    RAISE EXCEPTION 'FAIL: new expense not in the balance';
  END IF;
END $$;

-- ------------------------------------------------------------
-- 2. an edit counts at once and is logged; only the creator may edit or delete
-- ------------------------------------------------------------
DO $$
DECLARE
  v_a uuid := 'a0000000-0000-4000-8000-000000000001';
  v_b uuid := 'b0000000-0000-4000-8000-000000000002';
  v_id uuid := (SELECT id FROM smoke_ids WHERE key = 'new');
BEGIN
  PERFORM update_expense_with_splits(v_id, 'dinner', 200, 'TWD', v_a, now(),
    jsonb_build_array(jsonb_build_object('user_id', v_a, 'amount', 100),
                      jsonb_build_object('user_id', v_b, 'amount', 100)));
  IF pg_temp.st('new', v_b) <> 'approved' OR (SELECT net FROM smoke_net WHERE user_id = v_b) <> -100 THEN
    RAISE EXCEPTION 'FAIL: an edited expense waits for approval';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM activity_logs WHERE action = 'expense.updated' AND actor_id = v_a
                 AND (details->'old'->>'amount')::numeric = 300) THEN
    RAISE EXCEPTION 'FAIL: edit not logged';
  END IF;
END $$;
SELECT set_config('request.jwt.claims',
  '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
DO $$ BEGIN
  PERFORM update_expense_with_splits((SELECT id FROM smoke_ids WHERE key = 'new'), 'x', 1, 'TWD',
    'b0000000-0000-4000-8000-000000000002', now(),
    '[{"user_id":"a0000000-0000-4000-8000-000000000001","amount":1}]'::jsonb);
  RAISE EXCEPTION 'FAIL: another member edited the expense';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE '%NOT_OWNER%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  PERFORM delete_expense((SELECT id FROM smoke_ids WHERE key = 'new'));
  RAISE EXCEPTION 'FAIL: another member deleted the expense';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE '%NOT_OWNER%' THEN RAISE; END IF;
END $$;

-- ------------------------------------------------------------
-- 3. old data through the real migration
-- ------------------------------------------------------------
RESET ROLE;
INSERT INTO smoke_ids VALUES
  ('old_ok',   'e0000000-0000-4000-8000-000000000001'),
  ('old_pend', 'e0000000-0000-4000-8000-000000000002'),
  ('old_rej',  'e0000000-0000-4000-8000-000000000003'),
  ('set_pend', 'e0000000-0000-4000-8000-000000000004'),
  ('set_ok',   'e0000000-0000-4000-8000-000000000005'),
  ('set_rej',  'e0000000-0000-4000-8000-000000000006');
INSERT INTO expenses (id, trip_id, title, amount, currency, paid_by, created_by, kind)
SELECT i.id, 'd0000000-0000-4000-8000-000000000010', i.key, v.amount, 'TWD', v.payer::uuid, v.payer::uuid, v.kind
FROM smoke_ids i JOIN (VALUES
  ('old_ok',    60, 'a0000000-0000-4000-8000-000000000001', 'expense'),
  ('old_pend',  90, 'a0000000-0000-4000-8000-000000000001', 'expense'),
  ('old_rej',  900, 'a0000000-0000-4000-8000-000000000001', 'expense'),
  ('set_pend',  10, 'b0000000-0000-4000-8000-000000000002', 'settlement'),
  ('set_ok',    20, 'b0000000-0000-4000-8000-000000000002', 'settlement'),
  ('set_rej',   30, 'b0000000-0000-4000-8000-000000000002', 'settlement')
) v(key, amount, payer, kind) ON v.key = i.key;
INSERT INTO expense_splits (expense_id, user_id, amount, approval_status)
SELECT i.id, v.member::uuid, v.amount, v.status
FROM smoke_ids i JOIN (VALUES
  ('old_ok',   'a0000000-0000-4000-8000-000000000001',  30, 'approved'),
  ('old_ok',   'b0000000-0000-4000-8000-000000000002',  30, 'approved'),
  ('old_pend', 'a0000000-0000-4000-8000-000000000001',  30, 'approved'),
  ('old_pend', 'b0000000-0000-4000-8000-000000000002',  30, 'pending'),
  ('old_pend', 'c0000000-0000-4000-8000-000000000003',  30, 'pending'),
  ('old_rej',  'a0000000-0000-4000-8000-000000000001', 300, 'approved'),
  ('old_rej',  'b0000000-0000-4000-8000-000000000002', 300, 'rejected'),
  ('old_rej',  'c0000000-0000-4000-8000-000000000003', 300, 'pending'),
  ('set_pend', 'a0000000-0000-4000-8000-000000000001',  10, 'pending'),
  ('set_ok',   'a0000000-0000-4000-8000-000000000001',  20, 'approved'),
  ('set_rej',  'a0000000-0000-4000-8000-000000000001',  30, 'rejected')
) v(key, member, amount, status) ON v.key = i.key;

CREATE TEMP TABLE splits_before AS SELECT * FROM expense_splits;
CREATE TEMP TABLE expenses_before AS SELECT * FROM expenses;

\ir ../migrations/0028_remove_expense_approval.sql

DO $$
DECLARE
  v_a uuid := 'a0000000-0000-4000-8000-000000000001';
  v_b uuid := 'b0000000-0000-4000-8000-000000000002';
  v_c uuid := 'c0000000-0000-4000-8000-000000000003';
  v_changed int;
BEGIN
  -- exactly the two pending splits of old_pend changed, and nothing but their status
  SELECT count(*) INTO v_changed FROM expense_splits s JOIN splits_before b USING (expense_id, user_id)
  WHERE to_jsonb(s) <> to_jsonb(b);
  IF v_changed <> 2 OR pg_temp.st('old_pend', v_b) <> 'approved' OR pg_temp.st('old_pend', v_c) <> 'approved' THEN
    RAISE EXCEPTION 'FAIL: migration changed % splits, want the 2 pending ones', v_changed;
  END IF;
  IF EXISTS (SELECT 1 FROM expense_splits s JOIN splits_before b USING (expense_id, user_id)
             WHERE to_jsonb(s) - 'approval_status' <> to_jsonb(b) - 'approval_status')
     OR (SELECT count(*) FROM expense_splits) <> (SELECT count(*) FROM splits_before)
     OR EXISTS (SELECT 1 FROM expenses e FULL JOIN expenses_before b ON b.id = e.id
                WHERE to_jsonb(e) - 'version' IS DISTINCT FROM to_jsonb(b) - 'version') THEN
    RAISE EXCEPTION 'FAIL: migration touched more than approval_status';
  END IF;
  IF pg_temp.st('old_rej', v_b) <> 'rejected' OR pg_temp.st('old_rej', v_c) <> 'pending' THEN
    RAISE EXCEPTION 'FAIL: migration touched a rejected expense';
  END IF;
  IF pg_temp.st('set_pend', v_a) <> 'pending' OR pg_temp.st('set_rej', v_a) <> 'rejected' THEN
    RAISE EXCEPTION 'FAIL: migration touched a settlement';
  END IF;

  -- backup: every non-approved expense split, no settlement
  IF (SELECT count(*) FROM expense_approval_backup_0028) <> 4
     OR (SELECT count(*) FROM expense_approval_backup_0028 WHERE converted) <> 2 THEN
    RAISE EXCEPTION 'FAIL: backup incomplete';
  END IF;

  -- new 200 (a,b) + old_ok 60 (a,b) + old_pend 90 (a,b,c) + set_ok b→a 20
  IF (SELECT net FROM smoke_net WHERE user_id = v_a) <> 170
     OR (SELECT net FROM smoke_net WHERE user_id = v_b) <> -140
     OR (SELECT net FROM smoke_net WHERE user_id = v_c) <> -30
     OR (SELECT sum(net) FROM smoke_net) <> 0 THEN
    RAISE EXCEPTION 'FAIL: balance after migration is %',
      (SELECT jsonb_object_agg(user_id, net) FROM smoke_net);
  END IF;
END $$;

-- ------------------------------------------------------------
-- 4. expenses can no longer be approved or rejected; settlements still can
-- ------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
DO $$ BEGIN
  PERFORM 1 FROM expense_approval_backup_0028;
  RAISE EXCEPTION 'FAIL: the backup table is readable by users';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
DO $$ BEGIN
  PERFORM reject_expense((SELECT id FROM smoke_ids WHERE key = 'old_ok'));
  RAISE EXCEPTION 'FAIL: an expense can still be rejected';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE '%EXPENSE_APPROVAL_REMOVED%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  PERFORM reject_expense(gen_random_uuid());
  RAISE EXCEPTION 'FAIL: rejecting an unknown id succeeded';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE '%EXPENSE_APPROVAL_REMOVED%' THEN RAISE; END IF;
END $$;
-- carol's leftover pending split sits in a rejected expense: nothing may move it
SELECT set_config('request.jwt.claims',
  '{"sub":"c0000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
DO $$ BEGIN
  IF approve_expense((SELECT id FROM smoke_ids WHERE key = 'old_rej')) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: approve_expense acted on an expense';
  END IF;
  PERFORM approve_all_pending();
  IF pg_temp.st('old_rej', 'c0000000-0000-4000-8000-000000000003') <> 'pending' THEN
    RAISE EXCEPTION 'FAIL: approve-all touched an expense';
  END IF;
  IF get_pending_review_count() <> 0 THEN RAISE EXCEPTION 'FAIL: badge counts an expense'; END IF;
END $$;

SELECT set_config('request.jwt.claims',
  '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE v_a uuid := 'a0000000-0000-4000-8000-000000000001';
BEGIN
  IF get_pending_review_count() <> 1 THEN
    RAISE EXCEPTION 'FAIL: badge = %, want 1 pending settlement', get_pending_review_count();
  END IF;
  IF approve_expense((SELECT id FROM smoke_ids WHERE key = 'set_pend')) IS NULL THEN
    RAISE EXCEPTION 'FAIL: the receiver cannot confirm a settlement';
  END IF;
  IF pg_temp.st('set_pend', v_a) <> 'approved' OR (SELECT net FROM smoke_net WHERE user_id = v_a) <> 160 THEN
    RAISE EXCEPTION 'FAIL: confirmed settlement not in the balance';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM activity_logs WHERE action = 'settlement.confirmed' AND actor_id = v_a
                 AND (details->>'amount')::numeric = 10) THEN
    RAISE EXCEPTION 'FAIL: confirmation not logged';
  END IF;
  IF EXISTS (SELECT 1 FROM activity_logs WHERE action IN ('expense.approved', 'expense.rejected')) THEN
    RAISE EXCEPTION 'FAIL: expense approval still writes log rows';
  END IF;
END $$;

-- a confirmed settlement stays locked, for the RPC and for a direct DELETE
SELECT set_config('request.jwt.claims',
  '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
DO $$ BEGIN
  PERFORM delete_expense((SELECT id FROM smoke_ids WHERE key = 'set_pend'));
  RAISE EXCEPTION 'FAIL: a confirmed settlement was deleted';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE '%SETTLEMENT_CONFIRMED%' THEN RAISE; END IF;
END $$;
DELETE FROM expenses WHERE id = (SELECT id FROM smoke_ids WHERE key = 'set_ok');
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM expenses WHERE id = (SELECT id FROM smoke_ids WHERE key = 'set_ok')) THEN
    RAISE EXCEPTION 'FAIL: RLS let a confirmed settlement be deleted';
  END IF;
END $$;

-- ------------------------------------------------------------
-- 5. running the migration again changes nothing
-- ------------------------------------------------------------
RESET ROLE;
CREATE TEMP TABLE splits_after AS SELECT * FROM expense_splits;
\ir ../migrations/0028_remove_expense_approval.sql
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM expense_splits s JOIN splits_after b USING (expense_id, user_id)
             WHERE to_jsonb(s) <> to_jsonb(b))
     OR (SELECT count(*) FROM expense_approval_backup_0028 WHERE converted) <> 2 THEN
    RAISE EXCEPTION 'FAIL: the migration is not idempotent';
  END IF;
END $$;

-- ------------------------------------------------------------
-- 6. rollback: exactly the converted splits wait again, and approval works
-- ------------------------------------------------------------
-- newest first: each rollback refuses to run while the next migration is in place
\ir ../rollback/0030_merge_offline_member.sql
\ir ../rollback/0029_join_as_offline_member.sql
\ir ../rollback/0028_remove_expense_approval.sql
DO $$
DECLARE
  v_a uuid := 'a0000000-0000-4000-8000-000000000001';
  v_b uuid := 'b0000000-0000-4000-8000-000000000002';
  v_c uuid := 'c0000000-0000-4000-8000-000000000003';
BEGIN
  IF pg_temp.st('old_pend', v_a) <> 'approved' OR pg_temp.st('old_pend', v_b) <> 'pending'
     OR pg_temp.st('old_pend', v_c) <> 'pending' THEN
    RAISE EXCEPTION 'FAIL: rollback did not restore the pending splits';
  END IF;
  IF EXISTS (SELECT 1 FROM expense_splits s JOIN splits_after b USING (expense_id, user_id)
             WHERE s.expense_id <> (SELECT id FROM smoke_ids WHERE key = 'old_pend')
               AND to_jsonb(s) <> to_jsonb(b)) THEN
    RAISE EXCEPTION 'FAIL: rollback changed other splits';
  END IF;
END $$;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
DO $$
DECLARE v_id uuid;
BEGIN
  IF get_pending_review_count() <> 1 THEN RAISE EXCEPTION 'FAIL: rolled-back badge wrong'; END IF;
  PERFORM approve_expense((SELECT id FROM smoke_ids WHERE key = 'old_pend'));
  IF pg_temp.st('old_pend', 'b0000000-0000-4000-8000-000000000002') <> 'approved' THEN
    RAISE EXCEPTION 'FAIL: rolled-back approve_expense does not approve';
  END IF;
  v_id := create_expense_with_splits('d0000000-0000-4000-8000-000000000010', 'tea', 10, 'TWD',
    'b0000000-0000-4000-8000-000000000002', now(),
    '[{"user_id":"a0000000-0000-4000-8000-000000000001","amount":10}]'::jsonb);
  IF (SELECT approval_status FROM expense_splits WHERE expense_id = v_id) <> 'pending' THEN
    RAISE EXCEPTION 'FAIL: rolled-back create does not wait for approval';
  END IF;
  INSERT INTO smoke_ids VALUES ('tea', v_id);
END $$;

-- ------------------------------------------------------------
-- 7. migrate again after a rollback; then a rejected expense comes back into
--    the balance only when its creator edits it
-- ------------------------------------------------------------
RESET ROLE;
\ir ../migrations/0028_remove_expense_approval.sql
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE
  v_a uuid := 'a0000000-0000-4000-8000-000000000001';
  v_b uuid := 'b0000000-0000-4000-8000-000000000002';
  v_c uuid := 'c0000000-0000-4000-8000-000000000003';
  v_before numeric := (SELECT net FROM smoke_net WHERE user_id = 'c0000000-0000-4000-8000-000000000003');
BEGIN
  IF pg_temp.st('old_pend', v_c) <> 'approved' OR pg_temp.st('tea', v_a) <> 'approved' THEN
    RAISE EXCEPTION 'FAIL: second migration left a pending expense';
  END IF;
  IF pg_temp.st('old_rej', v_b) <> 'rejected' THEN RAISE EXCEPTION 'FAIL: rejected expense lost its state'; END IF;
  PERFORM update_expense_with_splits((SELECT id FROM smoke_ids WHERE key = 'old_rej'), 'corrected', 50, 'TWD', v_a, now(),
    jsonb_build_array(jsonb_build_object('user_id', v_c, 'amount', 50)));
  IF (SELECT net FROM smoke_net WHERE user_id = v_c) <> v_before - 50 OR (SELECT sum(net) FROM smoke_net) <> 0 THEN
    RAISE EXCEPTION 'FAIL: corrected expense not in the balance';
  END IF;
END $$;

DO $$ BEGIN RAISE NOTICE 'approval removal smoke: ALL PASS'; END $$;

ROLLBACK;
