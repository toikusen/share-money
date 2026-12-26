-- SHARE-001b smoke test: offline members in expenses and settlements.
-- Run ONLY against a local/dev database, never prod (wrapped in BEGIN..ROLLBACK).
--   supabase db reset
--   psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres" \
--     -v ON_ERROR_STOP=1 -f supabase/tests/offline_ledger_smoke.sql
-- Expected output: NOTICE "offline ledger smoke: ALL PASS" and ROLLBACK.

BEGIN;

-- alice = owner (records everything), bob = account member
INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000001', 'alice@smoke.test'),
  ('b0000000-0000-4000-8000-000000000002', 'bob@smoke.test');

INSERT INTO trips (id, name, created_by) VALUES
  ('d0000000-0000-4000-8000-000000000010', 'smoke trip', 'a0000000-0000-4000-8000-000000000001');
INSERT INTO trip_members (trip_id, user_id) VALUES
  ('d0000000-0000-4000-8000-000000000010', 'a0000000-0000-4000-8000-000000000001'),
  ('d0000000-0000-4000-8000-000000000010', 'b0000000-0000-4000-8000-000000000002');

CREATE TEMP TABLE smoke_ids (key text PRIMARY KEY, id uuid);
GRANT ALL ON smoke_ids TO authenticated;

-- Net per member over fully-approved TWD records — what the balance page shows
-- (src/lib/utils/expenses.ts countsTowardBalance + balance.ts).
-- Since 0028 every expense this file creates is approved at once.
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

DO $$ BEGIN
  INSERT INTO smoke_ids VALUES
    ('mom', add_offline_member('d0000000-0000-4000-8000-000000000010', '媽媽')),
    ('dad', add_offline_member('d0000000-0000-4000-8000-000000000010', '爸爸'));
END $$;

-- 1. split to an offline member: fully approved at once → counts in balance
DO $$
DECLARE v_id uuid; v_mom uuid := (SELECT id FROM smoke_ids WHERE key = 'mom');
BEGIN
  v_id := create_expense_with_splits('d0000000-0000-4000-8000-000000000010', 'dinner', 200, 'TWD',
    'a0000000-0000-4000-8000-000000000001', now(),
    jsonb_build_array(
      jsonb_build_object('user_id', 'a0000000-0000-4000-8000-000000000001', 'amount', 100),
      jsonb_build_object('user_id', v_mom, 'amount', 100)));
  INSERT INTO smoke_ids VALUES ('e1', v_id);
  IF EXISTS (SELECT 1 FROM expense_splits WHERE expense_id = v_id AND approval_status <> 'approved') THEN
    RAISE EXCEPTION 'FAIL: offline split not auto-approved';
  END IF;
END $$;

-- 2. offline member as payer
DO $$
DECLARE v_id uuid; v_mom uuid := (SELECT id FROM smoke_ids WHERE key = 'mom');
BEGIN
  v_id := create_expense_with_splits('d0000000-0000-4000-8000-000000000010', 'taxi', 90, 'TWD',
    v_mom, now(),
    jsonb_build_array(
      jsonb_build_object('user_id', 'a0000000-0000-4000-8000-000000000001', 'amount', 45),
      jsonb_build_object('user_id', v_mom, 'amount', 45)));
  IF EXISTS (SELECT 1 FROM expense_splits WHERE expense_id = v_id AND approval_status <> 'approved') THEN
    RAISE EXCEPTION 'FAIL: offline-paid expense not fully approved';
  END IF;
END $$;

-- 3. an account member's split counts at once too (0028)
DO $$
DECLARE v_id uuid; v_mom uuid := (SELECT id FROM smoke_ids WHERE key = 'mom'); v_status text;
BEGIN
  v_id := create_expense_with_splits('d0000000-0000-4000-8000-000000000010', 'snack', 30, 'TWD',
    'a0000000-0000-4000-8000-000000000001', now(),
    jsonb_build_array(
      jsonb_build_object('user_id', 'a0000000-0000-4000-8000-000000000001', 'amount', 10),
      jsonb_build_object('user_id', 'b0000000-0000-4000-8000-000000000002', 'amount', 10),
      jsonb_build_object('user_id', v_mom, 'amount', 10)));
  INSERT INTO smoke_ids VALUES ('e3', v_id);
  SELECT approval_status INTO v_status FROM expense_splits
  WHERE expense_id = v_id AND user_id = 'b0000000-0000-4000-8000-000000000002';
  IF v_status <> 'approved' THEN RAISE EXCEPTION 'FAIL: account split status = %', v_status; END IF;
  SELECT approval_status INTO v_status FROM expense_splits WHERE expense_id = v_id AND user_id = v_mom;
  IF v_status <> 'approved' THEN RAISE EXCEPTION 'FAIL: offline split status = %', v_status; END IF;
