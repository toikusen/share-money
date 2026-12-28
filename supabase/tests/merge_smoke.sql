-- SHARE-MERGE-3 smoke test: preview, merge and undo of 臨時成員 + account.
-- Run ONLY against a local/dev database, never prod (wrapped in BEGIN..ROLLBACK).
--   supabase/tests/run_local.sh merge_smoke
-- Expected output: NOTICE "merge smoke: ALL PASS" and ROLLBACK.
BEGIN;
\ir merge_helpers.sql
CREATE TEMP TABLE equal_split_cases (total numeric, people int, currency text, first numeric, rest numeric);
\ir equal_split_cases.sql

-- 0. same arithmetic as the form (the TS side reads the same file)
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT * FROM equal_split_cases LOOP
    PERFORM pg_temp.eq(format('equal_split %s / %s %s', r.total, r.people, r.currency),
      equal_split(r.total, r.people, r.currency), ARRAY[r.first] || array_fill(r.rest, ARRAY[r.people - 1]));
  END LOOP;
END $$;

-- 1. JPY equal split, 4 → 3 people: default is resplit; tie → who joined first
DO $$ DECLARE p jsonb; v text; BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.exp('x', 'JPY', 'a', '{"a":250,"b":250,"c":250,"mom":250}');
  v := pg_temp.state();
  p := pg_temp.prev();
  PERFORM pg_temp.eq('preview changes nothing', pg_temp.state(), v);
  PERFORM pg_temp.eq('is_equal', p->'expenses'->0->'is_equal', 'true'::jsonb);
  PERFORM pg_temp.eq('default resplit', p->'choices', pg_temp.ch('{"x":"resplit"}'));
  PERFORM pg_temp.eq('before', pg_temp.item(p, 'x', 'before'), '{"a":250,"b":250,"c":250,"mom":250}');
  PERFORM pg_temp.eq('resplit', pg_temp.item(p, 'x', 'resplit'), '{"a":334,"b":333,"c":333,"mom":0}');
  PERFORM pg_temp.eq('add', pg_temp.item(p, 'x', 'add'), '{"a":250,"b":500,"c":250,"mom":0}');
  PERFORM pg_temp.eq('nets before', pg_temp.pnets(p, 'before'), pg_temp.nets());
  PERFORM pg_temp.eq('nets list everyone', jsonb_array_length(p->'nets'), 5);
  PERFORM set_config('TimeZone', 'Asia/Tokyo', true);  -- another session's setting must not look like a change
  PERFORM pg_temp.eq('merge result', pg_temp.mrg(p), '{"offline_name":"媽媽","already_done":false}');
  PERFORM pg_temp.eq('shares', pg_temp.shares('x'), '{"a":334,"b":333,"c":333}');
  PERFORM pg_temp.eq('nets after', pg_temp.nets(), pg_temp.pnets(p, 'after'));
  PERFORM pg_temp.sound('jpy resplit');
  PERFORM pg_temp.eq('log', (SELECT details - 'user_id' FROM activity_logs WHERE trip_id = pg_temp.k('t') AND action = 'member.bound'),
    '{"offline_name":"媽媽","merged":true}');
END $$;

-- 2. the same expense, 'add': nobody else moves by a cent
DO $$ DECLARE p jsonb; n jsonb; BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.exp('x', 'JPY', 'a', '{"a":250,"b":250,"c":250,"mom":250}');
  n := pg_temp.nets();
  p := pg_temp.prev(pg_temp.ch('{"x":"add"}'));
  PERFORM pg_temp.mrg(p);
  PERFORM pg_temp.eq('add shares', pg_temp.shares('x'), '{"a":250,"b":500,"c":250}');
  PERFORM pg_temp.eq('add nets = preview', pg_temp.nets(), pg_temp.pnets(p, 'after'));
  PERFORM pg_temp.eq('others unchanged', pg_temp.nets() - 'b JPY', n - 'b JPY' - 'mom JPY');
END $$;

