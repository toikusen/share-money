-- SHARE-MERGE-3: random ledgers. The preview equals what the merge does, and an
-- undo right away gives back every column. Same rules as merge_smoke.sql:
--   supabase/tests/run_local.sh merge_random_smoke
BEGIN;
\ir merge_helpers.sql
SELECT setseed(0.42);

-- one random record between random people; equal, near-equal or custom amounts
CREATE FUNCTION pg_temp.random_record(p_people text[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_cur  text := (ARRAY['JPY', 'TWD'])[1 + floor(random() * 2)];
  v_unit numeric := CASE v_cur WHEN 'JPY' THEN 1 ELSE 0.01 END;
  v_who  text[] := (SELECT array_agg(x ORDER BY random()) FROM unnest(p_people) x);
  v_n    int := 1 + floor(random() * cardinality(p_people));
  v_amt  numeric[];
  v_id   uuid;
BEGIN
  v_who := v_who[1:v_n];
  IF random() < 0.25 THEN  -- settlement, sometimes unconfirmed; any two people, as old bindings can leave them
    v_who := (SELECT array_agg(x ORDER BY random()) FROM unnest(p_people) x);
    INSERT INTO expenses (trip_id, title, amount, currency, paid_by, paid_at, created_by, kind)
    VALUES (pg_temp.k('t'), '還款', v_unit * (1 + floor(random() * 5000))::int, v_cur, pg_temp.k(v_who[1]), now(), pg_temp.k('a'), 'settlement') RETURNING id INTO v_id;
    INSERT INTO expense_splits SELECT v_id, pg_temp.k(v_who[2]), amount, (ARRAY['approved', 'pending', 'rejected'])[1 + floor(random() * 3)] FROM expenses WHERE id = v_id;
    INSERT INTO activity_logs (trip_id, actor_id, action, details) SELECT trip_id, created_by, 'settlement.created',
      jsonb_build_object('amount', amount, 'currency', currency, 'to_user', pg_temp.k(v_who[2]), 'from_user', paid_by) FROM expenses WHERE id = v_id;
    RETURN;
  END IF;
  IF random() < 0.6 THEN
    v_amt := equal_split(v_unit * (1 + floor(random() * 200000))::int, v_n, v_cur);
  ELSE
    v_amt := (SELECT array_agg(v_unit * (1 + floor(random() * 3000))::int) FROM generate_series(1, v_n));
  END IF;
  v_id := create_expense_with_splits(pg_temp.k('t'), 'x', (SELECT sum(x) FROM unnest(v_amt) x), v_cur,
    pg_temp.k(p_people[1 + floor(random() * cardinality(p_people))]), now(),
    (SELECT jsonb_agg(jsonb_build_object('user_id', pg_temp.k(w), 'amount', x)) FROM unnest(v_who, v_amt) u(w, x)));
  IF random() < 0.2 THEN  -- edited: the log names people in old / new
    PERFORM update_expense_with_splits(v_id, 'y', (SELECT amount FROM expenses WHERE id = v_id), v_cur, pg_temp.k(p_people[1]), now(),
      (SELECT jsonb_agg(jsonb_build_object('user_id', user_id, 'amount', amount)) FROM expense_splits WHERE expense_id = v_id));
  END IF;
  IF random() < 0.1 THEN  -- left over from before 0028
    UPDATE expense_splits SET approval_status = (ARRAY['pending', 'rejected'])[1 + floor(random() * 2)]
    WHERE expense_id = v_id AND user_id = pg_temp.k(v_who[1]);
  END IF;
END $$;

DO $$
DECLARE
  p jsonb; c jsonb; n0 jsonb; n1 jsonb; v text; v1 text; total text;
  shared int := 0; resplit int := 0; round int;
BEGIN
  FOR round IN 1..200 LOOP
    PERFORM pg_temp.fresh();
    FOR i IN 1..(3 + floor(random() * 12)) LOOP
      PERFORM pg_temp.random_record(ARRAY['mom', 'b', 'a', 'c', 'dad']);
    END LOOP;
    v  := pg_temp.state();
    n0 := pg_temp.nets();
    total := (SELECT string_agg(id || ' ' || amount || currency, ',' ORDER BY id) FROM expenses WHERE trip_id = pg_temp.k('t'));

    p := pg_temp.prev();
    SELECT jsonb_object_agg(key, (ARRAY['resplit', 'add'])[1 + floor(random() * 2)]) INTO c
    FROM jsonb_each(p->'choices') WHERE random() < 0.5;
    p := pg_temp.prev(c);
    shared := shared + jsonb_array_length(p->'expenses');
    PERFORM pg_temp.eq('before', pg_temp.pnets(p, 'before'), n0);
    PERFORM pg_temp.eq('preview is read-only', pg_temp.state(), v);

    PERFORM pg_temp.mrg(p);
    v1 := pg_temp.state();
    n1 := pg_temp.nets();
    PERFORM pg_temp.sound('merged, round ' || round);
    PERFORM pg_temp.eq('nets = preview, round ' || round, n1, pg_temp.pnets(p, 'after'));
    PERFORM pg_temp.eq('totals', (SELECT string_agg(id || ' ' || amount || currency, ',' ORDER BY id) FROM expenses WHERE trip_id = pg_temp.k('t')), total);
    -- every listed share is what the preview said
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p->'expenses') e CROSS JOIN LATERAL jsonb_array_elements(e->'shares') s
      LEFT JOIN expense_splits x ON x.expense_id = (e->>'expense_id')::uuid AND x.user_id = (s->>'user_id')::uuid
      WHERE coalesce(x.amount, 0) <> (s->>(p->'choices'->>(e->>'expense_id')))::numeric) THEN
      RAISE EXCEPTION 'FAIL: shares differ from the preview, round %', round; END IF;
    -- without a re-split nobody else's net moves
    IF NOT EXISTS (SELECT 1 FROM jsonb_each_text(p->'choices') WHERE value = 'resplit') THEN
      PERFORM pg_temp.eq('add only, round ' || round, n1 - 'b JPY' - 'b TWD', n0 - 'b JPY' - 'b TWD' - 'mom JPY' - 'mom TWD');
    ELSE resplit := resplit + 1; END IF;

    IF random() < 0.5 THEN  -- a second merge on top, both undone, newest first
      PERFORM pg_temp.mrg(pg_temp.prev(NULL, 'dad', 'c'), 'dad', 'c');
      PERFORM pg_temp.sound('two merges, round ' || round);
      PERFORM pg_temp.undo('c');
      PERFORM pg_temp.eq('second undone, round ' || round, pg_temp.state(), v1);
    END IF;
    PERFORM pg_temp.eq('nothing left behind', (pg_temp.undo('b')->'changed'), '[]'::jsonb);
    PERFORM pg_temp.eq('undone, round ' || round, pg_temp.state(), v);
  END LOOP;
  IF shared < 200 OR resplit < 50 THEN RAISE EXCEPTION 'FAIL: vacuous: % shared expenses, % rounds with a re-split', shared, resplit; END IF;
  RAISE NOTICE 'merge random smoke: ALL PASS (% shared expenses, % rounds with a re-split)', shared, resplit;
END $$;
ROLLBACK;