END $$;

-- 4. net: alice +200 -100 -45 +30 -10 = 75, mom +90 -100 -45 -10 = -65, bob -10
DO $$
DECLARE v_mom uuid := (SELECT id FROM smoke_ids WHERE key = 'mom'); v_a numeric; v_m numeric;
BEGIN
  SELECT net INTO v_a FROM smoke_net WHERE user_id = 'a0000000-0000-4000-8000-000000000001';
  SELECT net INTO v_m FROM smoke_net WHERE user_id = v_mom;
  IF v_a <> 75 OR v_m <> -65 THEN RAISE EXCEPTION 'FAIL: net alice=% mom=%, want 75/-65', v_a, v_m; END IF;
  IF (SELECT sum(net) FROM smoke_net) <> 0 THEN RAISE EXCEPTION 'FAIL: nets do not add up to 0'; END IF;
END $$;

-- 5. editing keeps every split approved
DO $$
DECLARE v_id uuid := (SELECT id FROM smoke_ids WHERE key = 'e1'); v_mom uuid := (SELECT id FROM smoke_ids WHERE key = 'mom');
BEGIN
  PERFORM update_expense_with_splits(v_id, 'dinner!', 200, 'TWD',
    'a0000000-0000-4000-8000-000000000001', now(),
    jsonb_build_array(
      jsonb_build_object('user_id', 'a0000000-0000-4000-8000-000000000001', 'amount', 100),
      jsonb_build_object('user_id', v_mom, 'amount', 100)));
  IF EXISTS (SELECT 1 FROM expense_splits WHERE expense_id = v_id AND approval_status <> 'approved') THEN
    RAISE EXCEPTION 'FAIL: edit reset a split to pending';
  END IF;
END $$;

-- 6. offline → me: paid_by = mom, created_by = me, my split approved; mom settles to 0
DO $$
DECLARE v_id uuid; v_mom uuid := (SELECT id FROM smoke_ids WHERE key = 'mom');
        v_e expenses%ROWTYPE; v_status text; v_a numeric; v_m numeric;
BEGIN
  v_id := create_settlement('d0000000-0000-4000-8000-000000000010',
    'a0000000-0000-4000-8000-000000000001', 65, 'TWD', now(), v_mom);
  INSERT INTO smoke_ids VALUES ('s_mom_me', v_id);
  SELECT * INTO v_e FROM expenses WHERE id = v_id;
  IF v_e.paid_by <> v_mom OR v_e.created_by <> 'a0000000-0000-4000-8000-000000000001' OR v_e.kind <> 'settlement' THEN
    RAISE EXCEPTION 'FAIL: offline→me settlement row wrong';
  END IF;
  SELECT approval_status INTO v_status FROM expense_splits WHERE expense_id = v_id;
  IF v_status <> 'approved' THEN RAISE EXCEPTION 'FAIL: offline→me split status = %', v_status; END IF;
  IF NOT EXISTS (SELECT 1 FROM activity_logs WHERE action = 'settlement.created'
                 AND details->>'from_user' = v_mom::text) THEN
    RAISE EXCEPTION 'FAIL: settlement.created log lacks from_user';
  END IF;

  SELECT net INTO v_a FROM smoke_net WHERE user_id = 'a0000000-0000-4000-8000-000000000001';
  SELECT net INTO v_m FROM smoke_net WHERE user_id = v_mom;
  IF v_a <> 10 OR v_m <> 0 THEN RAISE EXCEPTION 'FAIL: after settle alice=% mom=%, want 10/0', v_a, v_m; END IF;
END $$;

-- 7. me → offline: receiver split approved at once
DO $$
DECLARE v_id uuid; v_status text;
BEGIN
  v_id := create_settlement('d0000000-0000-4000-8000-000000000010',
    (SELECT id FROM smoke_ids WHERE key = 'mom'), 20, 'TWD', now());
  INSERT INTO smoke_ids VALUES ('s_me_mom', v_id);
  SELECT approval_status INTO v_status FROM expense_splits WHERE expense_id = v_id;
  IF v_status <> 'approved' THEN RAISE EXCEPTION 'FAIL: me→offline split status = %', v_status; END IF;
END $$;