-- 3. TWD to the cent; 17.40 / 4 is stored as 4.38 + 3 x 4.34 and is still equal
DO $$ DECLARE p jsonb; BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.exp('x', 'TWD', 'mom', '{"a":25,"b":25,"c":25,"mom":25}');
  PERFORM pg_temp.exp('y', 'TWD', 'a', '{"a":4.38,"b":4.34,"c":4.34,"mom":4.34}');
  p := pg_temp.prev();
  PERFORM pg_temp.eq('17.40 is equal', p->'choices', pg_temp.ch('{"x":"resplit","y":"resplit"}'));
  PERFORM pg_temp.mrg(p);
  PERFORM pg_temp.eq('twd tail', pg_temp.shares('x'), '{"a":33.34,"b":33.33,"c":33.33}');
  PERFORM pg_temp.eq('payer moved', (SELECT paid_by FROM expenses WHERE id = pg_temp.k('x')), pg_temp.k('b'));
  PERFORM pg_temp.eq('twd nets', pg_temp.nets(), pg_temp.pnets(p, 'after'));
  PERFORM pg_temp.sound('twd');
END $$;

-- 4. the remainder: to the largest own share; the placeholder's own does not count
DO $$ BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.exp('x', 'JPY', 'a', '{"a":250,"b":250,"c":251,"mom":250}');
  PERFORM pg_temp.exp('y', 'JPY', 'a', '{"a":250,"b":250,"c":250,"mom":251}');
  PERFORM pg_temp.mrg(pg_temp.prev());
  PERFORM pg_temp.eq('tail to c', pg_temp.shares('x'), '{"a":333,"b":333,"c":335}');
  PERFORM pg_temp.eq('tail was the placeholder''s', pg_temp.shares('y'), '{"a":335,"b":333,"c":333}');
END $$;

-- 5. custom amounts: added by default, others untouched; may be re-split on request
DO $$ DECLARE p jsonb; BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.exp('x', 'JPY', 'a', '{"a":700,"b":100,"c":100,"mom":100}');
  PERFORM pg_temp.exp('y', 'JPY', 'a', '{"a":700,"b":100,"c":100,"mom":100}');
  p := pg_temp.prev();
  PERFORM pg_temp.eq('custom default', p->'choices', pg_temp.ch('{"x":"add","y":"add"}'));
  PERFORM pg_temp.mrg(pg_temp.prev(pg_temp.ch('{"y":"resplit"}')));
  PERFORM pg_temp.eq('custom added', pg_temp.shares('x'), '{"a":700,"b":200,"c":100}');
  PERFORM pg_temp.eq('custom re-split', pg_temp.shares('y'), '{"a":334,"b":333,"c":333}');
END $$;

-- 6. only one of them has a share (the other paid, or is not on it): ids only
DO $$ DECLARE p jsonb; BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.exp('x', 'JPY', 'mom', '{"a":300,"b":300,"c":300}');
  PERFORM pg_temp.exp('y', 'JPY', 'b', '{"a":500,"mom":500}');
  p := pg_temp.prev();
  PERFORM pg_temp.eq('nothing to choose', p->'expenses', '[]'::jsonb);
  PERFORM pg_temp.eq('expense_count', p->'expense_count', '2'::jsonb);
  PERFORM pg_temp.mrg(p);
  PERFORM pg_temp.eq('x', pg_temp.shares('x'), '{"a":300,"b":300,"c":300}');
  PERFORM pg_temp.eq('y', pg_temp.shares('y'), '{"a":500,"b":500}');
  PERFORM pg_temp.eq('payer', (SELECT paid_by FROM expenses WHERE id = pg_temp.k('x')), pg_temp.k('b'));
  PERFORM pg_temp.eq('nets', pg_temp.nets(), pg_temp.pnets(p, 'after'));
END $$;

-- 7. old rejected expenses stay out, whichever share was refused
DO $$ DECLARE p jsonb; who text; v text; BEGIN
  FOREACH who IN ARRAY ARRAY['mom', 'b', 'c'] LOOP
    PERFORM pg_temp.fresh();
    PERFORM pg_temp.exp('x', 'JPY', 'a', '{"a":250,"b":250,"c":250,"mom":250}');
    UPDATE expense_splits SET approval_status = 'rejected' WHERE expense_id = pg_temp.k('x') AND user_id = pg_temp.k(who);
    v := pg_temp.state();
    p := pg_temp.prev();
    PERFORM pg_temp.eq('counted flag', p->'expenses'->0->'counted', 'false'::jsonb);
    PERFORM pg_temp.mrg(p);
    PERFORM pg_temp.eq('still not counted: ' || who, pg_temp.nets(), '{}');
    PERFORM pg_temp.eq('preview agrees: ' || who, pg_temp.pnets(p, 'after'), '{}');
    PERFORM pg_temp.undo();
    PERFORM pg_temp.eq('rejected restored: ' || who, pg_temp.state(), v);
  END LOOP;
