-- SHARE-GUEST-1 smoke test: 臨時成員 (offline members) managed by any member,
-- invisible and untouchable outside their trip (0027). Run ONLY against a
-- local/dev database, never prod (wrapped in BEGIN..ROLLBACK).
--   supabase/tests/run_local.sh guest_members_smoke
-- or, with the Supabase CLI:
--   supabase db reset
--   psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres" \
--     -v ON_ERROR_STOP=1 -f supabase/tests/guest_members_smoke.sql
-- Expected output: NOTICE "guest members smoke: ALL PASS" and ROLLBACK.
--
-- Failure paths, one block each:
--   F1 member deletes a guest who is on an expense      → MEMBER_HAS_EXPENSES:1, nothing removed
--   F2 non-member deletes / renames / adds              → NOT_MEMBER
--   F3 member "deletes" a real account via the RPC      → NOT_MEMBER, account stays
--   F4 member deletes another trip's guest              → NOT_MEMBER
--   F5 non-member reads the guest profile / membership  → 0 rows (RLS)
--   F6 anyone writes the guest profile directly         → 0 rows changed (RLS)
--   F7 non-member deletes guest rows directly           → 0 rows removed (RLS)
--   F8 real account flags itself as a guest             → OFFLINE_FLAG_READONLY
--   F9 non-member books an expense on someone's guest   → NOT_MEMBER / PAID_BY_NOT_MEMBER / SPLIT_USER_NOT_MEMBER
--   F10 guest deleted while a claim link is out         → link row goes with it

BEGIN;

-- alice = T1 owner, bob = T1 member, carol = T2 owner (not in T1)
INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000001', 'alice@smoke.test'),
  ('b0000000-0000-4000-8000-000000000002', 'bob@smoke.test'),
  ('c0000000-0000-4000-8000-000000000003', 'carol@smoke.test');
UPDATE profiles SET display_name = 'Alice' WHERE id = 'a0000000-0000-4000-8000-000000000001';
UPDATE profiles SET display_name = 'Bob'   WHERE id = 'b0000000-0000-4000-8000-000000000002';
UPDATE profiles SET display_name = 'Carol' WHERE id = 'c0000000-0000-4000-8000-000000000003';

INSERT INTO trips (id, name, created_by) VALUES
  ('d0000000-0000-4000-8000-000000000010', 'T1', 'a0000000-0000-4000-8000-000000000001'),
  ('d0000000-0000-4000-8000-000000000020', 'T2', 'c0000000-0000-4000-8000-000000000003');
INSERT INTO trip_members (trip_id, user_id) VALUES
  ('d0000000-0000-4000-8000-000000000010', 'a0000000-0000-4000-8000-000000000001'),
  ('d0000000-0000-4000-8000-000000000010', 'b0000000-0000-4000-8000-000000000002'),
  ('d0000000-0000-4000-8000-000000000020', 'c0000000-0000-4000-8000-000000000003');

CREATE TEMP TABLE smoke_ids (key text PRIMARY KEY, id uuid);
GRANT ALL ON smoke_ids TO authenticated;

SET LOCAL ROLE authenticated;

-- as bob (member, not the creator)
SELECT set_config('request.jwt.claims',
  '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);

-- 1. a non-creator member adds, renames and deletes a guest
DO $$
DECLARE v_id uuid; v_count int;
BEGIN
  v_id := add_offline_member('d0000000-0000-4000-8000-000000000010', '阿嬤');
  PERFORM rename_offline_member(v_id, '外婆');
  IF (SELECT display_name FROM profiles WHERE id = v_id) <> '外婆' THEN
    RAISE EXCEPTION 'FAIL: rename by member';
  END IF;
  PERFORM remove_offline_member(v_id);
  IF EXISTS (SELECT 1 FROM trip_members WHERE user_id = v_id) THEN
    RAISE EXCEPTION 'FAIL: member could not remove a guest (membership left)';
  END IF;
  SELECT count(*) INTO v_count FROM activity_logs
  WHERE action = 'member.removed_offline' AND details->>'offline_id' = v_id::text
    AND actor_id = 'b0000000-0000-4000-8000-000000000002';
  IF v_count <> 1 THEN RAISE EXCEPTION 'FAIL: member.removed_offline log missing'; END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM profiles WHERE display_name = '外婆') THEN
    RAISE EXCEPTION 'FAIL: placeholder profile not removed';
  END IF;
END $$;
SET LOCAL ROLE authenticated;