-- 8. both offline → SETTLE_OFFLINE_BOTH
DO $$ BEGIN
  PERFORM create_settlement('d0000000-0000-4000-8000-000000000010',
    (SELECT id FROM smoke_ids WHERE key = 'dad'), 10, 'TWD', now(),
    (SELECT id FROM smoke_ids WHERE key = 'mom'));
  RAISE EXCEPTION 'FAIL: no error raised (both offline case)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%SETTLE_OFFLINE_BOTH%' THEN RAISE; END IF;
END $$;

-- 9. caller must be a party; an account can't be recorded as payer by someone else
DO $$ BEGIN
  PERFORM create_settlement('d0000000-0000-4000-8000-000000000010',
    'a0000000-0000-4000-8000-000000000001', 10, 'TWD', now(),
    'b0000000-0000-4000-8000-000000000002');
  RAISE EXCEPTION 'FAIL: no error raised (account payer case)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%SETTLE_NOT_PARTY%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  PERFORM create_settlement('d0000000-0000-4000-8000-000000000010',
    'b0000000-0000-4000-8000-000000000002', 10, 'TWD', now(),
    (SELECT id FROM smoke_ids WHERE key = 'mom'));
  RAISE EXCEPTION 'FAIL: no error raised (offline→other account case)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%SETTLE_NOT_PARTY%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  PERFORM create_settlement('d0000000-0000-4000-8000-000000000010',
    (SELECT id FROM smoke_ids WHERE key = 'mom'), 10, 'TWD', now(),
    (SELECT id FROM smoke_ids WHERE key = 'mom'));
  RAISE EXCEPTION 'FAIL: no error raised (offline self case)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%SETTLE_SELF%' THEN RAISE; END IF;
END $$;

-- 10. account → account settlement still needs the receiver (old 5-arg call shape)
DO $$
DECLARE v_id uuid; v_status text;
BEGIN
  v_id := create_settlement(p_trip_id => 'd0000000-0000-4000-8000-000000000010',
    p_to_user => 'b0000000-0000-4000-8000-000000000002', p_amount => 15,
    p_currency => 'TWD', p_paid_at => now());
  INSERT INTO smoke_ids VALUES ('s_me_bob', v_id);
  SELECT approval_status INTO v_status FROM expense_splits WHERE expense_id = v_id;
  IF v_status <> 'pending' THEN RAISE EXCEPTION 'FAIL: account settlement status = %', v_status; END IF;
END $$;

-- bob confirms it
SELECT set_config('request.jwt.claims',
  '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
SELECT approve_expense((SELECT id FROM smoke_ids WHERE key = 's_me_bob'));
SELECT set_config('request.jwt.claims',
  '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- 11. confirmed account↔account settlement: still locked (RPC and direct DELETE)
DO $$ BEGIN
  PERFORM delete_expense((SELECT id FROM smoke_ids WHERE key = 's_me_bob'));
  RAISE EXCEPTION 'FAIL: no error raised (confirmed account settlement case)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%SETTLEMENT_CONFIRMED%' THEN RAISE; END IF;
END $$;
DELETE FROM expenses WHERE id = (SELECT id FROM smoke_ids WHERE key = 's_me_bob');
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM expenses WHERE id = (SELECT id FROM smoke_ids WHERE key = 's_me_bob')) THEN
    RAISE EXCEPTION 'FAIL: RLS let a confirmed account settlement be deleted';
  END IF;
END $$;

-- 12. approved settlements with an offline party stay deletable (RPC and direct DELETE)
DO $$
DECLARE v_id uuid := (SELECT id FROM smoke_ids WHERE key = 's_mom_me');
BEGIN
  PERFORM delete_expense(v_id);
  IF EXISTS (SELECT 1 FROM expenses WHERE id = v_id) THEN RAISE EXCEPTION 'FAIL: offline→me not deleted'; END IF;
  IF NOT EXISTS (SELECT 1 FROM activity_logs WHERE action = 'settlement.deleted'
                 AND details->>'from_user' = (SELECT id FROM smoke_ids WHERE key = 'mom')::text) THEN
    RAISE EXCEPTION 'FAIL: settlement.deleted log lacks from_user';
  END IF;
END $$;
DELETE FROM expenses WHERE id = (SELECT id FROM smoke_ids WHERE key = 's_me_mom');
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM expenses WHERE id = (SELECT id FROM smoke_ids WHERE key = 's_me_mom')) THEN
    RAISE EXCEPTION 'FAIL: RLS blocked deleting a me→offline settlement';
  END IF;
END $$;

DO $$ BEGIN RAISE NOTICE 'offline ledger smoke: ALL PASS'; END $$;

ROLLBACK;