END $$;

-- 8. settlements: amounts and states stay; between the two → nets to 0 and stays
DO $$ DECLARE p jsonb; x jsonb; BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.act('b');
  INSERT INTO ids VALUES ('self', create_settlement(pg_temp.k('t'), pg_temp.k('mom'), 70, 'JPY', now()));
  PERFORM pg_temp.act('a');
  INSERT INTO ids VALUES ('to_a', create_settlement(pg_temp.k('t'), pg_temp.k('a'), 30, 'TWD', now(), pg_temp.k('mom'))),
                         ('wait', create_settlement(pg_temp.k('t'), pg_temp.k('c'), 40, 'JPY', now()));
  -- a waiting settlement paid by a placeholder: left by undoing a binding
  UPDATE expenses SET paid_by = pg_temp.k('mom') WHERE id = pg_temp.k('wait');
  p := pg_temp.prev();
  SELECT jsonb_object_agg(i.key, jsonb_build_array(s->'status', s->'becomes_self', s->'becomes_locked')) INTO x
  FROM jsonb_array_elements(p->'settlements') s JOIN ids i ON i.id = (s->>'expense_id')::uuid;
  PERFORM pg_temp.eq('settlement flags', x, '{"self":["approved",true,true],"to_a":["approved",false,true],"wait":["pending",false,false]}');
  PERFORM pg_temp.mrg(p);
  PERFORM pg_temp.eq('nets', pg_temp.nets(), '{"a TWD":-30,"b TWD":30}');
  PERFORM pg_temp.eq('nets = preview', pg_temp.nets(), pg_temp.pnets(p, 'after'));
  PERFORM pg_temp.eq('self kept', (SELECT paid_by FROM expenses WHERE id = pg_temp.k('self')), pg_temp.k('b'));
  PERFORM pg_temp.eq('confirmed is locked', pg_temp.err(format('SELECT delete_expense(%L)', pg_temp.k('to_a'))), 'SETTLEMENT_CONFIRMED');
  PERFORM pg_temp.eq('waiting stays', (SELECT approval_status FROM expense_splits WHERE expense_id = pg_temp.k('wait')), 'pending');
  PERFORM pg_temp.act('c');
  PERFORM approve_expense(pg_temp.k('wait'));
  PERFORM pg_temp.eq('confirmed after the merge', pg_temp.nets(), '{"a TWD":-30,"b TWD":30,"b JPY":40,"c JPY":-40}');
END $$;

-- 9. settled people owe again after a re-split, and the preview says so
DO $$ DECLARE p jsonb; BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.exp('x', 'JPY', 'a', '{"a":250,"b":250,"c":250,"mom":250}');
  PERFORM pg_temp.act('c');
  INSERT INTO ids VALUES ('s', create_settlement(pg_temp.k('t'), pg_temp.k('a'), 250, 'JPY', now()));
  PERFORM pg_temp.act('a');
  PERFORM approve_expense(pg_temp.k('s'));
  p := pg_temp.prev();
  PERFORM pg_temp.eq('c is settled', pg_temp.pnets(p, 'before')->'c JPY', NULL::jsonb);
  PERFORM pg_temp.eq('c owes again', pg_temp.pnets(p, 'after')->'c JPY', '-83'::jsonb);
  PERFORM pg_temp.eq('add keeps c settled', pg_temp.pnets(pg_temp.prev(pg_temp.ch('{"x":"add"}')), 'after')->'c JPY', NULL::jsonb);
  PERFORM pg_temp.mrg(p);
  PERFORM pg_temp.eq('as announced', pg_temp.nets()->'c JPY', '-83'::jsonb);
END $$;

-- 10. two currencies: each in its own, no FX
DO $$ DECLARE p jsonb; BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.exp('x', 'JPY', 'a', '{"a":250,"b":250,"c":250,"mom":250}');
  PERFORM pg_temp.exp('y', 'TWD', 'c', '{"b":50,"c":50,"mom":50}');
  p := pg_temp.prev();
  PERFORM pg_temp.eq('nets after', pg_temp.pnets(p, 'after'), '{"a JPY":666,"b JPY":-333,"c JPY":-333,"b TWD":-75,"c TWD":75}');
  PERFORM pg_temp.mrg(p);
  PERFORM pg_temp.eq('nets', pg_temp.nets(), pg_temp.pnets(p, 'after'));
  PERFORM pg_temp.sound('two currencies');