-- 2. a guest who pays and shares an indivisible bill (100 / 3 → 34/33/33)
DO $$
DECLARE v_mom uuid; v_e uuid;
BEGIN
  v_mom := add_offline_member('d0000000-0000-4000-8000-000000000010', '媽媽');
  INSERT INTO smoke_ids VALUES ('mom', v_mom);
  INSERT INTO smoke_ids VALUES ('spare', add_offline_member('d0000000-0000-4000-8000-000000000010', '舅舅'));
  v_e := create_expense_with_splits('d0000000-0000-4000-8000-000000000010', 'taxi', 100, 'TWD',
    v_mom, now(),
    jsonb_build_array(
      jsonb_build_object('user_id', v_mom, 'amount', 34),
      jsonb_build_object('user_id', 'a0000000-0000-4000-8000-000000000001', 'amount', 33),
      jsonb_build_object('user_id', 'b0000000-0000-4000-8000-000000000002', 'amount', 33)));
  INSERT INTO smoke_ids VALUES ('e1', v_e);
  IF (SELECT approval_status FROM expense_splits WHERE expense_id = v_e AND user_id = v_mom) <> 'approved' THEN
    RAISE EXCEPTION 'FAIL: guest split not auto-approved';
  END IF;
END $$;

-- F1. member cannot delete a guest on an expense; nothing is removed
DO $$ BEGIN
  PERFORM remove_offline_member((SELECT id FROM smoke_ids WHERE key = 'mom'));
  RAISE EXCEPTION 'FAIL: no error raised (F1)';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE '%MEMBER_HAS_EXPENSES:1%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE user_id = (SELECT id FROM smoke_ids WHERE key = 'mom'))
     OR (SELECT count(*) FROM expense_splits WHERE expense_id = (SELECT id FROM smoke_ids WHERE key = 'e1')) <> 3 THEN
    RAISE EXCEPTION 'FAIL: F1 changed data';
  END IF;
END $$;

-- F3. the RPC never removes a real account
DO $$ BEGIN
  PERFORM remove_offline_member('a0000000-0000-4000-8000-000000000001');
  RAISE EXCEPTION 'FAIL: no error raised (F3)';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE '%NOT_MEMBER%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = 'd0000000-0000-4000-8000-000000000010'
                 AND user_id = 'a0000000-0000-4000-8000-000000000001') THEN
    RAISE EXCEPTION 'FAIL: F3 removed a real member';
  END IF;
END $$;

-- F8. a real account cannot flag itself as a guest
DO $$ BEGIN
  UPDATE profiles SET offline_trip_id = 'd0000000-0000-4000-8000-000000000010'
  WHERE id = 'b0000000-0000-4000-8000-000000000002';
  RAISE EXCEPTION 'FAIL: no error raised (F8)';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE '%OFFLINE_FLAG_READONLY%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  IF is_offline_member('b0000000-0000-4000-8000-000000000002') THEN
    RAISE EXCEPTION 'FAIL: F8 bob became a guest';
  END IF;
END $$;

-- F6 (member side). bob cannot write the guest profile directly either
DO $$
DECLARE v_n int;
BEGIN
  UPDATE profiles SET display_name = 'hacked' WHERE id = (SELECT id FROM smoke_ids WHERE key = 'mom');
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 0 THEN RAISE EXCEPTION 'FAIL: F6 member updated guest profile directly'; END IF;
END $$;

-- as carol (not in T1); she has her own guest in T2
SELECT set_config('request.jwt.claims',
  '{"sub":"c0000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
DO $$ BEGIN
  INSERT INTO smoke_ids VALUES ('gran', add_offline_member('d0000000-0000-4000-8000-000000000020', '奶奶'));
END $$;

-- F2. non-member: delete / rename / add all refused, nothing changes
DO $$ BEGIN
  PERFORM remove_offline_member((SELECT id FROM smoke_ids WHERE key = 'spare'));
  RAISE EXCEPTION 'FAIL: no error raised (F2 remove)';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE '%NOT_MEMBER%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  PERFORM rename_offline_member((SELECT id FROM smoke_ids WHERE key = 'mom'), 'x');
  RAISE EXCEPTION 'FAIL: no error raised (F2 rename)';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE '%NOT_MEMBER%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  PERFORM add_offline_member('d0000000-0000-4000-8000-000000000010', 'x');
  RAISE EXCEPTION 'FAIL: no error raised (F2 add)';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE '%NOT_MEMBER%' THEN RAISE; END IF;
END $$;

-- F5. non-member sees neither the guest profiles nor T1's member list,
--     but does see her own trip's guest
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM profiles WHERE id IN (SELECT id FROM smoke_ids WHERE key IN ('mom', 'spare'))) THEN
    RAISE EXCEPTION 'FAIL: F5 non-member can read a guest profile';
  END IF;
  IF EXISTS (SELECT 1 FROM profiles WHERE offline_trip_id = 'd0000000-0000-4000-8000-000000000010') THEN
    RAISE EXCEPTION 'FAIL: F5 non-member can list T1 guests';
  END IF;
  IF EXISTS (SELECT 1 FROM trip_members WHERE trip_id = 'd0000000-0000-4000-8000-000000000010') THEN
    RAISE EXCEPTION 'FAIL: F5 non-member can read T1 members';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT id FROM smoke_ids WHERE key = 'gran')) THEN
    RAISE EXCEPTION 'FAIL: carol cannot read her own trip''s guest';
  END IF;
  -- nor an account she shares no trip with (0041)
  IF EXISTS (SELECT 1 FROM profiles WHERE id = 'a0000000-0000-4000-8000-000000000001') THEN
    RAISE EXCEPTION 'FAIL: F5 non-member can read a member''s profile';
  END IF;
