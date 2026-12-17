-- SHARE-001a offline member RPC smoke test. Run ONLY against a local/dev database, never prod
-- (wrapped in BEGIN..ROLLBACK).
--   supabase db reset
--   psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres" \
--     -v ON_ERROR_STOP=1 -f supabase/tests/offline_member_smoke.sql
-- Expected output: NOTICE "offline member smoke: ALL PASS" and ROLLBACK.

BEGIN;

-- alice = owner, bob = member, carol = non-member
INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000001', 'alice@smoke.test'),
  ('b0000000-0000-4000-8000-000000000002', 'bob@smoke.test'),
  ('c0000000-0000-4000-8000-000000000003', 'carol@smoke.test');
UPDATE profiles SET display_name = 'Alice' WHERE id = 'a0000000-0000-4000-8000-000000000001';

INSERT INTO trips (id, name, created_by) VALUES
  ('d0000000-0000-4000-8000-000000000010', 'smoke trip', 'a0000000-0000-4000-8000-000000000001');
INSERT INTO trip_members (trip_id, user_id) VALUES
  ('d0000000-0000-4000-8000-000000000010', 'a0000000-0000-4000-8000-000000000001'),
  ('d0000000-0000-4000-8000-000000000010', 'b0000000-0000-4000-8000-000000000002');

CREATE TEMP TABLE smoke_ids (key text PRIMARY KEY, id uuid);
GRANT ALL ON smoke_ids TO authenticated;

-- RPCs run as the `authenticated` role, like PostgREST does.
SET LOCAL ROLE authenticated;