END $$;

-- 11. anything that changed after the preview refuses the merge, untouched
DO $$ DECLARE p jsonb; v text; q text; BEGIN
  FOREACH q IN ARRAY ARRAY[
    'SELECT update_expense_with_splits(pg_temp.k(''x''), ''x'', 1000, ''JPY'', pg_temp.k(''a''), now(), pg_temp.sp(''{"a":400,"b":200,"c":200,"mom":200}''))',
    'SELECT update_expense_with_splits(pg_temp.k(''y''), ''new title'', 90, ''JPY'', pg_temp.k(''a''), now(), pg_temp.sp(''{"a":45,"c":45}''))',
    'SELECT delete_expense(pg_temp.k(''x''))',
    'DELETE FROM expenses WHERE id = pg_temp.k(''y'')',
    'SELECT pg_temp.exp(''z'', ''TWD'', ''a'', ''{"a":1,"c":1}'')',
    'SELECT create_settlement(pg_temp.k(''t''), pg_temp.k(''c''), 5, ''TWD'', now())',
    'SELECT pg_temp.act(''c''); SELECT approve_expense(pg_temp.k(''s'')); SELECT pg_temp.act(''a'')'
  ] LOOP
    PERFORM pg_temp.fresh();
    PERFORM pg_temp.exp('x', 'JPY', 'a', '{"a":250,"b":250,"c":250,"mom":250}');
    PERFORM pg_temp.exp('y', 'JPY', 'a', '{"a":45,"c":45}');
    INSERT INTO ids VALUES ('s', create_settlement(pg_temp.k('t'), pg_temp.k('c'), 9, 'TWD', now()));
    p := pg_temp.prev();
    EXECUTE q;
    v := pg_temp.state();
    PERFORM pg_temp.eq('outdated: ' || q, pg_temp.err(format('SELECT pg_temp.mrg(%L)', p)), 'PREVIEW_OUTDATED');
    PERFORM pg_temp.eq('nothing happened: ' || q, pg_temp.state(), v);
  END LOOP;
END $$;

-- 12. choices: exactly the previewed ones, for exactly the listed expenses
DO $$ DECLARE p jsonb; v text; c jsonb; call text := 'SELECT merge_offline_member(pg_temp.k(''t''), pg_temp.k(''mom''), pg_temp.k(''b''), %L, %L::jsonb)'; BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.exp('x', 'JPY', 'a', '{"a":250,"b":250,"c":250,"mom":250}');
  PERFORM pg_temp.exp('y', 'JPY', 'a', '{"a":45,"c":45}');
  p := pg_temp.prev();
  v := pg_temp.state();
  FOREACH c IN ARRAY ARRAY['{}', pg_temp.ch('{"x":"add"}'), pg_temp.ch('{"x":"resplit","y":"add"}'), pg_temp.ch('{"x":"half"}'), '[]', 'null', NULL]::jsonb[] LOOP
    PERFORM pg_temp.eq('not previewed: ' || coalesce(c::text, 'NULL'), pg_temp.err(format(call, p->>'version', c)), 'PREVIEW_OUTDATED');
    IF c IS DISTINCT FROM pg_temp.ch('{"x":"add"}') THEN  -- valid choice, just not the previewed one
      PERFORM pg_temp.eq('forged version: ' || coalesce(c::text, 'NULL'), pg_temp.err(format(call,
        merge_version(pg_temp.k('t'), pg_temp.k('mom'), pg_temp.k('b'), c), c)), 'INVALID_CHOICES');
    END IF;
  END LOOP;
  PERFORM pg_temp.eq('no version', pg_temp.err(format(call, NULL, p->'choices')), 'PREVIEW_OUTDATED');
  PERFORM pg_temp.eq('version of another pair', pg_temp.err(format(
    'SELECT merge_offline_member(pg_temp.k(''t''), pg_temp.k(''dad''), pg_temp.k(''b''), %L, %L::jsonb)', p->>'version', p->'choices')), 'PREVIEW_OUTDATED');
  PERFORM pg_temp.eq('preview refuses junk', pg_temp.err('SELECT pg_temp.prev(''{"x":"add"}'')'), 'INVALID_CHOICES');
  PERFORM pg_temp.eq('nothing happened', pg_temp.state(), v);