END $$;

-- F6. non-member writes the guest profile directly → 0 rows
DO $$
DECLARE v_n int;
BEGIN
  UPDATE profiles SET display_name = 'hacked' WHERE id = (SELECT id FROM smoke_ids WHERE key = 'mom');
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 0 THEN RAISE EXCEPTION 'FAIL: F6 non-member updated guest profile'; END IF;
END $$;

-- F7. non-member deletes guest rows directly → 0 rows (or no privilege)
DO $$
DECLARE v_n int;
BEGIN
  DELETE FROM trip_members WHERE user_id = (SELECT id FROM smoke_ids WHERE key = 'spare');
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 0 THEN RAISE EXCEPTION 'FAIL: F7 non-member deleted a guest membership'; END IF;
  DELETE FROM profiles WHERE id = (SELECT id FROM smoke_ids WHERE key = 'spare');
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 0 THEN RAISE EXCEPTION 'FAIL: F7 non-member deleted a guest profile'; END IF;
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;

-- F4. a member of T2 cannot delete T1's guest (carol is the T2 creator)
--     — covered by F2 remove; and T1's members cannot delete T2's guest:
SELECT set_config('request.jwt.claims',
  '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
DO $$ BEGIN
  PERFORM remove_offline_member((SELECT id FROM smoke_ids WHERE key = 'gran'));
  RAISE EXCEPTION 'FAIL: no error raised (F4)';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE '%NOT_MEMBER%' THEN RAISE; END IF;
END $$;
-- is_offline_member answers from the data, not from what bob may read
DO $$ BEGIN
  IF NOT is_offline_member((SELECT id FROM smoke_ids WHERE key = 'gran')) THEN
    RAISE EXCEPTION 'FAIL: is_offline_member depends on caller visibility';
  END IF;
END $$;

-- F9. carol cannot book T1's guest: not in T1, and not as payer/split in T2
SELECT set_config('request.jwt.claims',
  '{"sub":"c0000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
DO $$ BEGIN
  PERFORM create_expense_with_splits('d0000000-0000-4000-8000-000000000010', 'x', 10, 'TWD',
    (SELECT id FROM smoke_ids WHERE key = 'mom'), now(),
    jsonb_build_array(jsonb_build_object('user_id', (SELECT id FROM smoke_ids WHERE key = 'mom'), 'amount', 10)));
  RAISE EXCEPTION 'FAIL: no error raised (F9 other trip)';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE '%NOT_MEMBER%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  PERFORM create_expense_with_splits('d0000000-0000-4000-8000-000000000020', 'x', 10, 'TWD',
    (SELECT id FROM smoke_ids WHERE key = 'mom'), now(),
    jsonb_build_array(jsonb_build_object('user_id', 'c0000000-0000-4000-8000-000000000003', 'amount', 10)));
  RAISE EXCEPTION 'FAIL: no error raised (F9 payer)';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE '%PAID_BY_NOT_MEMBER%' THEN RAISE; END IF;
END $$;
DO $$ BEGIN
  PERFORM create_expense_with_splits('d0000000-0000-4000-8000-000000000020', 'x', 10, 'TWD',
    'c0000000-0000-4000-8000-000000000003', now(),
    jsonb_build_array(jsonb_build_object('user_id', (SELECT id FROM smoke_ids WHERE key = 'mom'), 'amount', 10)));
  RAISE EXCEPTION 'FAIL: no error raised (F9 split)';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE '%SPLIT_USER_NOT_MEMBER%' THEN RAISE; END IF;
END $$;

-- F10. deleting a guest with an outstanding claim link removes the link
RESET ROLE;
INSERT INTO member_claims (offline_id, created_by, expires_at) VALUES
  ((SELECT id FROM smoke_ids WHERE key = 'spare'), 'a0000000-0000-4000-8000-000000000001', now() + interval '7 days');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
DO $$ BEGIN PERFORM remove_offline_member((SELECT id FROM smoke_ids WHERE key = 'spare')); END $$;
RESET ROLE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM member_claims WHERE offline_id = (SELECT id FROM smoke_ids WHERE key = 'spare')) THEN
    RAISE EXCEPTION 'FAIL: F10 claim link outlived its guest';
  END IF;
  -- F6/F7 left the data alone
  IF (SELECT display_name FROM profiles WHERE id = (SELECT id FROM smoke_ids WHERE key = 'mom')) <> '媽媽' THEN
    RAISE EXCEPTION 'FAIL: F6 guest name changed';
  END IF;
END $$;

-- anon sees no profile at all (no anon policy)
SET LOCAL ROLE anon;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM profiles) THEN RAISE EXCEPTION 'FAIL: anon can read profiles'; END IF;
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
RESET ROLE;

DO $$ BEGIN RAISE NOTICE 'guest members smoke: ALL PASS'; END $$;

ROLLBACK;