-- act as bob (a non-owner member)
SELECT set_config('request.jwt.claims',
  '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);

-- 1. any member can add; placeholder profile + membership + log
DO $$
DECLARE v_id uuid; v_trip uuid; v_count int;
BEGIN
  v_id := add_offline_member('d0000000-0000-4000-8000-000000000010', '  媽媽  ');
  INSERT INTO smoke_ids VALUES ('mom', v_id);

  SELECT offline_trip_id INTO v_trip FROM profiles WHERE id = v_id AND display_name = '媽媽';
  IF v_trip IS DISTINCT FROM 'd0000000-0000-4000-8000-000000000010' THEN
    RAISE EXCEPTION 'FAIL: placeholder profile missing or untrimmed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = v_trip AND user_id = v_id) THEN
    RAISE EXCEPTION 'FAIL: offline member not in trip_members';
  END IF;
  IF NOT is_offline_member(v_id) THEN RAISE EXCEPTION 'FAIL: is_offline_member(mom) false'; END IF;
  IF is_offline_member('b0000000-0000-4000-8000-000000000002') THEN
    RAISE EXCEPTION 'FAIL: is_offline_member(bob) true';
  END IF;

  SELECT count(*) INTO v_count FROM activity_logs
  WHERE action = 'member.added_offline' AND details->>'offline_id' = v_id::text
    AND details->>'name' = '媽媽' AND actor_id = 'b0000000-0000-4000-8000-000000000002';
  IF v_count <> 1 THEN RAISE EXCEPTION 'FAIL: member.added_offline log missing'; END IF;
END $$;

-- 1b. the offline flag is RPC-only: a real account can't flag itself offline
--     (profiles_update allows every column of your own row), can't insert a
--     flagged profile, and can't un-flag someone else's placeholder.
DO $$ BEGIN
  UPDATE profiles SET offline_trip_id = 'd0000000-0000-4000-8000-000000000010'
  WHERE id = 'b0000000-0000-4000-8000-000000000002';
  RAISE EXCEPTION 'FAIL: no error raised (self-flag update case)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%OFFLINE_FLAG_READONLY%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  INSERT INTO profiles (id, display_name, offline_trip_id)
  VALUES (gen_random_uuid(), 'fake', 'd0000000-0000-4000-8000-000000000010');
  RAISE EXCEPTION 'FAIL: no error raised (flagged insert case)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%OFFLINE_FLAG_READONLY%' THEN RAISE; END IF;
END $$;
DO $$
DECLARE v_mom uuid := (SELECT id FROM smoke_ids WHERE key = 'mom'); v_n int;
BEGIN
  IF is_offline_member('b0000000-0000-4000-8000-000000000002') THEN
    RAISE EXCEPTION 'FAIL: bob became an offline member';
  END IF;
  -- ordinary self-edit still works
  UPDATE profiles SET display_name = 'Bob' WHERE id = 'b0000000-0000-4000-8000-000000000002';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN RAISE EXCEPTION 'FAIL: own display_name update blocked'; END IF;
  -- someone else's placeholder: RLS hides the row, flag stays
  UPDATE profiles SET offline_trip_id = NULL WHERE id = v_mom;
  IF NOT is_offline_member(v_mom) THEN RAISE EXCEPTION 'FAIL: placeholder un-flagged by a client'; END IF;
END $$;

-- 2. duplicate name (trim + case-insensitive), including real accounts
DO $$ BEGIN
  PERFORM add_offline_member('d0000000-0000-4000-8000-000000000010', ' 媽媽');
  RAISE EXCEPTION 'FAIL: no error raised (dup offline case)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%DUPLICATE_NAME%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  PERFORM add_offline_member('d0000000-0000-4000-8000-000000000010', 'alice');
  RAISE EXCEPTION 'FAIL: no error raised (dup real-account case)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%DUPLICATE_NAME%' THEN RAISE; END IF;
END $$;

-- 3. blank / over 20 chars → INVALID_NAME (20 exactly is fine)
DO $$ BEGIN
  PERFORM add_offline_member('d0000000-0000-4000-8000-000000000010', '   ');
  RAISE EXCEPTION 'FAIL: no error raised (blank name case)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%INVALID_NAME%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  PERFORM add_offline_member('d0000000-0000-4000-8000-000000000010', repeat('長', 21));
  RAISE EXCEPTION 'FAIL: no error raised (21-char name case)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%INVALID_NAME%' THEN RAISE; END IF;
END $$;
DO $$
DECLARE v_id uuid;
BEGIN
  v_id := add_offline_member('d0000000-0000-4000-8000-000000000010', repeat('長', 20));
  INSERT INTO smoke_ids VALUES ('long', v_id);
END $$;

-- 4. non-member → NOT_MEMBER (add, rename)
SELECT set_config('request.jwt.claims',
  '{"sub":"c0000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
DO $$ BEGIN
  PERFORM add_offline_member('d0000000-0000-4000-8000-000000000010', '爸爸');
  RAISE EXCEPTION 'FAIL: no error raised (non-member add case)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%NOT_MEMBER%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  PERFORM rename_offline_member((SELECT id FROM smoke_ids WHERE key = 'mom'), '老媽');
  RAISE EXCEPTION 'FAIL: no error raised (non-member rename case)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%NOT_MEMBER%' THEN RAISE; END IF;
END $$;

-- 5. rename by a member: dup check excludes self, logs old/new name
SELECT set_config('request.jwt.claims',
  '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
DO $$
DECLARE v_id uuid := (SELECT id FROM smoke_ids WHERE key = 'mom'); v_count int;
BEGIN
  PERFORM rename_offline_member(v_id, '媽媽');  -- same name: no-op, not DUPLICATE_NAME
  BEGIN
    PERFORM rename_offline_member(v_id, 'ALICE');
    RAISE EXCEPTION 'FAIL: no error raised (rename dup case)';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%DUPLICATE_NAME%' THEN RAISE; END IF;
  END;
  PERFORM rename_offline_member(v_id, '媽媽（台中）');
  IF (SELECT display_name FROM profiles WHERE id = v_id) <> '媽媽（台中）' THEN
    RAISE EXCEPTION 'FAIL: rename not applied';
  END IF;
  SELECT count(*) INTO v_count FROM activity_logs
  WHERE action = 'member.renamed_offline' AND details->>'old_name' = '媽媽'
    AND details->>'name' = '媽媽（台中）';
  IF v_count <> 1 THEN RAISE EXCEPTION 'FAIL: rename log count = %', v_count; END IF;
  -- renaming a real account through this RPC is refused
  BEGIN
    PERFORM rename_offline_member('a0000000-0000-4000-8000-000000000001', 'x');
    RAISE EXCEPTION 'FAIL: no error raised (rename real account case)';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%NOT_MEMBER%' THEN RAISE; END IF;
  END;
END $$;

-- 6. cap: 20 offline members per trip (2 exist → add 18 more, 21st fails)
DO $$ BEGIN
  FOR i IN 1..18 LOOP
    PERFORM add_offline_member('d0000000-0000-4000-8000-000000000010', 'm' || i);
  END LOOP;
  PERFORM add_offline_member('d0000000-0000-4000-8000-000000000010', 'm19');
  RAISE EXCEPTION 'FAIL: no error raised (cap case)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%TOO_MANY_OFFLINE%' THEN RAISE; END IF;
END $$;

-- 7. a non-member cannot remove (any member may since 0027; that case is in
--    guest_members_smoke.sql)
SELECT set_config('request.jwt.claims',
  '{"sub":"c0000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
DO $$ BEGIN
  PERFORM remove_offline_member((SELECT id FROM smoke_ids WHERE key = 'long'));
  RAISE EXCEPTION 'FAIL: no error raised (non-member remove case)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%NOT_MEMBER%' THEN RAISE; END IF;
END $$;

-- 8. owner cannot remove a member with expenses (paid_by or split)
RESET ROLE;
INSERT INTO expenses (id, trip_id, title, amount, currency, paid_by, created_by, paid_at) VALUES
  ('e0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000010', 'dinner', 100, 'TWD',
   'a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', now());
INSERT INTO expense_splits (expense_id, user_id, amount, approval_status) VALUES
  ('e0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 50, 'approved'),
  ('e0000000-0000-4000-8000-000000000001', (SELECT id FROM smoke_ids WHERE key = 'mom'), 50, 'approved');
INSERT INTO member_claims (offline_id, created_by, expires_at) VALUES
  ((SELECT id FROM smoke_ids WHERE key = 'mom'), 'a0000000-0000-4000-8000-000000000001', now() + interval '7 days');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
DO $$ BEGIN
  PERFORM remove_offline_member((SELECT id FROM smoke_ids WHERE key = 'mom'));
  RAISE EXCEPTION 'FAIL: no error raised (has-expenses case)';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%MEMBER_HAS_EXPENSES:1%' THEN RAISE; END IF;
END $$;

-- 9. owner removes a member without expenses: membership + profile gone, logged
DO $$
DECLARE v_id uuid := (SELECT id FROM smoke_ids WHERE key = 'long'); v_count int;
BEGIN
  PERFORM remove_offline_member(v_id);
  IF EXISTS (SELECT 1 FROM trip_members WHERE user_id = v_id) THEN
    RAISE EXCEPTION 'FAIL: membership not removed';
  END IF;
  IF EXISTS (SELECT 1 FROM profiles WHERE id = v_id) THEN
    RAISE EXCEPTION 'FAIL: placeholder profile not removed';
  END IF;
  SELECT count(*) INTO v_count FROM activity_logs
  WHERE action = 'member.removed_offline' AND details->>'offline_id' = v_id::text;
  IF v_count <> 1 THEN RAISE EXCEPTION 'FAIL: member.removed_offline log missing'; END IF;
END $$;

-- 10. member_claims is RPC-only (RLS on, no policy; 0025 also revokes the
--     table grants): a row exists but the authenticated role cannot see it.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM member_claims) THEN
    RAISE EXCEPTION 'FAIL: member_claims readable by authenticated';
  END IF;
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
RESET ROLE;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM member_claims) THEN
    RAISE EXCEPTION 'FAIL: claim fixture missing (RLS check above was vacuous)';
  END IF;
END $$;

DO $$ BEGIN RAISE NOTICE 'offline member smoke: ALL PASS'; END $$;

ROLLBACK;
