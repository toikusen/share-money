-- SHARE-MANAGER-1 smoke test: who may do what, and when the role ends.
-- Run ONLY against a local/dev database, never prod (wrapped in BEGIN..ROLLBACK).
--   supabase/tests/run_local.sh manager_smoke
-- Expected output: NOTICE "manager smoke: ALL PASS" and ROLLBACK.
BEGIN;
\ir merge_helpers.sql
-- a = creator, b = manager, c = plain member, d = manager of another trip,
-- e = was a manager here and left; 'anon' = not signed in
GRANT SELECT ON ids TO authenticated, anon;
CREATE FUNCTION pg_temp.as_(p text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p = 'anon' THEN PERFORM set_config('request.jwt.claims', '', true); ELSE PERFORM pg_temp.act(p); END IF;
END $$;
-- error of a statement as a real client: its role, so grants and RLS count
CREATE FUNCTION pg_temp.try(p_who text, p_sql text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v text := '';
BEGIN
  PERFORM pg_temp.as_(p_who);
  BEGIN
    EXECUTE format('SET LOCAL ROLE %I', CASE p_who WHEN 'anon' THEN 'anon' ELSE 'authenticated' END);
    EXECUTE p_sql;
    RAISE EXCEPTION 'TRY_OK';  -- undo it, so every caller starts from the same state
  EXCEPTION WHEN OTHERS THEN v := CASE WHEN SQLERRM = 'TRY_OK' THEN '' WHEN SQLSTATE = '42501' THEN 'denied' ELSE SQLERRM END;
  END;
  RESET ROLE;
  RETURN v;
END $$;
CREATE FUNCTION pg_temp.setm(p_by text, p_user text, p_on boolean) RETURNS void LANGUAGE plpgsql AS $$
BEGIN PERFORM pg_temp.act(p_by); PERFORM set_trip_manager(pg_temp.k('t'), pg_temp.k(p_user), p_on); END $$;
CREATE FUNCTION pg_temp.is_m(p_user text) RETURNS boolean LANGUAGE sql AS $$
  SELECT is_manager FROM trip_members WHERE trip_id = pg_temp.k('t') AND user_id = pg_temp.k(p_user) $$;
-- the trip: b manages; c took over 媽媽 on joining; e managed it and is gone
CREATE FUNCTION pg_temp.setup() RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_other uuid;
BEGIN
  UPDATE profiles SET deleted_at = NULL WHERE id IN (SELECT id FROM ids) AND deleted_at IS NOT NULL;
  PERFORM pg_temp.fresh();
  INSERT INTO trips (name, created_by) VALUES ('other', pg_temp.k('e')) RETURNING id INTO v_other;
  INSERT INTO trip_members (trip_id, user_id) VALUES (v_other, pg_temp.k('e')), (v_other, pg_temp.k('d'));
  PERFORM pg_temp.act('e'); PERFORM set_trip_manager(v_other, pg_temp.k('d'), true);
  INSERT INTO trip_members (trip_id, user_id) VALUES (pg_temp.k('t'), pg_temp.k('e'));
  PERFORM pg_temp.setm('a', 'e', true);
  DELETE FROM trip_members WHERE trip_id = pg_temp.k('t') AND user_id = pg_temp.k('e');
  PERFORM pg_temp.setm('a', 'b', true);
  PERFORM pg_temp.exp('x', 'JPY', 'a', '{"a":250,"b":250,"c":250,"dad":250}');
END $$;
-- x takes over 媽媽 with a claim link: a plain binding
CREATE FUNCTION pg_temp.takes_mom(p_user text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  DELETE FROM trip_members WHERE trip_id = pg_temp.k('t') AND user_id = pg_temp.k(p_user);
  PERFORM pg_temp.act('a'); v := create_member_claim(pg_temp.k('mom'));
  PERFORM pg_temp.act(p_user); PERFORM claim_offline_member(v);
END $$;

-- 1. every action, by everyone, through the API's roles
DO $$
DECLARE r record; w text; p jsonb; v_exp uuid; v_got text; v_want text; v_ok text[];
BEGIN
  PERFORM pg_temp.setup();
  DELETE FROM expenses WHERE id = pg_temp.k('x'); DELETE FROM ids WHERE key = 'x';
  PERFORM pg_temp.takes_mom('c');
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.exp('x', 'JPY', 'a', '{"a":250,"b":250,"c":250,"dad":250}');
  p := pg_temp.prev(NULL, 'dad', 'b');
  FOR r IN SELECT * FROM (VALUES
    ('preview',     'manage', format('SELECT preview_member_merge(%L, %L, %L)', pg_temp.k('t'), pg_temp.k('dad'), pg_temp.k('b'))),
    ('merge',       'manage', format('SELECT merge_offline_member(%L, %L, %L, %L, %L)', pg_temp.k('t'), pg_temp.k('dad'), pg_temp.k('b'), p->>'version', p->'choices')),
    ('unbind',      'manage', format('SELECT unbind_member(%L, %L)', pg_temp.k('t'), pg_temp.k('c'))),
    ('claim link',  'manage', format('SELECT create_member_claim(%L)', pg_temp.k('dad'))),
    ('bindings',    'manage', format('SELECT trip_member_bindings(%L)', pg_temp.k('t'))),
    ('photo',       'manage', format('SELECT set_avatar(%L, ''text'')', pg_temp.k('dad'))),
    ('promote',     'create', format('SELECT set_trip_manager(%L, %L, true)', pg_temp.k('t'), pg_temp.k('c'))),
    ('demote',      'create', format('SELECT set_trip_manager(%L, %L, false)', pg_temp.k('t'), pg_temp.k('b')))
  ) v(name, needs, sql) LOOP
    v_ok := CASE r.needs WHEN 'manage' THEN ARRAY['a', 'b'] ELSE ARRAY['a'] END;
    FOREACH w IN ARRAY ARRAY['a', 'b', 'c', 'd', 'e', 'anon'] LOOP
      v_got := pg_temp.try(w, r.sql);
      v_want := CASE WHEN w = ANY (v_ok) THEN '' WHEN w = 'anon' THEN 'denied' WHEN r.name = 'photo' THEN 'NOT_ALLOWED'
                     WHEN r.name = 'bindings' OR w IN ('b', 'c') THEN 'NOT_OWNER' ELSE 'NOT_MEMBER' END;
      PERFORM pg_temp.eq(r.name || ' by ' || w, v_got, v_want);
    END LOOP;
  END LOOP;
  -- another person's record, and the trip itself, are not a manager's
  PERFORM pg_temp.eq('edit a record of a', pg_temp.try('b', format('SELECT update_expense_with_splits(%L, ''y'', 4, ''JPY'', %L, now(), %L)',
    pg_temp.k('x'), pg_temp.k('a'), pg_temp.sp('{"a":4}'))), 'NOT_OWNER');
  PERFORM pg_temp.eq('delete a record of a', pg_temp.try('b', format('SELECT delete_expense(%L)', pg_temp.k('x'))), 'NOT_OWNER');
  PERFORM pg_temp.eq('edit trip info', pg_temp.try('b', format('SELECT update_trip_info(%L, ''new'', NULL::date, NULL::date)', pg_temp.k('t'))), 'NOT_OWNER');
END $$;

-- 2. straight at the tables: nothing changes for anybody, whatever the error
DO $$
DECLARE w text; q text; v text; n int;
BEGIN
  PERFORM pg_temp.setup();
  v := pg_temp.state();
  FOREACH w IN ARRAY ARRAY['b', 'c', 'd', 'e', 'anon'] LOOP
    FOREACH q IN ARRAY ARRAY[
      format('UPDATE trip_members SET is_manager = true WHERE trip_id = %L', pg_temp.k('t')),
      format('UPDATE trip_members SET is_manager = false WHERE trip_id = %L', pg_temp.k('t')),
      format('DELETE FROM trip_members WHERE trip_id = %L', pg_temp.k('t')),
      format('INSERT INTO trip_members (trip_id, user_id, is_manager) VALUES (%L, %L, true)', pg_temp.k('t'), pg_temp.k('e')),
      format('UPDATE trips SET created_by = %L WHERE id = %L', pg_temp.k('b'), pg_temp.k('t')),
      format('DELETE FROM trips WHERE id = %L', pg_temp.k('t')),
      format('DELETE FROM expenses WHERE id = %L', pg_temp.k('x'))] LOOP
      PERFORM pg_temp.as_(w);
      BEGIN
        EXECUTE format('SET LOCAL ROLE %I', CASE w WHEN 'anon' THEN 'anon' ELSE 'authenticated' END);
        EXECUTE q; GET DIAGNOSTICS n = ROW_COUNT;
      EXCEPTION WHEN insufficient_privilege THEN n := 0;
      END;
      RESET ROLE;
      PERFORM pg_temp.eq(w || ': ' || q, n, 0);
    END LOOP;
  END LOOP;
  PERFORM pg_temp.eq('tables untouched', pg_temp.state(), v);
  -- the creator can't skip the function either
  PERFORM pg_temp.act('a'); SET LOCAL ROLE authenticated;
  UPDATE trip_members SET is_manager = true WHERE trip_id = pg_temp.k('t'); GET DIAGNOSTICS n = ROW_COUNT; RESET ROLE;
  PERFORM pg_temp.eq('creator, directly', n, 0);
END $$;

-- 3. who can be one; asking twice; the log
DO $$
DECLARE k text; n int;
BEGIN
  PERFORM pg_temp.setup();
  UPDATE profiles SET deleted_at = now() WHERE id = pg_temp.k('c');
  FOREACH k IN ARRAY ARRAY['a', 'mom', 'c', 'd', 'e'] LOOP
    PERFORM pg_temp.eq('cannot be a manager: ' || k, pg_temp.err(format('SELECT pg_temp.setm(''a'', %L, true)', k)), 'TARGET_UNAVAILABLE');
  END LOOP;
  UPDATE profiles SET deleted_at = NULL WHERE id = pg_temp.k('c');
  PERFORM pg_temp.eq('no value', pg_temp.err('SELECT pg_temp.setm(''a'', ''c'', NULL)'), 'INVALID_VALUE');
  PERFORM pg_temp.eq('no trip', pg_temp.err(format('SELECT set_trip_manager(NULL, %L, true)', pg_temp.k('c'))), 'NOT_MEMBER');
  PERFORM pg_temp.eq('themselves', pg_temp.err('SELECT pg_temp.setm(''c'', ''c'', true)'), 'NOT_OWNER');
  DELETE FROM activity_logs WHERE trip_id = pg_temp.k('t');
  PERFORM pg_temp.setm('a', 'c', true); PERFORM pg_temp.setm('a', 'c', true);
  PERFORM pg_temp.setm('a', 'c', false); PERFORM pg_temp.setm('a', 'c', false);
  PERFORM pg_temp.eq('logged once each', (SELECT jsonb_agg(jsonb_build_array(action, details, actor_id) ORDER BY action) FROM activity_logs WHERE trip_id = pg_temp.k('t')),
    jsonb_build_array(jsonb_build_array('member.manager_added', jsonb_build_object('user_id', pg_temp.k('c')), pg_temp.k('a')),
                      jsonb_build_array('member.manager_removed', jsonb_build_object('user_id', pg_temp.k('c')), pg_temp.k('a'))));
  -- a creator who deleted the account but still holds a token
  UPDATE profiles SET deleted_at = now() WHERE id = pg_temp.k('a');
  PERFORM pg_temp.eq('deleted creator', pg_temp.err('SELECT pg_temp.setm(''a'', ''c'', true)'), 'NOT_OWNER');
END $$;

-- 4. the role ends with the membership or the account, with its unused links
DO $$
DECLARE v_b uuid; v_a uuid;
BEGIN
  PERFORM pg_temp.setup();
  PERFORM pg_temp.act('a'); v_a := create_member_claim(pg_temp.k('dad'));
  PERFORM pg_temp.act('b'); v_b := create_member_claim(pg_temp.k('mom'));
  PERFORM pg_temp.setm('a', 'b', false);
  PERFORM pg_temp.eq('demoted: only their links', (SELECT array_agg(token) FROM member_claims WHERE token IN (v_a, v_b)), ARRAY[v_a]);
  PERFORM pg_temp.act('d');
  PERFORM pg_temp.eq('dead link', pg_temp.err(format('SELECT claim_offline_member(%L)', v_b)), 'INVALID_CLAIM');
  PERFORM pg_temp.act('b');
  PERFORM pg_temp.eq('demoted', pg_temp.err('SELECT pg_temp.prev()'), 'NOT_OWNER');

  -- account deleted: gone everywhere, and undeleting does not bring it back
  PERFORM pg_temp.setm('a', 'b', true);
  PERFORM pg_temp.act('b'); v_b := create_member_claim(pg_temp.k('mom'));
  UPDATE profiles SET deleted_at = now() WHERE id = pg_temp.k('b');
  PERFORM pg_temp.eq('deleted: role', pg_temp.is_m('b'), false);
  PERFORM pg_temp.eq('deleted: link', (SELECT count(*) FROM member_claims WHERE token = v_b), 0::bigint);
  PERFORM pg_temp.eq('deleted: act', pg_temp.err('SELECT pg_temp.prev()'), 'NOT_OWNER');
  UPDATE profiles SET deleted_at = NULL WHERE id = pg_temp.k('b');
  PERFORM pg_temp.eq('undeleted', pg_temp.is_m('b'), false);

  -- removed by an unbind, then back through the invite link
  PERFORM pg_temp.takes_mom('b'); PERFORM pg_temp.setm('a', 'b', true);
  PERFORM pg_temp.act('b'); v_b := create_member_claim(pg_temp.k('dad'));
  PERFORM pg_temp.act('a'); PERFORM pg_temp.undo('b');
  PERFORM pg_temp.eq('removed: link', (SELECT count(*) FROM member_claims WHERE token = v_b), 0::bigint);
  PERFORM pg_temp.act('b'); PERFORM join_trip((SELECT invite_token FROM trips WHERE id = pg_temp.k('t')));
  PERFORM pg_temp.eq('joined again', pg_temp.is_m('b'), false);
  PERFORM pg_temp.eq('joined again: act', pg_temp.err(format('SELECT create_member_claim(%L)', pg_temp.k('dad'))), 'NOT_OWNER');
END $$;

-- 5. what a manager can't do by releasing someone; the creator still can
DO $$
DECLARE v text;
BEGIN
  PERFORM pg_temp.setup();
  PERFORM pg_temp.takes_mom('c');
  PERFORM pg_temp.setm('a', 'c', true);
  v := pg_temp.state();
  PERFORM pg_temp.act('b');
  PERFORM pg_temp.eq('another manager', pg_temp.err('SELECT pg_temp.undo(''c'')'), 'TARGET_IS_MANAGER');
  PERFORM pg_temp.setm('a', 'c', false);
  PERFORM pg_temp.act('b'); PERFORM create_settlement(pg_temp.k('t'), pg_temp.k('c'), 1000, 'JPY', now());
  v := pg_temp.state();
  PERFORM pg_temp.eq('repayment to confirm', pg_temp.err('SELECT pg_temp.undo(''c'')'), 'TARGET_HAS_PENDING');
  PERFORM pg_temp.eq('refused = untouched', pg_temp.state(), v);
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.eq('creator may', pg_temp.try('a', format('SELECT unbind_member(%L, %L)', pg_temp.k('t'), pg_temp.k('c'))), '');
  PERFORM pg_temp.act('c'); PERFORM approve_expense((SELECT id FROM expenses WHERE trip_id = pg_temp.k('t') AND kind = 'settlement'));
  UPDATE profiles SET deleted_at = now() WHERE id = pg_temp.k('a');
  PERFORM pg_temp.act('b');
  PERFORM pg_temp.eq('creator gone', pg_temp.err('SELECT pg_temp.undo(''c'')'), 'OWNER_GONE');
  -- merging and undoing it hand nothing to the creator: still fine
  PERFORM pg_temp.mrg(pg_temp.prev(NULL, 'dad', 'b'), 'dad', 'b');
  PERFORM pg_temp.eq('undo a merge', pg_temp.undo('b')->>'merged', 'true');
END $$;

-- 6. released by a manager: the records go to the creator, the log names the
-- manager, and entries about managers keep naming the account
DO $$
BEGIN
  PERFORM pg_temp.setup();
  PERFORM pg_temp.takes_mom('c');
  PERFORM pg_temp.setm('a', 'c', true); PERFORM pg_temp.setm('a', 'c', false);
  PERFORM pg_temp.act('c'); PERFORM pg_temp.exp('cs', 'JPY', 'c', '{"a":10,"c":10}');
  PERFORM pg_temp.act('b'); PERFORM pg_temp.undo('c');
  PERFORM pg_temp.eq('record goes to the creator', (SELECT created_by FROM expenses WHERE id = pg_temp.k('cs')), pg_temp.k('a'));
  PERFORM pg_temp.eq('log actor', (SELECT actor_id FROM activity_logs WHERE trip_id = pg_temp.k('t') AND action = 'member.unbound'), pg_temp.k('b'));
  PERFORM pg_temp.eq('manager entries', (SELECT count(*) FROM activity_logs WHERE trip_id = pg_temp.k('t')
    AND action LIKE 'member.manager_%' AND details->>'user_id' = pg_temp.k('c')::text), 2::bigint);
  -- a manager may release themselves
  PERFORM pg_temp.takes_mom('b'); PERFORM pg_temp.setm('a', 'b', true);
  PERFORM pg_temp.act('b'); PERFORM pg_temp.undo('b');
  PERFORM pg_temp.eq('left', pg_temp.is_m('b'), NULL::boolean);
END $$;

-- 7. a manager's merge and undo do exactly what the creator's do
DO $$
DECLARE w text; v_state jsonb; v_undone jsonb; p jsonb; v_before jsonb; r jsonb := '{}';
BEGIN
  PERFORM pg_temp.setup();
  PERFORM pg_temp.exp('y', 'TWD', 'dad', '{"a":4.38,"b":4.34,"c":4.34,"dad":4.34}');
  PERFORM pg_temp.exp('z', 'JPY', 'c', '{"a":10,"b":20,"dad":70}');
  PERFORM create_settlement(pg_temp.k('t'), pg_temp.k('dad'), 70, 'JPY', now());
  v_before := pg_temp.nets();
  FOREACH w IN ARRAY ARRAY['a', 'b'] LOOP
    PERFORM pg_temp.act(w);
    BEGIN
      p := pg_temp.prev(NULL, 'dad', 'c'); PERFORM pg_temp.mrg(p, 'dad', 'c');
      v_state := jsonb_build_array(p - 'version', pg_temp.nets(),
        (SELECT jsonb_agg(merge_expense_state(e.id) ORDER BY e.id) FROM expenses e WHERE e.trip_id = pg_temp.k('t')));
      PERFORM pg_temp.eq('sums', (SELECT bool_and(e.amount = (SELECT sum(s.amount) FROM expense_splits s WHERE s.expense_id = e.id)) FROM expenses e WHERE e.trip_id = pg_temp.k('t')), true);
      PERFORM pg_temp.eq('merge actor', (SELECT actor_id FROM activity_logs WHERE trip_id = pg_temp.k('t') AND action = 'member.bound'), pg_temp.k(w));
      PERFORM pg_temp.sound('merged by ' || w);
      PERFORM pg_temp.undo('c');
      PERFORM pg_temp.eq('undone by ' || w, pg_temp.nets(), v_before);
      RAISE EXCEPTION 'AGAIN';  -- the other one starts from the same rows
    EXCEPTION WHEN OTHERS THEN IF SQLERRM <> 'AGAIN' THEN RAISE; END IF;
    END;
    r := r || jsonb_build_object(w, v_state);
  END LOOP;
  PERFORM pg_temp.eq('same result', r->'b', r->'a');
  PERFORM pg_temp.eq('compared something', jsonb_array_length(r->'a'->2), 4);
END $$;

DO $$ BEGIN RAISE NOTICE 'manager smoke: ALL PASS'; END $$;
ROLLBACK;
