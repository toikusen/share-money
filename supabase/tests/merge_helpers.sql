-- Shared by merge_smoke.sql and merge_random_smoke.sql (\ir), inside their transaction.
-- a = trip creator, b = the person who joined, c = member, d / e = outside.
CREATE TEMP TABLE ids (key text PRIMARY KEY, id uuid NOT NULL);
INSERT INTO ids SELECT k, md5('merge-' || k)::uuid FROM unnest(ARRAY['a','b','c','d','e']) k;
INSERT INTO auth.users (id, email) SELECT id, key || '@merge.test' FROM ids;

CREATE FUNCTION pg_temp.k(p text) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v uuid := (SELECT id FROM ids WHERE key = p);
BEGIN IF v IS NULL THEN RAISE EXCEPTION 'FAIL: unknown key %', p; END IF; RETURN v; END $$;
CREATE FUNCTION pg_temp.act(p text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', pg_temp.k(p), 'role', 'authenticated')::text, true) $$;
CREATE FUNCTION pg_temp.eq(p_label text, p_got anyelement, p_want anyelement) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'FAIL: %: got %, want %', p_label, p_got, p_want; END IF; END $$;
-- error of a statement ('' = none); its effects are rolled back when it fails
CREATE FUNCTION pg_temp.err(p_sql text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN EXECUTE p_sql; RETURN ''; EXCEPTION WHEN OTHERS THEN RETURN SQLERRM; END $$;

-- a new trip 't' (JPY) with a, b, c and the placeholders mom and dad, joined in that order
CREATE FUNCTION pg_temp.fresh() RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_t uuid;
BEGIN
  DELETE FROM ids WHERE key NOT IN ('a', 'b', 'c', 'd', 'e');
  INSERT INTO trips (name, created_by, foreign_currency, exchange_rate) VALUES ('trip', pg_temp.k('a'), 'JPY', 0.2155) RETURNING id INTO v_t;
  INSERT INTO trip_members (trip_id, user_id, joined_at)
  SELECT v_t, pg_temp.k(x), '2026-01-01 12:34:56.789+08'::timestamptz + n * interval '1 day' FROM unnest(ARRAY['a','b','c']) WITH ORDINALITY u(x, n);
  PERFORM pg_temp.act('a');
  INSERT INTO ids VALUES ('t', v_t), ('mom', add_offline_member(v_t, '媽媽')), ('dad', add_offline_member(v_t, '爸爸'));
  UPDATE trip_members SET joined_at = '2026-01-10' WHERE trip_id = v_t AND user_id = pg_temp.k('mom');
  UPDATE trip_members SET joined_at = '2026-01-11' WHERE trip_id = v_t AND user_id = pg_temp.k('dad');
END $$;
-- {"a": 10, "mom": 20} → p_splits
CREATE FUNCTION pg_temp.sp(p jsonb) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_agg(jsonb_build_object('user_id', pg_temp.k(key), 'amount', value)) FROM jsonb_each(p) $$;
CREATE FUNCTION pg_temp.exp(p_key text, p_cur text, p_payer text, p_splits jsonb) RETURNS void LANGUAGE sql AS $$
  INSERT INTO ids SELECT p_key, create_expense_with_splits(pg_temp.k('t'), p_key,
    (SELECT sum(value::numeric) FROM jsonb_each_text(p_splits)), p_cur, pg_temp.k(p_payer), now(), pg_temp.sp(p_splits)) $$;
CREATE FUNCTION pg_temp.shares(p_key text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_object_agg(i.key, s.amount) FROM expense_splits s JOIN ids i ON i.id = s.user_id WHERE s.expense_id = pg_temp.k(p_key) $$;
-- {"expense key": "add"} → p_choices
CREATE FUNCTION pg_temp.ch(p jsonb) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_object_agg(pg_temp.k(key), value) FROM jsonb_each(p) $$;
CREATE FUNCTION pg_temp.prev(p_choices jsonb DEFAULT NULL, p_off text DEFAULT 'mom', p_user text DEFAULT 'b') RETURNS jsonb LANGUAGE sql AS $$
  SELECT preview_member_merge(pg_temp.k('t'), pg_temp.k(p_off), pg_temp.k(p_user), p_choices) $$;
CREATE FUNCTION pg_temp.mrg(p jsonb, p_off text DEFAULT 'mom', p_user text DEFAULT 'b') RETURNS jsonb LANGUAGE sql AS $$
  SELECT merge_offline_member(pg_temp.k('t'), pg_temp.k(p_off), pg_temp.k(p_user), p->>'version', p->'choices') $$;
CREATE FUNCTION pg_temp.undo(p_user text DEFAULT 'b') RETURNS jsonb LANGUAGE sql AS $$
  SELECT unbind_member(pg_temp.k('t'), pg_temp.k(p_user)) $$;
-- one expense of a preview, shares keyed by name
CREATE FUNCTION pg_temp.item(p jsonb, p_key text, p_field text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_object_agg(i.key, s->p_field) FROM jsonb_array_elements(p->'expenses') e, jsonb_array_elements(e->'shares') s
  JOIN ids i ON i.id = (s->>'user_id')::uuid WHERE e->>'expense_id' = pg_temp.k(p_key)::text $$;

-- Independent of the RPCs: net per person and currency, over what the balance
-- page counts (countsTowardBalance).
CREATE FUNCTION pg_temp.nets() RETURNS jsonb LANGUAGE sql AS $$
  WITH e AS (
    SELECT x.* FROM expenses x WHERE x.trip_id = pg_temp.k('t') AND (SELECT count(*) > 0 AND bool_and(
      s.approval_status = 'approved' OR (x.kind = 'expense' AND s.approval_status = 'pending')) FROM expense_splits s WHERE s.expense_id = x.id)
  ), m AS (
    SELECT paid_by AS u, currency, amount FROM e
    UNION ALL SELECT s.user_id, e.currency, -s.amount FROM e JOIN expense_splits s ON s.expense_id = e.id
  )
  SELECT coalesce(jsonb_object_agg(i.key || ' ' || g.currency, g.net), '{}') FROM
    (SELECT u, currency, sum(amount) AS net FROM m GROUP BY 1, 2 HAVING sum(amount) <> 0) g JOIN ids i ON i.id = g.u $$;
-- the non-zero before / after nets of a preview, in the same shape
CREATE FUNCTION pg_temp.pnets(p jsonb, p_field text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT coalesce(jsonb_object_agg(i.key || ' ' || (n->>'currency'), n->p_field) FILTER (WHERE (n->>p_field)::numeric <> 0), '{}')
  FROM jsonb_array_elements(p->'nets') n JOIN ids i ON i.id = (n->>'user_id')::uuid $$;
-- Every column of every row of the trip. Not in it: the versions (they only go up), the bound / unbound log
-- entries (new history) and the claim link (a merge ends it for good).
CREATE FUNCTION pg_temp.state() RETURNS text LANGUAGE sql AS $$
  SELECT string_agg(r, E'\n' ORDER BY r) FROM (
    SELECT 'expense ' || (to_jsonb(e) - 'version')::text AS r FROM expenses e WHERE e.trip_id = pg_temp.k('t')
    UNION ALL SELECT 'split ' || s::text FROM expense_splits s JOIN expenses e ON e.id = s.expense_id WHERE e.trip_id = pg_temp.k('t')
    UNION ALL SELECT 'member ' || (to_jsonb(tm) - 'setting_versions')::text || (to_jsonb(p) - 'setting_versions')::text FROM trip_members tm JOIN profiles p ON p.id = tm.user_id WHERE tm.trip_id = pg_temp.k('t')
    UNION ALL SELECT 'binding ' || b::text FROM member_bindings b WHERE b.trip_id = pg_temp.k('t')
    UNION ALL SELECT 'trip ' || (to_jsonb(t) - 'setting_versions')::text FROM trips t WHERE t.id = pg_temp.k('t')
    UNION ALL SELECT 'log ' || a::text FROM activity_logs a WHERE a.trip_id = pg_temp.k('t') AND a.action NOT IN ('member.bound', 'member.unbound')
  ) x $$;
-- nothing dangling, every expense adds up, everybody together nets 0
CREATE FUNCTION pg_temp.sound(p_label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM expenses e WHERE e.trip_id = pg_temp.k('t')
             AND (e.amount <> (SELECT sum(amount) FROM expense_splits WHERE expense_id = e.id)
                  OR e.paid_by NOT IN (SELECT user_id FROM trip_members WHERE trip_id = e.trip_id)
                  OR EXISTS (SELECT 1 FROM expense_splits s WHERE s.expense_id = e.id
                             AND s.user_id NOT IN (SELECT user_id FROM trip_members WHERE trip_id = e.trip_id)))) THEN
    RAISE EXCEPTION 'FAIL: %: splits do not add up, or name a non-member', p_label; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_each_text(pg_temp.nets()) n GROUP BY split_part(n.key, ' ', 2) HAVING sum(n.value::numeric) <> 0) THEN
    RAISE EXCEPTION 'FAIL: %: nets do not sum to 0: %', p_label, pg_temp.nets(); END IF;
END $$;
GRANT ALL ON ids TO authenticated, anon;
