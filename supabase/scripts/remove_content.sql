-- supabase/scripts/remove_content.sql
-- Operator step, NOT a migration: takes a text out of a ledger, everywhere it is kept,
-- without touching an amount. Needs 0039. Take a backup first: this cannot be undone.
--
--   psql -v kind=expense -v id=<uuid> -f supabase/scripts/remove_content.sql                  lists what would change
--   psql -v kind=expense -v id=<uuid> -v mode=apply -f supabase/scripts/remove_content.sql    changes it
--
--   kind=expense   its title and note, also what it was called before
--   kind=note      only the note of an expense; its title stays
--   kind=member    the name of an account, or of an offline member, also when somebody took it over
--   kind=trip      the name of a ledger
--   kind=activity  what one entry says, for an expense or offline member that is deleted;
--                  any of its entries will do: also what it was called before and later
--
-- As long as the expense is there, use kind=expense. Only when it is deleted, use kind=activity.
-- On an entry about undoing a merge, that takes out the titles of ALL the expenses it lists,
-- with what they were called before and later, and their notes. That cannot be undone:
-- read the list of the check first.
--
-- The entries of the activity do not say which expense they are about. They are found by
-- exactly the same text in the same field of the same ledger, so read the list: another
-- expense with the very same title loses it in the activity too (its own row stays).
-- So does what such another one was called before it got that title, and every entry with
-- that text, whoever wrote it. Changes from before the expense itself are not followed;
-- with kind=activity nobody knows when it was made, so there all are.
-- Reports keep what they quoted. Never commit real ids to this repository.
\set ON_ERROR_STOP on
\pset pager off
\if :{?mode}
\else
  \set mode check
\endif

BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT set_config('op.kind', :'kind', true), set_config('op.id', :'id', true), set_config('op.mode', :'mode', true) \g /dev/null

CREATE TEMP TABLE op_changes (n int GENERATED ALWAYS AS IDENTITY, place text, was text, becomes text) ON COMMIT DROP;

-- Only the named fields, and only when the whole field is one of the texts.
-- The same for an entry and its copies in the merge snapshots: undoing compares them.
CREATE FUNCTION pg_temp.scrub(d jsonb, p_titles text[], p_names text[], p_located text[], p_name text, p_members text[])
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v_gone constant jsonb := to_jsonb('（內容已移除）'::text);
  v_notes boolean := coalesce(d->>'title' = ANY (p_located), false);
  v_path text[];
BEGIN
  FOREACH v_path SLICE 1 IN ARRAY ARRAY[['title', ''], ['old', 'title'], ['new', 'title']] LOOP
    v_path := array_remove(v_path, '');
    IF d #>> v_path = ANY (p_titles) THEN d := jsonb_set(d, v_path, v_gone); END IF;
  END LOOP;
  IF v_notes THEN
    FOREACH v_path SLICE 1 IN ARRAY ARRAY[['old', 'note'], ['new', 'note']] LOOP
      IF d #>> v_path <> '' THEN d := jsonb_set(d, v_path, v_gone); END IF;
    END LOOP;
  END IF;
  IF jsonb_typeof(d->'changed') = 'array' THEN
    d := jsonb_set(d, '{changed}', (SELECT coalesce(jsonb_agg(CASE WHEN c.x->>'title' = ANY (p_titles) THEN jsonb_set(c.x, '{title}', v_gone) ELSE c.x END ORDER BY c.i), '[]')
                                    FROM jsonb_array_elements(d->'changed') WITH ORDINALITY c(x, i)));
  END IF;
  -- Another offline member of the same name keeps it. Not every entry says whose it is.
  IF d->>'offline_id' <> ALL (p_members) THEN RETURN d; END IF;
  FOREACH v_path SLICE 1 IN ARRAY ARRAY[['name'], ['old_name'], ['offline_name']] LOOP
    IF d #>> v_path = ANY (p_names) THEN d := jsonb_set(d, v_path, to_jsonb(p_name)); END IF;
  END LOOP;
  RETURN d;
END;
$$;

