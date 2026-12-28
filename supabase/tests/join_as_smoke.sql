-- SHARE-MERGE-2 smoke test: pick 「你是裡面的哪一位」 while joining by invite link.
-- Run ONLY against a local/dev database, never prod (wrapped in BEGIN..ROLLBACK):
--   supabase/tests/run_local.sh join_as_smoke
-- Expected output: NOTICE "join as smoke: ALL PASS" and ROLLBACK.
-- Two-connection cases (two people picking at once, bind vs ledger writes)
-- are in bind_race.sh.

BEGIN;

-- alice = creator, bob = member, carol / dave = joining
INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000001', 'alice@smoke.test'),
  ('b0000000-0000-4000-8000-000000000002', 'bob@smoke.test'),
  ('c0000000-0000-4000-8000-000000000003', 'carol@smoke.test'),
  ('e0000000-0000-4000-8000-000000000004', 'dave@smoke.test');
INSERT INTO trips (id, name, created_by, invite_token, foreign_currency, exchange_rate) VALUES
  ('d0000000-0000-4000-8000-000000000010', 'trip', 'a0000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000010', 'JPY', 0.2137),
  ('d0000000-0000-4000-8000-000000000020', 'other', 'a0000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000020', NULL, NULL);
INSERT INTO trip_members (trip_id, user_id) VALUES
  ('d0000000-0000-4000-8000-000000000010', 'a0000000-0000-4000-8000-000000000001'),
  ('d0000000-0000-4000-8000-000000000010', 'b0000000-0000-4000-8000-000000000002'),
  ('d0000000-0000-4000-8000-000000000020', 'a0000000-0000-4000-8000-000000000001');

CREATE TEMP TABLE ids (key text PRIMARY KEY, id uuid);
CREATE TEMP TABLE before (user_id uuid, currency text, net numeric);
CREATE TEMP TABLE before_rows (r text);
-- Net per person and currency over everything that counts, like balance.ts.
CREATE TEMP VIEW net AS
WITH counted AS (
  SELECT e.* FROM expenses e WHERE e.trip_id = 'd0000000-0000-4000-8000-000000000010'
    AND NOT EXISTS (SELECT 1 FROM expense_splits s WHERE s.expense_id = e.id AND s.approval_status <> 'approved')
), moves AS (
  SELECT paid_by AS user_id, currency, amount FROM counted
  UNION ALL SELECT s.user_id, c.currency, -s.amount FROM expense_splits s JOIN counted c ON c.id = s.expense_id
) SELECT user_id, currency, sum(amount) AS net FROM moves GROUP BY 1, 2;
CREATE TEMP VIEW ledger_rows AS
SELECT e.id || ':' || e.paid_by || ':' || e.amount AS r FROM expenses e WHERE e.trip_id = 'd0000000-0000-4000-8000-000000000010'
UNION ALL SELECT s.expense_id || ':' || s.user_id || ':' || s.amount || ':' || s.approval_status
FROM expense_splits s JOIN expenses e ON e.id = s.expense_id WHERE e.trip_id = 'd0000000-0000-4000-8000-000000000010';
GRANT ALL ON ids, before, before_rows TO authenticated, anon;
GRANT SELECT ON net, ledger_rows TO authenticated, anon;