END $$;

-- 13. who may: only the creator, only inside the trip, only a placeholder + a live account
DO $$ DECLARE p jsonb; v text; f text; v_other uuid; BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.exp('x', 'JPY', 'a', '{"a":250,"b":250,"c":250,"mom":250}');
  p := pg_temp.prev();
  v := pg_temp.state();
  FOREACH f IN ARRAY ARRAY['SELECT pg_temp.prev()', format('SELECT pg_temp.mrg(%L)', p), 'SELECT pg_temp.undo()'] LOOP
    PERFORM pg_temp.act('c'); PERFORM pg_temp.eq('member ' || left(f, 20), pg_temp.err(f), 'NOT_OWNER');
    PERFORM pg_temp.act('b'); PERFORM pg_temp.eq('the person ' || left(f, 20), pg_temp.err(f), 'NOT_OWNER');
    PERFORM pg_temp.act('d'); PERFORM pg_temp.eq('outsider ' || left(f, 20), pg_temp.err(f), 'NOT_MEMBER');
    PERFORM set_config('request.jwt.claims', '{}', true); PERFORM pg_temp.eq('nobody ' || left(f, 20), pg_temp.err(f), 'NOT_MEMBER');
  END LOOP;
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.eq('target not a member', pg_temp.err('SELECT pg_temp.prev(NULL, ''mom'', ''d'')'), 'TARGET_UNAVAILABLE');
  PERFORM pg_temp.eq('target is a placeholder', pg_temp.err('SELECT pg_temp.prev(NULL, ''mom'', ''dad'')'), 'TARGET_UNAVAILABLE');
  PERFORM pg_temp.eq('target is itself', pg_temp.err('SELECT pg_temp.prev(NULL, ''mom'', ''mom'')'), 'TARGET_UNAVAILABLE');
  PERFORM pg_temp.eq('an account is not a placeholder', pg_temp.err('SELECT pg_temp.prev(NULL, ''c'', ''b'')'), 'MEMBER_UNAVAILABLE');
  UPDATE profiles SET deleted_at = now() WHERE id = pg_temp.k('b');
  PERFORM pg_temp.eq('deleted account', pg_temp.err(format('SELECT pg_temp.mrg(%L)', p)), 'TARGET_UNAVAILABLE');
  UPDATE profiles SET deleted_at = NULL WHERE id = pg_temp.k('b');
  PERFORM pg_temp.eq('nothing happened', pg_temp.state(), v);
  -- another trip of the same creator
  v_other := pg_temp.k('mom');
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.eq('placeholder of another trip', pg_temp.err(format('SELECT preview_member_merge(%L, %L, %L)',
    pg_temp.k('t'), v_other, pg_temp.k('b'))), 'MEMBER_UNAVAILABLE');
  -- one account, one member per trip: said by the preview already
  PERFORM pg_temp.mrg(pg_temp.prev());
  PERFORM pg_temp.eq('second member', pg_temp.err('SELECT pg_temp.prev(NULL, ''dad'')'), 'ALREADY_BOUND_ANOTHER');
END $$;

-- 14. tables and helpers are out of reach for every client role
DO $$ DECLARE r text; f record; BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    PERFORM pg_temp.eq(r || ' table grants', (SELECT count(*) FROM unnest(ARRAY['member_merges', 'member_merge_rows']) t, unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) x
      WHERE has_table_privilege(r, t, x)), 0::bigint);
    FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN
      ('equal_split', 'merge_shares', 'merge_version', 'merge_expense_state', 'check_member_merge', 'lock_trip_expenses', 'bind_offline_member') LOOP
      IF has_function_privilege(r, f.sig::text, 'EXECUTE') THEN RAISE EXCEPTION 'FAIL: % may execute %', r, f.sig; END IF;
    END LOOP;
  END LOOP;
  PERFORM pg_temp.eq('anon has no RPC', has_function_privilege('anon', 'merge_offline_member(uuid,uuid,uuid,text,jsonb)', 'EXECUTE')
    OR has_function_privilege('anon', 'preview_member_merge(uuid,uuid,uuid,jsonb)', 'EXECUTE') OR has_function_privilege('anon', 'unbind_member(uuid,uuid)', 'EXECUTE'), false);