-- Everything that an amount depends on
CREATE FUNCTION pg_temp.money(p_trip uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT md5(coalesce(string_agg(concat_ws('|', e.id, e.kind, e.amount, e.currency, e.paid_by, e.created_by, e.paid_at, e.created_at,
    (SELECT string_agg(concat_ws(':', s.user_id, s.amount, s.approval_status), ',' ORDER BY s.user_id) FROM public.expense_splits s WHERE s.expense_id = e.id)), ';' ORDER BY e.id), '')
    || (SELECT coalesce(string_agg(tm.user_id::text, ',' ORDER BY tm.user_id), '') FROM public.trip_members tm WHERE tm.trip_id = p_trip)
    || (SELECT concat_ws('|', t.foreign_currency, t.exchange_rate) FROM public.trips t WHERE t.id = p_trip))
  FROM public.expenses e WHERE e.trip_id = p_trip
$$;

DO $$
DECLARE
  v_kind    text := current_setting('op.kind');
  v_id      uuid := current_setting('op.id')::uuid;
  v_gone    constant text := '（內容已移除）';
  v_trip    uuid;
  v_name    text;              -- what an offline member is called from now on
  v_titles  text[] := '{}';    -- to take out
  v_located text[] := '{}';    -- titles whose entries lose their notes
  v_names   text[] := '{}';
  v_d       jsonb;
  v_money   text;
  v_more    text[];
  v_later   text[] := '{}';    -- what a deleted one was called after this entry
  v_renamed text[] := '{}';
  v_since   timestamptz := '-infinity';  -- when the expense was made
  v_expense boolean;           -- it is about an expense
  v_member  text;
  v_members text[];            -- the ids of this offline member, also of who took it over; NULL = not known
BEGIN
  IF current_setting('op.mode') NOT IN ('check', 'apply') THEN RAISE EXCEPTION 'mode must be check or apply'; END IF;

  IF v_kind IN ('expense', 'note') THEN SELECT trip_id INTO v_trip FROM public.expenses WHERE id = v_id;
  ELSIF v_kind = 'trip' THEN v_trip := v_id;
  ELSIF v_kind = 'activity' THEN SELECT trip_id INTO v_trip FROM public.activity_logs WHERE id = v_id;
  ELSIF v_kind = 'member' THEN
    SELECT coalesce(p.offline_trip_id, b.trip_id) INTO v_trip FROM public.profiles p LEFT JOIN public.member_bindings b ON b.offline_id = p.id WHERE p.id = v_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'no such member'; END IF;
  ELSE RAISE EXCEPTION 'kind must be expense, note, member, trip or activity'; END IF;

  -- Ledger first, like every write; then read, as it may just have changed.
  PERFORM 1 FROM public.trips WHERE id = v_trip FOR UPDATE;
  IF NOT FOUND AND v_kind <> 'member' THEN RAISE EXCEPTION 'no such %, or its ledger is deleted', v_kind; END IF;
  PERFORM 1 FROM public.expenses WHERE trip_id = v_trip ORDER BY id FOR UPDATE;
  v_money := pg_temp.money(v_trip);

  IF v_kind IN ('expense', 'note') THEN
    SELECT ARRAY[title], created_at INTO v_located, v_since FROM public.expenses WHERE id = v_id;
    IF v_located IS NULL THEN RAISE EXCEPTION 'no such expense any more'; END IF;
  ELSIF v_kind = 'activity' THEN
    SELECT details INTO v_d FROM public.activity_logs WHERE id = v_id AND action <> 'trip.info_updated';
    IF v_d IS NULL THEN RAISE EXCEPTION 'nothing to remove in this entry, use kind=trip for the name of a ledger'; END IF;
    v_located := array_remove(ARRAY[v_d->>'title', v_d#>>'{old,title}', v_d#>>'{new,title}']
      || ARRAY(SELECT c->>'title' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_d->'changed') = 'array' THEN v_d->'changed' ELSE '[]' END) c), NULL);
    v_member := v_d->>'offline_id';
    v_names := array_remove(ARRAY[v_d->>'name', v_d->>'old_name', v_d->>'offline_name'], NULL);
    v_name := '（內容已移除）';
  ELSIF v_kind = 'member' THEN
    PERFORM 1 FROM public.profiles WHERE id = v_id FOR NO KEY UPDATE;
    v_name := public.new_member_name(v_id);
    v_member := v_id;
    IF v_trip IS NOT NULL THEN
      SELECT array_remove(ARRAY[p.display_name, b.offline_name], v_name) INTO v_names
      FROM public.profiles p LEFT JOIN public.member_bindings b ON b.offline_id = p.id WHERE p.id = v_id;
      v_names := array_remove(v_names, NULL);
    END IF;
  END IF;

  -- Taking over an offline member puts the id of the account into its entries
  IF v_member IS NOT NULL THEN
    SELECT array_agg(DISTINCT x) INTO v_members FROM (
      SELECT v_member AS x
      UNION ALL SELECT unnest(ARRAY[b.offline_id::text, b.user_id::text]) FROM public.member_bindings b
      WHERE b.trip_id = v_trip AND v_member IN (b.offline_id::text, b.user_id::text)
      UNION ALL SELECT unnest(ARRAY[a.details->>'offline_id', a.details->>'user_id']) FROM public.activity_logs a
      WHERE a.trip_id = v_trip AND a.action = 'member.unbound' AND v_member IN (a.details->>'offline_id', a.details->>'user_id')) ids
    WHERE x IS NOT NULL;
  END IF;

  -- What was removed before has the title of every other one that was: never followed from there
  v_expense := cardinality(v_located) > 0;
  v_located := array_remove(v_located, v_gone);

  -- What it was called later. Followed on its own: back again from there would lead to others
  -- that only ended up with the same title. Anything else still has its last one.
  IF v_kind = 'activity' THEN
    v_later := v_located;
    LOOP
      SELECT array_agg(DISTINCT details#>>'{new,title}') INTO v_more FROM public.activity_logs
      WHERE trip_id = v_trip AND action = 'expense.updated' AND details#>>'{old,title}' = ANY (v_later) AND details#>>'{new,title}' <> ALL (v_later || v_gone);
      EXIT WHEN v_more IS NULL;
      v_later := v_later || v_more;
    END LOOP;
    v_renamed := v_names;
    LOOP
      SELECT array_agg(DISTINCT details->>'name') INTO v_more FROM public.activity_logs
      WHERE trip_id = v_trip AND action = 'member.renamed_offline' AND (details->>'offline_id' <> ALL (v_members)) IS NOT TRUE AND details->>'old_name' = ANY (v_renamed) AND details->>'name' <> ALL (v_renamed || v_name);
      EXIT WHEN v_more IS NULL;
      v_renamed := v_renamed || v_more;
    END LOOP;
  END IF;

  -- What it was called before, backwards from one change to the one before it
  LOOP
    SELECT array_agg(DISTINCT details#>>'{old,title}') INTO v_more FROM public.activity_logs
    WHERE trip_id = v_trip AND action = 'expense.updated' AND created_at >= v_since AND details#>>'{new,title}' = ANY (v_located) AND details#>>'{old,title}' <> ALL (v_located || v_gone);
    EXIT WHEN v_more IS NULL;
    v_located := v_located || v_more;
  END LOOP;
  LOOP
    SELECT array_agg(DISTINCT details->>'old_name') INTO v_more FROM public.activity_logs
    WHERE trip_id = v_trip AND action = 'member.renamed_offline' AND (details->>'offline_id' <> ALL (v_members)) IS NOT TRUE AND details->>'name' = ANY (v_names) AND details->>'old_name' <> ALL (v_names || v_name);
    EXIT WHEN v_more IS NULL;
    v_names := v_names || v_more;
  END LOOP;
  v_located := v_located || v_later;
  v_names := v_names || v_renamed;
  IF v_kind <> 'note' THEN v_titles := v_located; END IF;
  -- Whoever writes a new note to what was removed leaves an entry with that title
  IF v_expense THEN v_located := v_located || v_gone; END IF;

  IF v_kind IN ('expense', 'note') THEN
    INSERT INTO op_changes (place, was, becomes)
    SELECT 'expense: title', title, v_gone FROM public.expenses WHERE id = v_id AND v_kind = 'expense' AND title <> v_gone
    UNION ALL SELECT 'expense: note', note, v_gone FROM public.expenses WHERE id = v_id AND note <> v_gone;
    UPDATE public.expenses SET title = CASE v_kind WHEN 'expense' THEN v_gone ELSE title END, note = CASE WHEN note IS NOT NULL THEN v_gone END
    WHERE id = v_id AND ((v_kind = 'expense' AND title <> v_gone) OR note <> v_gone);
  ELSIF v_kind = 'trip' THEN
    INSERT INTO op_changes (place, was, becomes) SELECT 'ledger: name', name, v_gone FROM public.trips WHERE id = v_id AND name <> v_gone;
    UPDATE public.trips SET name = v_gone WHERE id = v_id AND name <> v_gone;
    INSERT INTO op_changes (place, was, becomes)
    SELECT 'activity: ' || action, details->>'name', v_gone FROM public.activity_logs
    WHERE trip_id = v_id AND action = 'trip.info_updated' AND details->>'name' <> v_gone ORDER BY created_at;
    UPDATE public.activity_logs SET details = jsonb_set(details, '{name}', to_jsonb(v_gone))
    WHERE trip_id = v_id AND action = 'trip.info_updated' AND details->>'name' <> v_gone;
  ELSIF v_kind = 'member' THEN
    INSERT INTO op_changes (place, was, becomes)
    SELECT 'member: name', display_name, v_name FROM public.profiles WHERE id = v_id AND deleted_at IS NULL AND display_name <> v_name
    UNION ALL SELECT 'taken over: name', offline_name, v_name FROM public.member_bindings WHERE offline_id = v_id AND offline_name <> v_name;
    UPDATE public.profiles SET display_name = v_name WHERE id = v_id AND deleted_at IS NULL AND display_name <> v_name;
    UPDATE public.member_bindings SET offline_name = v_name WHERE offline_id = v_id AND offline_name <> v_name;
  END IF;

  INSERT INTO op_changes (place, was, becomes)
  SELECT 'activity: ' || a.action, a.details::text, pg_temp.scrub(a.details, v_titles, v_names, v_located, v_name, v_members)::text FROM public.activity_logs a
  WHERE a.trip_id = v_trip AND a.action <> 'trip.info_updated' AND a.details IS DISTINCT FROM pg_temp.scrub(a.details, v_titles, v_names, v_located, v_name, v_members)
  ORDER BY a.created_at, a.id;
  UPDATE public.activity_logs a SET details = pg_temp.scrub(a.details, v_titles, v_names, v_located, v_name, v_members)
  WHERE a.trip_id = v_trip AND a.action <> 'trip.info_updated' AND a.details IS DISTINCT FROM pg_temp.scrub(a.details, v_titles, v_names, v_located, v_name, v_members);

  -- before and after together, of every merge: undoing compares one and writes the other
  INSERT INTO op_changes (place, was, becomes)
  SELECT 'merge snapshot', r.before::text, pg_temp.scrub(r.before, v_titles, v_names, v_located, v_name, v_members)::text
  FROM public.member_merge_rows r JOIN public.member_merges m ON m.id = r.merge_id
  WHERE m.trip_id = v_trip AND r.kind = 'log' AND r.before IS DISTINCT FROM pg_temp.scrub(r.before, v_titles, v_names, v_located, v_name, v_members) ORDER BY r.merge_id, r.row_id;
  UPDATE public.member_merge_rows r
  SET before = pg_temp.scrub(r.before, v_titles, v_names, v_located, v_name, v_members), after = pg_temp.scrub(r.after, v_titles, v_names, v_located, v_name, v_members)
  FROM public.member_merges m WHERE m.id = r.merge_id AND m.trip_id = v_trip AND r.kind = 'log';

  IF pg_temp.money(v_trip) IS DISTINCT FROM v_money THEN RAISE EXCEPTION 'an amount would change: nothing was done'; END IF;
END;
$$;

SELECT place, was, becomes FROM op_changes ORDER BY n;

SELECT :'mode' = 'apply' AS applying \gset
\if :applying
COMMIT;
\echo 'removed'
\else
ROLLBACK;
\echo 'check only: nothing was changed. Add -v mode=apply'
\endif