CREATE FUNCTION pg_temp.act(p uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', p, 'role', 'authenticated')::text, true) $$;
CREATE FUNCTION pg_temp.k(p text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM ids WHERE key = p $$;
-- Runs p_sql, which must fail with exactly p_code.
CREATE FUNCTION pg_temp.fails(p_sql text, p_code text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_err text;
BEGIN
  BEGIN EXECUTE p_sql; EXCEPTION WHEN OTHERS THEN v_err := SQLERRM; END;
  IF v_err IS DISTINCT FROM p_code THEN RAISE EXCEPTION 'FAIL: % → %, expected %', p_sql, coalesce(v_err, 'no error'), p_code; END IF;
END $$;

SET LOCAL ROLE authenticated;
SELECT pg_temp.act('a0000000-0000-4000-8000-000000000001');
DO $$
DECLARE
  v_a uuid := 'a0000000-0000-4000-8000-000000000001'; v_b uuid := 'b0000000-0000-4000-8000-000000000002';
  v_t uuid := 'd0000000-0000-4000-8000-000000000010'; v_mom uuid; v_dad uuid;
BEGIN
  v_mom := add_offline_member(v_t, '媽媽'); v_dad := add_offline_member(v_t, '爸爸');
  INSERT INTO ids VALUES ('mom', v_mom), ('dad', v_dad), ('gran', add_offline_member('d0000000-0000-4000-8000-000000000020', '阿嬤'));
  PERFORM create_expense_with_splits(v_t, 'dinner', 1000, 'JPY', v_a, now(), jsonb_build_array(
    jsonb_build_object('user_id', v_a, 'amount', 250), jsonb_build_object('user_id', v_b, 'amount', 250),
    jsonb_build_object('user_id', v_mom, 'amount', 250), jsonb_build_object('user_id', v_dad, 'amount', 250)));
  PERFORM create_expense_with_splits(v_t, 'taxi', 90.5, 'TWD', v_mom, now(), jsonb_build_array(
    jsonb_build_object('user_id', v_b, 'amount', 45.25), jsonb_build_object('user_id', v_mom, 'amount', 45.25)));
  PERFORM create_settlement(v_t, v_mom, 20, 'TWD', now());
  PERFORM create_settlement(v_t, v_b, 5, 'TWD', now());  -- pending, does not count
END $$;
INSERT INTO before SELECT * FROM net;
INSERT INTO before_rows SELECT * FROM ledger_rows;

-- 1. who can list: token holders only; names and counts, nothing else
SELECT pg_temp.act('c0000000-0000-4000-8000-000000000003');
DO $$ BEGIN
  IF (SELECT array_agg(member_name || expense_count ORDER BY member_name) FROM peek_trip_invite('10000000-0000-4000-8000-000000000010'))
     IS DISTINCT FROM ARRAY['媽媽3', '爸爸1'] THEN
    RAISE EXCEPTION 'FAIL: peek returned %', (SELECT array_agg(p::text) FROM peek_trip_invite('10000000-0000-4000-8000-000000000010') p);
  END IF;
  IF (SELECT proargnames FROM pg_proc WHERE proname = 'peek_trip_invite')
     <> ARRAY['p_invite_token', 'offline_id', 'member_name', 'expense_count'] THEN
    RAISE EXCEPTION 'FAIL: peek_trip_invite output columns changed';
  END IF;
  IF EXISTS (SELECT 1 FROM profiles WHERE id = pg_temp.k('mom')) THEN RAISE EXCEPTION 'FAIL: readable without the token'; END IF;
END $$;
SELECT pg_temp.fails($q$SELECT peek_trip_invite('99999999-0000-4000-8000-000000000099')$q$, 'INVALID_TOKEN');
SELECT pg_temp.fails($q$SELECT peek_trip_invite(NULL)$q$, 'INVALID_TOKEN');
-- an existing member has nothing to pick
SELECT pg_temp.act('b0000000-0000-4000-8000-000000000002');
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM peek_trip_invite('10000000-0000-4000-8000-000000000010')) THEN RAISE EXCEPTION 'FAIL: member gets a list'; END IF;
END $$;

-- 2. grants: the core is not callable by any client role, the rest not by anon
DO $$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF has_function_privilege(r, 'bind_offline_member(uuid,uuid,uuid)', 'EXECUTE') THEN RAISE EXCEPTION 'FAIL: % can bind directly', r; END IF;
  END LOOP;
  IF has_function_privilege('anon', 'peek_trip_invite(uuid)', 'EXECUTE') OR has_function_privilege('anon', 'join_trip_as(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: anon can call the invite RPCs';
  END IF;
END $$;

-- 3. refused, called directly without the page
SELECT pg_temp.fails($q$SELECT join_trip_as('10000000-0000-4000-8000-000000000010', pg_temp.k('mom'))$q$, 'ALREADY_MEMBER');
SELECT pg_temp.act('c0000000-0000-4000-8000-000000000003');
SELECT pg_temp.fails($q$SELECT join_trip_as('99999999-0000-4000-8000-000000000099', pg_temp.k('mom'))$q$, 'INVALID_TOKEN');
SELECT pg_temp.fails($q$SELECT join_trip_as('10000000-0000-4000-8000-000000000010', pg_temp.k('gran'))$q$, 'MEMBER_UNAVAILABLE');
SELECT pg_temp.fails($q$SELECT join_trip_as('10000000-0000-4000-8000-000000000010', 'b0000000-0000-4000-8000-000000000002')$q$, 'MEMBER_UNAVAILABLE');
SELECT pg_temp.fails($q$SELECT join_trip_as('10000000-0000-4000-8000-000000000010', gen_random_uuid())$q$, 'MEMBER_UNAVAILABLE');
SELECT pg_temp.fails($q$SELECT join_trip_as('10000000-0000-4000-8000-000000000010', NULL)$q$, 'MEMBER_UNAVAILABLE');
SELECT set_config('request.jwt.claims', '{}', true);
SELECT pg_temp.fails($q$SELECT join_trip_as('10000000-0000-4000-8000-000000000010', pg_temp.k('mom'))$q$, 'NOT_AUTHENTICATED');
SELECT pg_temp.fails($q$SELECT peek_trip_invite('10000000-0000-4000-8000-000000000010')$q$, 'NOT_AUTHENTICATED');
RESET ROLE;
DO $$ BEGIN
  IF (SELECT count(*) FROM trip_members WHERE trip_id = 'd0000000-0000-4000-8000-000000000010') <> 4
     OR EXISTS (SELECT r FROM before_rows EXCEPT SELECT r FROM ledger_rows) THEN RAISE EXCEPTION 'FAIL: a refused pick changed something'; END IF;
END $$;
SET LOCAL ROLE authenticated;

-- 4. carol is 媽媽: everyone else's balance identical, sum 0, 媽媽 gone, no extra person
SELECT pg_temp.act('c0000000-0000-4000-8000-000000000003');
DO $$ DECLARE r record; v_c uuid := 'c0000000-0000-4000-8000-000000000003'; BEGIN
  SELECT * INTO r FROM join_trip_as('10000000-0000-4000-8000-000000000010', pg_temp.k('mom'));
  IF r.trip_id <> 'd0000000-0000-4000-8000-000000000010' OR r.offline_name <> '媽媽' OR r.already_done THEN RAISE EXCEPTION 'FAIL: returned %', r; END IF;
  IF EXISTS ((SELECT CASE WHEN user_id = pg_temp.k('mom') THEN v_c ELSE user_id END, currency, net FROM before EXCEPT SELECT * FROM net)
             UNION ALL (SELECT * FROM net EXCEPT SELECT CASE WHEN user_id = pg_temp.k('mom') THEN v_c ELSE user_id END, currency, net FROM before)) THEN
    RAISE EXCEPTION 'FAIL: balances changed';
  END IF;
  IF EXISTS (SELECT 1 FROM net GROUP BY currency HAVING sum(net) <> 0) THEN RAISE EXCEPTION 'FAIL: balances do not add up to 0'; END IF;
  IF (SELECT count(*) FROM trip_members WHERE trip_id = r.trip_id) <> 4
     OR EXISTS (SELECT 1 FROM trip_members WHERE user_id = pg_temp.k('mom')) THEN RAISE EXCEPTION 'FAIL: member list'; END IF;
  IF (SELECT count(*) FROM activity_logs WHERE action = 'member.bound' AND details->>'user_id' = v_c::text AND details->>'offline_name' = '媽媽') <> 1 THEN
    RAISE EXCEPTION 'FAIL: not logged';
  END IF;
  -- 5. double click / retry: same answer, no second log
  SELECT * INTO r FROM join_trip_as('10000000-0000-4000-8000-000000000010', pg_temp.k('mom'));
  IF NOT r.already_done OR (SELECT count(*) FROM activity_logs WHERE action = 'member.bound') <> 1 THEN RAISE EXCEPTION 'FAIL: retry not idempotent'; END IF;
END $$;
SELECT pg_temp.fails($q$SELECT join_trip_as('10000000-0000-4000-8000-000000000010', pg_temp.k('dad'))$q$, 'ALREADY_MEMBER');

-- 6. dave is late: 媽媽 is taken; he can still pick 爸爸 or join as new
SELECT pg_temp.act('e0000000-0000-4000-8000-000000000004');
SELECT pg_temp.fails($q$SELECT join_trip_as('10000000-0000-4000-8000-000000000010', pg_temp.k('mom'))$q$, 'MEMBER_UNAVAILABLE');
DO $$ BEGIN
  IF (SELECT array_agg(member_name) FROM peek_trip_invite('10000000-0000-4000-8000-000000000010')) <> ARRAY['爸爸'] THEN RAISE EXCEPTION 'FAIL: list after a pick'; END IF;
END $$;
SAVEPOINT s;
SELECT join_trip_as('10000000-0000-4000-8000-000000000010', pg_temp.k('dad'));
ROLLBACK TO s;
-- 「都不是」 = the plain join: one more person, no balance moves, 爸爸 stays
SELECT join_trip('10000000-0000-4000-8000-000000000010');
DO $$ BEGIN
  IF (SELECT count(*) FROM trip_members WHERE trip_id = 'd0000000-0000-4000-8000-000000000010') <> 5
     OR EXISTS (SELECT 1 FROM net WHERE user_id = auth.uid())
     OR NOT EXISTS (SELECT 1 FROM trip_members WHERE user_id = pg_temp.k('dad'))
     OR NOT EXISTS (SELECT 1 FROM activity_logs WHERE action = 'member.joined' AND actor_id = auth.uid()) THEN RAISE EXCEPTION 'FAIL: plain join'; END IF;
END $$;

-- 7. the creator sees the binding as undoable, and undoing restores every row
SELECT pg_temp.act('a0000000-0000-4000-8000-000000000001');
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM trip_member_bindings('d0000000-0000-4000-8000-000000000010')
                 WHERE user_id = 'c0000000-0000-4000-8000-000000000003' AND offline_name = '媽媽' AND NOT merged) THEN RAISE EXCEPTION 'FAIL: binding not listed'; END IF;
  PERFORM unbind_member('d0000000-0000-4000-8000-000000000010', 'c0000000-0000-4000-8000-000000000003');
  IF EXISTS ((SELECT r FROM before_rows EXCEPT SELECT r FROM ledger_rows) UNION ALL (SELECT r FROM ledger_rows EXCEPT SELECT r FROM before_rows)) THEN
    RAISE EXCEPTION 'FAIL: unbind did not restore the ledger';
  END IF;
  IF NOT is_offline_member(pg_temp.k('mom')) OR EXISTS (SELECT 1 FROM trip_members WHERE user_id = 'c0000000-0000-4000-8000-000000000003') THEN
    RAISE EXCEPTION 'FAIL: unbind member list';
  END IF;
  INSERT INTO ids VALUES ('tok', create_member_claim(pg_temp.k('mom')));
END $$;

-- 8. undone means undone: the same pick again needs the creator's own link
SELECT pg_temp.act('c0000000-0000-4000-8000-000000000003');
SELECT pg_temp.fails($q$SELECT join_trip_as('10000000-0000-4000-8000-000000000010', pg_temp.k('mom'))$q$, 'REBIND_BLOCKED');
RESET ROLE;  -- a log written before 0029 has no offline_id: matched by name
SAVEPOINT s2;
UPDATE activity_logs SET details = details - 'offline_id' WHERE action = 'member.unbound';
SET LOCAL ROLE authenticated;
SELECT pg_temp.fails($q$SELECT join_trip_as('10000000-0000-4000-8000-000000000010', pg_temp.k('mom'))$q$, 'REBIND_BLOCKED');
SELECT join_trip_as('10000000-0000-4000-8000-000000000010', pg_temp.k('dad'));  -- another one is fine
ROLLBACK TO s2;
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  IF (SELECT merged FROM claim_offline_member(pg_temp.k('tok'))) THEN RAISE EXCEPTION 'FAIL: exclusive link after undo'; END IF;
END $$;

DO $$ BEGIN RAISE NOTICE 'join as smoke: ALL PASS'; END $$;

ROLLBACK;