END $$;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM 1 FROM member_merge_rows; RAISE EXCEPTION 'FAIL: saved rows readable'; EXCEPTION WHEN insufficient_privilege THEN NULL; END $$;
DO $$ BEGIN PERFORM 1 FROM member_merges; RAISE EXCEPTION 'FAIL: merges readable'; EXCEPTION WHEN insufficient_privilege THEN NULL; END $$;
RESET ROLE;

-- 15. undo right away: every column back, both choices; twice; merge again
DO $$ DECLARE v text; i int; BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.exp('x', 'JPY', 'mom', '{"a":250,"b":250,"c":250,"mom":250}');
  PERFORM pg_temp.exp('y', 'TWD', 'a', '{"a":10.5,"b":20,"mom":0.25}');
  PERFORM pg_temp.exp('only_mom', 'TWD', 'b', '{"a":10,"mom":10}');
  PERFORM update_expense_with_splits(pg_temp.k('y'), 'y', 31, 'TWD', pg_temp.k('mom'), now(), pg_temp.sp('{"a":10.5,"b":20,"mom":0.5}'));
  PERFORM create_settlement(pg_temp.k('t'), pg_temp.k('mom'), 7, 'TWD', now());
  v := pg_temp.state();
  FOR i IN 1..2 LOOP
    PERFORM pg_temp.mrg(pg_temp.prev(CASE i WHEN 2 THEN pg_temp.ch('{"x":"add","y":"resplit"}') END));
    PERFORM pg_temp.eq('placeholder no longer named', (SELECT count(*) FROM regexp_split_to_table(pg_temp.state(), E'\n') l
      WHERE l LIKE '%' || pg_temp.k('mom') || '%' AND l NOT LIKE 'binding %'), 0::bigint);
    PERFORM pg_temp.sound('merged ' || i);
    PERFORM pg_temp.eq('can_undo', (SELECT b.merged AND b.can_undo FROM trip_member_bindings(pg_temp.k('t')) b), true);
    PERFORM pg_temp.eq('undo result', pg_temp.undo(), '{"merged":true,"restored":4,"changed":[],"deleted":0}');
    PERFORM pg_temp.eq('undone ' || i, pg_temp.state(), v);
    PERFORM pg_temp.eq('undo again', pg_temp.err('SELECT pg_temp.undo()'), 'NOT_BOUND');
    PERFORM pg_temp.eq('unchanged ' || i, pg_temp.state(), v);
  END LOOP;
  -- afterwards it is a placeholder like any other
  DELETE FROM expenses WHERE trip_id = pg_temp.k('t');
  PERFORM remove_offline_member(pg_temp.k('mom'));
END $$;

-- 16. undo after edits, a deletion and new records
DO $$ DECLARE n jsonb; r jsonb; BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.exp('same', 'JPY', 'mom', '{"a":250,"b":250,"c":250,"mom":250}');
  PERFORM pg_temp.exp('edited', 'JPY', 'a', '{"a":100,"b":100,"mom":100}');
  PERFORM pg_temp.exp('gone', 'JPY', 'a', '{"a":10,"mom":10}');
  PERFORM pg_temp.exp('titled', 'JPY', 'a', '{"a":10,"b":10,"mom":10}');
  PERFORM pg_temp.exp('recoined', 'TWD', 'a', '{"a":10,"b":10,"mom":10}');
  PERFORM pg_temp.mrg(pg_temp.prev());
  PERFORM update_expense_with_splits(pg_temp.k('edited'), 'edited', 300, 'JPY', pg_temp.k('a'), now(), pg_temp.sp('{"a":200,"b":100}'));
  PERFORM update_expense_with_splits(pg_temp.k('titled'), 'new title', 30, 'JPY', pg_temp.k('a'), now(), pg_temp.sp(pg_temp.shares('titled')), 'note');
  PERFORM update_expense_with_splits(pg_temp.k('recoined'), 'recoined', 30, 'JPY', pg_temp.k('a'), now(), pg_temp.sp(pg_temp.shares('recoined')));
  PERFORM delete_expense(pg_temp.k('gone'));
  PERFORM pg_temp.exp('later', 'JPY', 'b', '{"a":30,"b":30}');
  r := pg_temp.undo();
  PERFORM pg_temp.eq('restored / deleted', r - 'changed', '{"merged":true,"restored":2,"deleted":1}');
  PERFORM pg_temp.eq('changed list', (SELECT jsonb_agg(c->>'title' ORDER BY c->>'title') FROM jsonb_array_elements(r->'changed') c), '["edited","recoined"]');
  PERFORM pg_temp.eq('also in the log', (SELECT details->'changed' FROM activity_logs WHERE trip_id = pg_temp.k('t') AND action = 'member.unbound'), r->'changed');
  PERFORM pg_temp.eq('same', pg_temp.shares('same'), '{"a":250,"b":250,"c":250,"mom":250}');
  PERFORM pg_temp.eq('edited stays', pg_temp.shares('edited'), '{"a":200,"b":100}');
  PERFORM pg_temp.eq('titled goes back', pg_temp.shares('titled'), '{"a":10,"b":10,"mom":10}');
  PERFORM pg_temp.eq('and keeps its new title', (SELECT title || note FROM expenses WHERE id = pg_temp.k('titled')), 'new titlenote');
  PERFORM pg_temp.eq('later stays', pg_temp.shares('later'), '{"a":30,"b":30}');
  PERFORM pg_temp.eq('b is still a member, mom is back', (SELECT count(*) FROM trip_members WHERE trip_id = pg_temp.k('t')), 5::bigint);
  PERFORM pg_temp.eq('gone stays gone', (SELECT count(*) FROM expenses WHERE id = pg_temp.k('gone')), 0::bigint);
  PERFORM pg_temp.sound('undo after changes');
END $$;

-- 17. two merges sharing expenses: newest first, then both come back completely
DO $$ DECLARE v text; v1 text; BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.exp('x', 'JPY', 'a', '{"a":200,"b":200,"c":200,"mom":200,"dad":200}');
  v := pg_temp.state();
  PERFORM pg_temp.mrg(pg_temp.prev());
  v1 := pg_temp.state();
  PERFORM pg_temp.mrg(pg_temp.prev(NULL, 'dad', 'c'), 'dad', 'c');
  PERFORM pg_temp.eq('both merged', pg_temp.shares('x'), '{"a":334,"b":333,"c":333}');
  PERFORM pg_temp.eq('older first', pg_temp.err('SELECT pg_temp.undo()'), 'UNDO_LATER_MERGE_FIRST:爸爸');
  PERFORM pg_temp.undo('c');
  PERFORM pg_temp.eq('one undone', pg_temp.state(), v1);
  PERFORM pg_temp.undo('b');
  PERFORM pg_temp.eq('both undone', pg_temp.state(), v);
END $$;

-- 18. somebody else binds / is unbound meanwhile: only ids moved, undo still works
DO $$ DECLARE inv uuid; r jsonb; BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.exp('x', 'JPY', 'dad', '{"a":200,"b":200,"c":200,"mom":200,"dad":200}');
  PERFORM pg_temp.mrg(pg_temp.prev());
  inv := (SELECT invite_token FROM trips WHERE id = pg_temp.k('t'));
  PERFORM pg_temp.act('d'); PERFORM join_trip_as(inv, pg_temp.k('dad'));
  PERFORM pg_temp.act('a'); r := pg_temp.undo();
  PERFORM pg_temp.eq('after a bind', r, '{"merged":true,"restored":1,"changed":[],"deleted":0}');
  PERFORM pg_temp.eq('d has dad''s share', pg_temp.shares('x'), '{"a":200,"b":200,"c":200,"mom":200,"d":200}');
  PERFORM pg_temp.mrg(pg_temp.prev());
  PERFORM pg_temp.eq('first-time unbind result', pg_temp.undo('d'), '{"merged":false}');
  r := pg_temp.undo();
  PERFORM pg_temp.eq('after an unbind', r, '{"merged":true,"restored":1,"changed":[],"deleted":0}');
  PERFORM pg_temp.eq('dad again', pg_temp.shares('x'), '{"a":200,"b":200,"c":200,"mom":200,"dad":200}');
  PERFORM pg_temp.sound('rename');
END $$;

-- 19. a merge from before 0030 has nothing saved
DO $$ BEGIN
  PERFORM pg_temp.fresh();
  PERFORM bind_offline_member(pg_temp.k('t'), pg_temp.k('mom'), pg_temp.k('b'));
  PERFORM pg_temp.eq('can_undo', (SELECT b.can_undo FROM trip_member_bindings(pg_temp.k('t')) b), false);
  PERFORM pg_temp.eq('old merge', pg_temp.err('SELECT pg_temp.undo()'), 'MERGED_BINDING');
END $$;

-- 20. the same request again: same answer, nothing twice; a stale one is refused
DO $$ DECLARE p jsonb; v text; BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.exp('x', 'JPY', 'a', '{"a":250,"b":250,"c":250,"mom":250}');
  p := pg_temp.prev();
  PERFORM pg_temp.mrg(p);
  v := pg_temp.state();
  PERFORM pg_temp.eq('retry', pg_temp.mrg(p), '{"offline_name":"媽媽","already_done":true}');
  PERFORM pg_temp.eq('other choices', pg_temp.err(format('SELECT merge_offline_member(%L, %L, %L, ''x'', ''{}'')', pg_temp.k('t'), pg_temp.k('mom'), pg_temp.k('b'))), 'MEMBER_UNAVAILABLE');
  PERFORM pg_temp.act('c');
  PERFORM pg_temp.eq('retry by someone else', pg_temp.err(format('SELECT pg_temp.mrg(%L)', p)), 'NOT_OWNER');
  PERFORM pg_temp.eq('once', pg_temp.state(), v);
  PERFORM pg_temp.eq('one log entry', (SELECT count(*) FROM activity_logs WHERE trip_id = pg_temp.k('t') AND action = 'member.bound'), 1::bigint);
END $$;

-- 21. a failure at the very end leaves nothing behind, in either direction
CREATE FUNCTION pg_temp.boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF current_setting('test.boom', true) = NEW.action THEN RAISE EXCEPTION 'BOOM'; END IF; RETURN NEW; END $$;
CREATE TRIGGER boom BEFORE INSERT ON activity_logs FOR EACH ROW EXECUTE FUNCTION pg_temp.boom();
DO $$ DECLARE v text; BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.exp('x', 'JPY', 'mom', '{"a":250,"b":250,"c":250,"mom":250}');
  v := pg_temp.state();
  PERFORM set_config('test.boom', 'member.bound', true);
  PERFORM pg_temp.eq('merge breaks', pg_temp.err('SELECT pg_temp.mrg(pg_temp.prev())'), 'BOOM');
  PERFORM pg_temp.eq('no half merge', pg_temp.state(), v);
  PERFORM pg_temp.eq('nothing saved', (SELECT count(*) FROM member_merges WHERE trip_id = pg_temp.k('t')), 0::bigint);
  PERFORM set_config('test.boom', '', true);
  PERFORM pg_temp.mrg(pg_temp.prev());
  v := pg_temp.state();
  PERFORM set_config('test.boom', 'member.unbound', true);
  PERFORM pg_temp.eq('undo breaks', pg_temp.err('SELECT pg_temp.undo()'), 'BOOM');
  PERFORM pg_temp.eq('no half undo', pg_temp.state(), v);
  PERFORM set_config('test.boom', '', true);
END $$;

-- 22. the exclusive link: refused for a member, still good for someone outside
DO $$ DECLARE v text; BEGIN
  PERFORM pg_temp.fresh();
  PERFORM pg_temp.exp('x', 'JPY', 'a', '{"a":250,"b":250,"c":250,"mom":250}');
  INSERT INTO ids VALUES ('tok', create_member_claim(pg_temp.k('mom')));
  v := pg_temp.state();
  PERFORM pg_temp.eq('creator', pg_temp.err('SELECT claim_offline_member(pg_temp.k(''tok''))'), 'MERGE_NOT_OWNER');
  PERFORM pg_temp.act('b');
  PERFORM pg_temp.eq('member', pg_temp.err('SELECT claim_offline_member(pg_temp.k(''tok''))'), 'MERGE_NOT_OWNER');
  PERFORM pg_temp.eq('nothing happened', pg_temp.state(), v);
  PERFORM pg_temp.act('d');
  PERFORM pg_temp.eq('newcomer', (SELECT c.merged FROM claim_offline_member(pg_temp.k('tok')) c), false);
  PERFORM pg_temp.eq('took over', pg_temp.shares('x'), '{"a":250,"b":250,"c":250,"d":250}');
END $$;

DO $$ BEGIN RAISE NOTICE 'merge smoke: ALL PASS'; END $$;
ROLLBACK;
