-- supabase/migrations/0030_merge_offline_member.sql
-- SHARE-MERGE-3: the trip creator merges a 臨時成員 (offline member) into the
-- account of the same person who already joined, after a preview, and can undo it.
-- Design: docs/design/SHARE-001-offline-member.md (section 12).
--
-- New:     member_merges, member_merge_rows (what a merge changed, for undo),
--          preview_member_merge, merge_offline_member, and internal helpers.
-- Changed: claim_offline_member refuses someone who is already a member
--          (MERGE_NOT_OWNER); unbind_member also undoes merges made here and
--          returns what happened; trip_member_bindings adds can_undo;
--          bind_offline_member keeps the undo snapshots on the right ids.
-- No existing row is rewritten. The web app from before this migration keeps
-- working. Safe to re-run. Needs 0029.
-- Rollback: supabase/rollback/0030_merge_offline_member.sql
-- (functions kept in sync with supabase/functions/expense_helpers.sql)

CREATE TABLE IF NOT EXISTS member_merges (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,  -- also the merge order
  trip_id           uuid NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  -- cascade: once undone, the placeholder may be deleted like any other
  offline_id        uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  user_id           uuid NOT NULL REFERENCES profiles(id),
  version           text NOT NULL,         -- the preview it was confirmed from
  offline_joined_at timestamptz NOT NULL,
  merged_at         timestamptz NOT NULL DEFAULT now(),
  undone_at         timestamptz
);
CREATE INDEX IF NOT EXISTS member_merges_trip_idx ON member_merges (trip_id);

-- One row per expense / activity log the merge rewrote.
-- expense: {paid_by, amount, currency, splits: {user_id: {amount, status}}}; log: details.
CREATE TABLE IF NOT EXISTS member_merge_rows (
  merge_id bigint NOT NULL REFERENCES member_merges(id) ON DELETE CASCADE,
  kind     text   NOT NULL CHECK (kind IN ('expense', 'log')),
  row_id   uuid   NOT NULL,  -- no FK: outlives a deleted expense
  before   jsonb  NOT NULL,
  after    jsonb,
  PRIMARY KEY (merge_id, kind, row_id)
);

-- RPC-only: RLS without a policy, and no grants.
ALTER TABLE member_merges ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_merge_rows ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON member_merges, member_merge_rows FROM public, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE member_merges_id_seq FROM public, anon, authenticated, service_role;

-- ============================================================
-- equal_split — splitEqually() in src/lib/utils/currency.ts, to the cent: the
-- first amount carries the whole remainder. float8 on purpose. The form
-- computes in doubles, so 17.40 / 4 is 4.38 + 3 x 4.34; exact arithmetic would
-- call that a custom split. Both sides are tested against
-- supabase/tests/equal_split_cases.sql.
-- ============================================================

CREATE OR REPLACE FUNCTION equal_split(p_total numeric, p_count int, p_currency text)
RETURNS numeric[] LANGUAGE sql IMMUTABLE
SET search_path = public
AS $$
  SELECT ARRAY[p_total - b.base * (p_count - 1)] || array_fill(b.base, ARRAY[p_count - 1])
  FROM (SELECT CASE WHEN p_currency IN ('JPY','KRW','VND')
                    THEN floor(p_total::float8 / p_count)::numeric
                    ELSE floor((p_total::float8 / p_count) * 100)::numeric / 100 END AS base
        WHERE p_count > 0) b;
$$;
REVOKE EXECUTE ON FUNCTION equal_split(numeric, int, text) FROM public, anon, authenticated, service_role;

-- What a merge changes on an expense, and what undo compares and puts back.
-- Title, note, date and creator are not in it: editing only those does not
-- stop an undo, and an undo does not touch them. NULL = the expense is gone.
CREATE OR REPLACE FUNCTION merge_expense_state(p_expense_id uuid)
RETURNS jsonb LANGUAGE sql STABLE
SET search_path = public
AS $$
  SELECT jsonb_build_object('paid_by', e.paid_by, 'amount', e.amount, 'currency', e.currency,
    'splits', (SELECT coalesce(jsonb_object_agg(s.user_id, jsonb_build_object('amount', s.amount, 'status', s.approval_status)), '{}'::jsonb)
               FROM expense_splits s WHERE s.expense_id = e.id))
  FROM expenses e WHERE e.id = p_expense_id;
$$;
REVOKE EXECUTE ON FUNCTION merge_expense_state(uuid) FROM public, anon, authenticated, service_role;

-- Call with the trip row already locked. A direct DELETE (expenses_delete
-- policy) does not lock the trip; after this it can't change what we read. One
-- that deletes many rows can deadlock with it: then nothing here has happened.
CREATE OR REPLACE FUNCTION lock_trip_expenses(p_trip_id uuid)
RETURNS void LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  PERFORM 1 FROM expenses e WHERE e.trip_id = p_trip_id ORDER BY e.id FOR UPDATE;
EXCEPTION WHEN deadlock_detected THEN
  RAISE EXCEPTION 'TRY_AGAIN';
END;
$$;
REVOKE EXECUTE ON FUNCTION lock_trip_expenses(uuid) FROM public, anon, authenticated, service_role;

-- ============================================================
-- merge_shares — every expense where BOTH have a share, one row per person,
-- with the two ways to merge it:
--   resplit  equal split over one person fewer. The remainder goes to whoever
--            had the largest share of their own (the placeholder's does not
--            count); ties: who joined first, then user id.
--   added    the account takes both shares, nobody else changes.
-- The placeholder ends at 0 either way. Settlements are never in here (they
-- have one split), nor expenses the placeholder only paid for.
-- ============================================================

CREATE OR REPLACE FUNCTION merge_shares(p_trip_id uuid, p_offline_id uuid, p_user_id uuid)
RETURNS TABLE (expense_id uuid, user_id uuid, is_equal boolean, amount numeric, resplit numeric, added numeric)
LANGUAGE sql STABLE
SET search_path = public
AS $$
  WITH shared AS (
    SELECT e.id, e.amount AS total, e.currency, count(*)::int AS n, array_agg(s.amount ORDER BY s.amount) AS amounts,
           sum(s.amount) FILTER (WHERE s.user_id IN (p_offline_id, p_user_id)) AS both_amount
    FROM expenses e JOIN expense_splits s ON s.expense_id = e.id
    WHERE e.trip_id = p_trip_id AND e.kind = 'expense'
    GROUP BY e.id
    HAVING count(*) FILTER (WHERE s.user_id IN (p_offline_id, p_user_id)) = 2
  ), ranked AS (
    SELECT x.*, s.user_id AS uid, s.amount AS own,
           (row_number() OVER (PARTITION BY x.id
              ORDER BY s.user_id = p_offline_id, s.amount DESC, tm.joined_at, s.user_id))::int AS pos
    FROM shared x
    JOIN expense_splits s ON s.expense_id = x.id
    LEFT JOIN trip_members tm ON tm.trip_id = p_trip_id AND tm.user_id = s.user_id
  )
  SELECT r.id, r.uid,
         r.amounts = (SELECT array_agg(v ORDER BY v) FROM unnest(equal_split(r.total, r.n, r.currency)) v),
         r.own,
         CASE WHEN r.uid = p_offline_id THEN 0 ELSE (equal_split(r.total, r.n - 1, r.currency))[r.pos] END,
         CASE r.uid WHEN p_offline_id THEN 0 WHEN p_user_id THEN r.both_amount ELSE r.own END
  FROM ranked r;
$$;
REVOKE EXECUTE ON FUNCTION merge_shares(uuid, uuid, uuid) FROM public, anon, authenticated, service_role;

-- Fingerprint of every expense and split in the trip, the two people and the
-- choices. Timestamps are printed in UTC, whatever the session uses.
CREATE OR REPLACE FUNCTION merge_version(p_trip_id uuid, p_offline_id uuid, p_user_id uuid, p_choices jsonb)
RETURNS text LANGUAGE sql STABLE
SET search_path = public
SET timezone = 'UTC'
AS $$
  SELECT md5(jsonb_build_array(p_trip_id, p_offline_id, p_user_id, p_choices,
    (SELECT jsonb_agg(jsonb_build_array(to_jsonb(e),
              (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.user_id) FROM expense_splits s WHERE s.expense_id = e.id)) ORDER BY e.id)
     FROM expenses e WHERE e.trip_id = p_trip_id))::text);
$$;
REVOKE EXECUTE ON FUNCTION merge_version(uuid, uuid, uuid, jsonb) FROM public, anon, authenticated, service_role;

-- Who may merge whom; the same answers for the preview and the merge.
CREATE OR REPLACE FUNCTION check_member_merge(p_trip_id uuid, p_offline_id uuid, p_user_id uuid)
RETURNS void LANGUAGE plpgsql STABLE
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM trips t WHERE t.id = p_trip_id AND t.created_by = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_OWNER';
  END IF;
  -- One answer for merged, bound, deleted, unknown and another trip's member.
  IF NOT EXISTS (SELECT 1 FROM trip_members tm JOIN profiles p ON p.id = tm.user_id
                 WHERE tm.trip_id = p_trip_id AND tm.user_id = p_offline_id AND p.offline_trip_id = p_trip_id) THEN
    RAISE EXCEPTION 'MEMBER_UNAVAILABLE';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM trip_members tm JOIN profiles p ON p.id = tm.user_id
                 WHERE tm.trip_id = p_trip_id AND tm.user_id = p_user_id
                   AND p.offline_trip_id IS NULL AND p.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'TARGET_UNAVAILABLE';
  END IF;
  -- one account binds at most one member per trip
  IF EXISTS (SELECT 1 FROM member_bindings b WHERE b.trip_id = p_trip_id AND b.user_id = p_user_id) THEN
    RAISE EXCEPTION 'ALREADY_BOUND_ANOTHER';
  END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION check_member_merge(uuid, uuid, uuid) FROM public, anon, authenticated, service_role;

-- ============================================================
-- preview_member_merge (0030) — trip creator only, changes nothing.
-- p_choices: {expense_id: 'resplit' | 'add'}, may be partial or NULL; the rest
-- gets the default (equal split → resplit, custom amounts → add). Returns
--   version      pass to merge_offline_member together with `choices`
--   choices      complete: one entry per item of `expenses`
--   expenses     both have a share: [{expense_id, title, amount, currency, paid_by, paid_at,
--                counted, is_equal, shares: [{user_id, before, resplit, add}]}]
--   settlements  with the placeholder: [{expense_id, amount, currency, from_user, to_user, status,
--                becomes_self, becomes_locked}] (locked = can't be deleted after the merge)
--   nets         [{user_id, currency, before, after}] for every member, per original
--                currency (no FX), under `choices`; same rule as countsTowardBalance
--   expense_count  how many records name the placeholder
-- ============================================================

CREATE OR REPLACE FUNCTION preview_member_merge(
  p_trip_id    uuid,
  p_offline_id uuid,
  p_user_id    uuid,
  p_choices    jsonb DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_choices jsonb;
BEGIN
  PERFORM check_member_merge(p_trip_id, p_offline_id, p_user_id);

  SELECT coalesce(jsonb_object_agg(m.expense_id, CASE WHEN m.is_equal THEN 'resplit' ELSE 'add' END), '{}'::jsonb)
  INTO v_choices FROM merge_shares(p_trip_id, p_offline_id, p_user_id) m WHERE m.user_id = p_user_id;

  -- Anything but a known choice for a listed expense is refused, never guessed.
  IF p_choices IS NOT NULL THEN
    IF jsonb_typeof(p_choices) <> 'object' THEN RAISE EXCEPTION 'INVALID_CHOICES'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_each(p_choices) c
               WHERE NOT v_choices ? c.key OR c.value NOT IN ('"resplit"'::jsonb, '"add"'::jsonb)) THEN
      RAISE EXCEPTION 'INVALID_CHOICES';
    END IF;
    v_choices := v_choices || p_choices;
  END IF;

  RETURN (
    WITH shares AS MATERIALIZED (
      SELECT m.*, CASE v_choices->>m.expense_id::text WHEN 'resplit' THEN m.resplit ELSE m.added END AS chosen
      FROM merge_shares(p_trip_id, p_offline_id, p_user_id) m
    ), counted AS (
      SELECT e.id, e.amount, e.currency, e.paid_by FROM expenses e
      WHERE e.trip_id = p_trip_id
        AND EXISTS (SELECT 1 FROM expense_splits s WHERE s.expense_id = e.id)
        AND NOT EXISTS (SELECT 1 FROM expense_splits s WHERE s.expense_id = e.id
                          AND (s.approval_status = 'rejected' OR (e.kind <> 'expense' AND s.approval_status <> 'approved')))
    ), moves (user_id, currency, before, after) AS (
      SELECT c.paid_by, c.currency, c.amount, 0 FROM counted c
      UNION ALL
      SELECT CASE c.paid_by WHEN p_offline_id THEN p_user_id ELSE c.paid_by END, c.currency, 0, c.amount FROM counted c
      UNION ALL
      SELECT s.user_id, c.currency, -s.amount, 0 FROM counted c JOIN expense_splits s ON s.expense_id = c.id
      UNION ALL
      SELECT CASE s.user_id WHEN p_offline_id THEN p_user_id ELSE s.user_id END, c.currency, 0, -coalesce(m.chosen, s.amount)
      FROM counted c JOIN expense_splits s ON s.expense_id = c.id
      LEFT JOIN shares m ON m.expense_id = s.expense_id AND m.user_id = s.user_id
      UNION ALL
      SELECT tm.user_id, c.currency, 0, 0 FROM trip_members tm CROSS JOIN (SELECT DISTINCT currency FROM counted) c
      WHERE tm.trip_id = p_trip_id
    ), nets AS (
      SELECT v.user_id, v.currency, sum(v.before) AS before, sum(v.after) AS after FROM moves v GROUP BY v.user_id, v.currency
    ), touched AS (
      SELECT e.*, s.user_id AS to_user, s.approval_status FROM expenses e
      LEFT JOIN LATERAL (SELECT * FROM expense_splits x WHERE x.expense_id = e.id AND e.kind = 'settlement' LIMIT 1) s ON true
      WHERE e.trip_id = p_trip_id
        AND (e.paid_by = p_offline_id
             OR EXISTS (SELECT 1 FROM expense_splits x WHERE x.expense_id = e.id AND x.user_id = p_offline_id))
    )
    SELECT jsonb_build_object(
      'version', merge_version(p_trip_id, p_offline_id, p_user_id, v_choices),
      'choices', v_choices,
      'expenses', (
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'expense_id', e.id, 'title', e.title, 'amount', e.amount, 'currency', e.currency,
                 'paid_by', e.paid_by, 'paid_at', e.paid_at, 'counted', EXISTS (SELECT 1 FROM counted c WHERE c.id = e.id),
                 'is_equal', x.is_equal, 'shares', x.list) ORDER BY e.paid_at, e.id), '[]'::jsonb)
        FROM (SELECT m.expense_id, bool_and(m.is_equal) AS is_equal,
                     jsonb_agg(jsonb_build_object('user_id', m.user_id, 'before', m.amount,
                                                  'resplit', m.resplit, 'add', m.added) ORDER BY m.user_id) AS list
              FROM shares m GROUP BY m.expense_id) x
        JOIN expenses e ON e.id = x.expense_id),
      'settlements', (
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'expense_id', t.id, 'amount', t.amount, 'currency', t.currency,
                 'from_user', t.paid_by, 'to_user', t.to_user, 'status', t.approval_status,
                 'becomes_self', p_user_id IN (t.paid_by, t.to_user),
                 'becomes_locked', t.approval_status = 'approved'
                   AND NOT is_offline_member(CASE t.paid_by WHEN p_offline_id THEN t.to_user ELSE t.paid_by END)
               ) ORDER BY t.paid_at, t.id), '[]'::jsonb)
        FROM touched t WHERE t.kind = 'settlement'),
      'nets', (
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'user_id', n.user_id, 'currency', n.currency, 'before', n.before, 'after', n.after)
                 ORDER BY tm.joined_at, n.user_id, n.currency), '[]'::jsonb)
        FROM nets n LEFT JOIN trip_members tm ON tm.trip_id = p_trip_id AND tm.user_id = n.user_id),
      'expense_count', (SELECT count(*) FROM touched)));
END;
$$;
REVOKE EXECUTE ON FUNCTION preview_member_merge(uuid, uuid, uuid, jsonb) FROM public, anon;
GRANT  EXECUTE ON FUNCTION preview_member_merge(uuid, uuid, uuid, jsonb) TO authenticated;

-- ============================================================
-- merge_offline_member (0030) — trip creator only. Does exactly what the
-- preview with this version and these choices showed, or nothing:
-- PREVIEW_OUTDATED when any expense or split changed since, or the choices are
-- not the previewed ones. Saves before / after of every row it rewrites, so
-- unbind_member can undo it. Sending the same request again returns
-- already_done = true and changes nothing.
-- Lock order: trip, expenses by id, then bind_offline_member's.
-- ============================================================

CREATE OR REPLACE FUNCTION merge_offline_member(
  p_trip_id    uuid,
  p_offline_id uuid,
  p_user_id    uuid,
  p_version    text,
  p_choices    jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id   bigint;
  v_name text;
BEGIN
  PERFORM 1 FROM trips t WHERE t.id = p_trip_id FOR UPDATE;

  -- Double click / retry after a lost response.
  SELECT b.offline_name INTO v_name
  FROM member_merges m
  JOIN trips t ON t.id = m.trip_id AND t.created_by = auth.uid()
  JOIN member_bindings b ON b.trip_id = m.trip_id AND b.user_id = m.user_id AND b.offline_id = m.offline_id
  WHERE m.trip_id = p_trip_id AND m.offline_id = p_offline_id AND m.user_id = p_user_id
    AND m.undone_at IS NULL AND m.version = p_version;
  IF v_name IS NOT NULL THEN
    RETURN jsonb_build_object('offline_name', v_name, 'already_done', true);
  END IF;

  PERFORM check_member_merge(p_trip_id, p_offline_id, p_user_id);
  PERFORM lock_trip_expenses(p_trip_id);

  IF p_version IS DISTINCT FROM merge_version(p_trip_id, p_offline_id, p_user_id, p_choices) THEN
    RAISE EXCEPTION 'PREVIEW_OUTDATED';
  END IF;
  -- The version is no secret, so a caller could make one up for bad choices.
  IF p_choices IS DISTINCT FROM preview_member_merge(p_trip_id, p_offline_id, p_user_id, p_choices)->'choices' THEN
    RAISE EXCEPTION 'INVALID_CHOICES';
  END IF;

  INSERT INTO member_merges (trip_id, offline_id, user_id, version, offline_joined_at)
  SELECT p_trip_id, p_offline_id, p_user_id, p_version, tm.joined_at
  FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = p_offline_id
  RETURNING id INTO v_id;
  INSERT INTO member_merge_rows (merge_id, kind, row_id, before)
  SELECT v_id, 'expense', e.id, merge_expense_state(e.id) FROM expenses e
  WHERE e.trip_id = p_trip_id
    AND (e.paid_by = p_offline_id
         OR EXISTS (SELECT 1 FROM expense_splits s WHERE s.expense_id = e.id AND s.user_id = p_offline_id))
  UNION ALL
  -- the same logs bind_offline_member rewrites
  SELECT v_id, 'log', a.id, a.details FROM activity_logs a
  WHERE a.trip_id = p_trip_id AND a.details::text LIKE '%' || p_offline_id || '%'
    AND a.action NOT IN ('member.bound', 'member.unbound');

  -- Re-split first, leaving the placeholder 0; bind_offline_member then adds
  -- the placeholder's share to the account's, which is the 'add' choice.
  UPDATE expense_splits s SET amount = m.resplit
  FROM merge_shares(p_trip_id, p_offline_id, p_user_id) m
  WHERE s.expense_id = m.expense_id AND s.user_id = m.user_id
    AND p_choices->>m.expense_id::text = 'resplit';
  -- bind keeps the account's state; a refusal of either share must survive,
  -- or an old rejected expense would start to count.
  UPDATE expense_splits u SET approval_status = 'rejected'
  FROM expense_splits o JOIN expenses e ON e.id = o.expense_id
  WHERE e.trip_id = p_trip_id AND o.user_id = p_offline_id AND o.approval_status = 'rejected'
    AND u.expense_id = o.expense_id AND u.user_id = p_user_id;

  SELECT b.o_name INTO v_name FROM bind_offline_member(p_trip_id, p_offline_id, p_user_id) b;

  UPDATE member_merge_rows r
  SET after = CASE r.kind WHEN 'expense' THEN merge_expense_state(r.row_id)
                          ELSE (SELECT a.details FROM activity_logs a WHERE a.id = r.row_id) END
  WHERE r.merge_id = v_id;

  RETURN jsonb_build_object('offline_name', v_name, 'already_done', false);
END;
$$;
REVOKE EXECUTE ON FUNCTION merge_offline_member(uuid, uuid, uuid, text, jsonb) FROM public, anon;
GRANT  EXECUTE ON FUNCTION merge_offline_member(uuid, uuid, uuid, text, jsonb) TO authenticated;

-- ============================================================
-- Changed functions. Apart from what is marked 0030 the bodies are 0029's
-- (trip_member_bindings: 0026's).
-- ============================================================

CREATE OR REPLACE FUNCTION bind_offline_member(
  p_trip_id    uuid,
  p_offline_id uuid,
  p_user_id    uuid,
  OUT o_name   text,
  OUT o_merged boolean
) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- 1. trip first; every ledger write takes it FOR SHARE, so none is in flight
  PERFORM 1 FROM trips t WHERE t.id = p_trip_id FOR UPDATE;

  -- 2. placeholder still offline and still in this trip
  SELECT p.display_name INTO o_name
  FROM profiles p WHERE p.id = p_offline_id AND p.offline_trip_id = p_trip_id FOR UPDATE;
  IF o_name IS NULL
     OR NOT EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = p_offline_id) THEN
    RAISE EXCEPTION 'ALREADY_BOUND';
  END IF;

  -- 3. a live account (placeholders can't sign in, but don't rely on it)
  IF NOT EXISTS (SELECT 1 FROM profiles p
                 WHERE p.id = p_user_id AND p.deleted_at IS NULL AND p.offline_trip_id IS NULL) THEN
    RAISE EXCEPTION 'INVALID_ACCOUNT';
  END IF;

  -- 4. one account binds at most one member per trip
  IF EXISTS (SELECT 1 FROM member_bindings b WHERE b.trip_id = p_trip_id AND b.user_id = p_user_id) THEN
    RAISE EXCEPTION 'ALREADY_BOUND_ANOTHER';
  END IF;

  -- 5.
  o_merged := EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = p_user_id);

  -- 6. rewrite references, this trip only. Expenses are locked up front: a
  --    direct DELETE (expenses_delete policy) locks the expense, then its splits.
  PERFORM 1 FROM expenses e WHERE e.trip_id = p_trip_id ORDER BY e.id FOR UPDATE;
  UPDATE expenses e SET paid_by = p_user_id WHERE e.trip_id = p_trip_id AND e.paid_by = p_offline_id;

  -- merge: fold the placeholder's share into the account's row on the same
  -- expense (the account's approval state wins), then drop the placeholder row
  UPDATE expense_splits u SET amount = u.amount + o.amount
  FROM expense_splits o JOIN expenses e ON e.id = o.expense_id
  WHERE e.trip_id = p_trip_id AND o.user_id = p_offline_id
    AND u.expense_id = o.expense_id AND u.user_id = p_user_id;
  DELETE FROM expense_splits o USING expenses e
  WHERE e.id = o.expense_id AND e.trip_id = p_trip_id AND o.user_id = p_offline_id
    AND EXISTS (SELECT 1 FROM expense_splits u WHERE u.expense_id = o.expense_id AND u.user_id = p_user_id);
  UPDATE expense_splits o SET user_id = p_user_id FROM expenses e
  WHERE e.id = o.expense_id AND e.trip_id = p_trip_id AND o.user_id = p_offline_id;

  -- ponytail: uuids can't collide with other text, so a plain text replace
  -- covers every details key (to_user, from_user, paid_by, splits[].user_id…)
  UPDATE activity_logs a SET details = replace(a.details::text, p_offline_id::text, p_user_id::text)::jsonb
  WHERE a.trip_id = p_trip_id AND a.details::text LIKE '%' || p_offline_id::text || '%'
    AND a.action NOT IN ('member.bound', 'member.unbound');

  IF NOT o_merged THEN
    INSERT INTO trip_members (trip_id, user_id) VALUES (p_trip_id, p_user_id);

    -- Undo snapshots of merges in this trip follow the new id (0030): for them
    -- this is a plain rename, not an edit.
    UPDATE member_merge_rows r
    SET before = replace(r.before::text, p_offline_id::text, p_user_id::text)::jsonb,
        after  = replace(r.after::text,  p_offline_id::text, p_user_id::text)::jsonb
    FROM member_merges m
    WHERE m.id = r.merge_id AND m.trip_id = p_trip_id AND m.undone_at IS NULL
      AND (r.before::text LIKE '%' || p_offline_id || '%' OR r.after::text LIKE '%' || p_offline_id || '%');
  END IF;
  DELETE FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = p_offline_id;

  -- 7.
  INSERT INTO member_bindings (trip_id, offline_id, user_id, offline_name, merged_existing)
  VALUES (p_trip_id, p_offline_id, p_user_id, o_name, o_merged);
  DELETE FROM member_claims c WHERE c.offline_id = p_offline_id;

  -- 8. keep the row (unbind restores the same id); clearing the flag also
  --    ends offline auto-approval for it
  UPDATE profiles p SET offline_trip_id = NULL WHERE p.id = p_offline_id;

  -- 9.
  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (p_trip_id, auth.uid(), 'member.bound',
          jsonb_build_object('offline_name', o_name, 'user_id', p_user_id, 'merged', o_merged));
END;
$$;
REVOKE EXECUTE ON FUNCTION bind_offline_member(uuid, uuid, uuid) FROM public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION claim_offline_member(p_token uuid)
RETURNS TABLE (trip_id uuid, offline_name text, merged boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user    uuid := auth.uid();
  v_offline uuid;
  v_trip_id uuid;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'NOT_AUTHENTICATED'; END IF;

  -- Trip row first (0029), then the token.
  SELECT p.offline_trip_id INTO v_trip_id
  FROM member_claims c JOIN profiles p ON p.id = c.offline_id
  WHERE c.token = p_token AND c.expires_at > now();
  PERFORM 1 FROM trips t WHERE t.id = v_trip_id FOR UPDATE;

  -- token: one-time, unexpired. A second concurrent claimer waited for the
  -- trip above and finds the row gone → INVALID_CLAIM.
  SELECT c.offline_id INTO v_offline FROM member_claims c
  WHERE c.token = p_token AND c.expires_at > now() FOR UPDATE;
  IF v_offline IS NULL THEN RAISE EXCEPTION 'INVALID_CLAIM'; END IF;

  -- Already a member: merging changes other people's shares, so only the trip
  -- creator does it, after a preview (0030, merge_offline_member). The link
  -- stays valid. Someone bound to another member gets ALREADY_BOUND_ANOTHER below.
  IF EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = v_trip_id AND tm.user_id = v_user)
     AND NOT EXISTS (SELECT 1 FROM member_bindings b WHERE b.trip_id = v_trip_id AND b.user_id = v_user) THEN
    RAISE EXCEPTION 'MERGE_NOT_OWNER';
  END IF;

  RETURN QUERY SELECT v_trip_id, b.o_name, b.o_merged
  FROM bind_offline_member(v_trip_id, v_offline, v_user) b;
END;
$$;
REVOKE EXECUTE ON FUNCTION claim_offline_member(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION claim_offline_member(uuid) TO authenticated;

-- A new result type needs a DROP. The web app before this migration reads only
-- the columns it knows and ignores what unbind_member returns.
DROP FUNCTION IF EXISTS trip_member_bindings(uuid);
CREATE OR REPLACE FUNCTION trip_member_bindings(p_trip_id uuid)
RETURNS TABLE (user_id uuid, offline_name text, merged boolean, can_undo boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM trips t WHERE t.id = p_trip_id AND t.created_by = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_OWNER';
  END IF;
  RETURN QUERY SELECT b.user_id, b.offline_name, b.merged_existing,
    -- merges from before 0030 saved nothing to undo them with
    NOT b.merged_existing OR EXISTS (SELECT 1 FROM member_merges m
      WHERE m.trip_id = b.trip_id AND m.user_id = b.user_id AND m.offline_id = b.offline_id AND m.undone_at IS NULL)
  FROM member_bindings b WHERE b.trip_id = p_trip_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION trip_member_bindings(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION trip_member_bindings(uuid) TO authenticated;

DROP FUNCTION IF EXISTS unbind_member(uuid, uuid);
CREATE OR REPLACE FUNCTION unbind_member(p_trip_id uuid, p_user_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid;
  v_b     member_bindings%ROWTYPE;
  v_m     member_merges%ROWTYPE;
  v_later text;
  v_ids   uuid[];
  v_undo  jsonb;
BEGIN
  SELECT t.created_by INTO v_owner FROM trips t WHERE t.id = p_trip_id FOR UPDATE;
  IF v_owner IS NULL
     OR NOT EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;
  IF v_owner <> auth.uid() THEN RAISE EXCEPTION 'NOT_OWNER'; END IF;

  SELECT * INTO v_b FROM member_bindings b
  WHERE b.trip_id = p_trip_id AND b.user_id = p_user_id FOR UPDATE;
  IF v_b.user_id IS NULL THEN RAISE EXCEPTION 'NOT_BOUND'; END IF;
  -- The creator is always a member before any bind, so their own binding is
  -- always a merge, and undoing a merge never removes the account.
  -- A merge goes back row by row from what merge_offline_member saved (0030).
  IF v_b.merged_existing THEN
    SELECT * INTO v_m FROM member_merges m
    WHERE m.trip_id = p_trip_id AND m.user_id = p_user_id AND m.offline_id = v_b.offline_id AND m.undone_at IS NULL;
    -- merged before 0030: nothing was saved
    IF v_m.id IS NULL THEN RAISE EXCEPTION 'MERGED_BINDING'; END IF;

    -- A later merge rewrote some of the same rows: newest first, or this one
    -- would take them for edited and leave them behind.
    SELECT b.offline_name INTO v_later
    FROM member_merges m JOIN member_bindings b ON b.trip_id = m.trip_id AND b.offline_id = m.offline_id
    WHERE m.trip_id = p_trip_id AND m.id > v_m.id AND m.undone_at IS NULL
      AND EXISTS (SELECT 1 FROM member_merge_rows a JOIN member_merge_rows z ON z.kind = a.kind AND z.row_id = a.row_id
                  WHERE a.merge_id = v_m.id AND z.merge_id = m.id)
    ORDER BY m.id DESC LIMIT 1;
    IF v_later IS NOT NULL THEN RAISE EXCEPTION 'UNDO_LATER_MERGE_FIRST:%', v_later; END IF;

    PERFORM lock_trip_expenses(p_trip_id);

    UPDATE profiles p SET offline_trip_id = p_trip_id, display_name = v_b.offline_name
    WHERE p.id = v_b.offline_id;
    INSERT INTO trip_members (trip_id, user_id, joined_at) VALUES (p_trip_id, v_b.offline_id, v_m.offline_joined_at);

    -- Untouched since the merge → back to before. Edited → left alone and
    -- reported. Deleted → skipped. Recorded later → stays with the account.
    SELECT coalesce(array_agg(r.row_id), '{}') INTO v_ids FROM member_merge_rows r
    WHERE r.merge_id = v_m.id AND r.kind = 'expense' AND r.after = merge_expense_state(r.row_id);
    SELECT jsonb_build_object(
      'restored', cardinality(v_ids),
      'changed', coalesce(jsonb_agg(jsonb_build_object('expense_id', e.id, 'title', e.title) ORDER BY e.paid_at, e.id)
                          FILTER (WHERE e.id <> ALL (v_ids)), '[]'::jsonb),
      'deleted', count(*) FILTER (WHERE e.id IS NULL))
    INTO v_undo
    FROM member_merge_rows r LEFT JOIN expenses e ON e.id = r.row_id
    WHERE r.merge_id = v_m.id AND r.kind = 'expense';

    UPDATE expenses e SET paid_by = (r.before->>'paid_by')::uuid
    FROM member_merge_rows r
    WHERE r.merge_id = v_m.id AND r.kind = 'expense' AND r.row_id = e.id AND e.id = ANY (v_ids);
    DELETE FROM expense_splits s WHERE s.expense_id = ANY (v_ids);
    INSERT INTO expense_splits (expense_id, user_id, amount, approval_status)
    SELECT r.row_id, x.key::uuid, (x.value->>'amount')::numeric, x.value->>'status'
    FROM member_merge_rows r CROSS JOIN LATERAL jsonb_each(r.before->'splits') x
    WHERE r.merge_id = v_m.id AND r.kind = 'expense' AND r.row_id = ANY (v_ids);
    UPDATE activity_logs a SET details = r.before
    FROM member_merge_rows r
    WHERE r.merge_id = v_m.id AND r.kind = 'log' AND r.row_id = a.id AND a.details = r.after;

    DELETE FROM member_bindings b WHERE b.trip_id = p_trip_id AND b.user_id = p_user_id;
    UPDATE member_merges m SET undone_at = now() WHERE m.id = v_m.id;

    INSERT INTO activity_logs (trip_id, actor_id, action, details)
    VALUES (p_trip_id, auth.uid(), 'member.unbound',
            jsonb_build_object('offline_name', v_b.offline_name, 'user_id', p_user_id,
                               'offline_id', v_b.offline_id, 'merged', true) || v_undo);
    RETURN jsonb_build_object('merged', true) || v_undo;
  END IF;

  UPDATE expenses e SET paid_by = v_b.offline_id
  WHERE e.trip_id = p_trip_id AND e.paid_by = p_user_id;
  UPDATE expenses e SET created_by = v_owner
  WHERE e.trip_id = p_trip_id AND e.created_by = p_user_id;
  UPDATE expense_splits s SET user_id = v_b.offline_id,
    approval_status = CASE WHEN s.approval_status = 'rejected' THEN 'rejected' ELSE 'approved' END
  FROM expenses e
  WHERE e.id = s.expense_id AND e.trip_id = p_trip_id AND s.user_id = p_user_id;

  UPDATE activity_logs a SET details = replace(a.details::text, p_user_id::text, v_b.offline_id::text)::jsonb
  WHERE a.trip_id = p_trip_id AND a.details::text LIKE '%' || p_user_id::text || '%'
    AND a.action NOT IN ('member.bound', 'member.unbound');

  -- Undo snapshots of merges in this trip follow the new id (0030): for them
  -- this is a plain rename, not an edit.
  UPDATE member_merge_rows r
  SET before = replace(r.before::text, p_user_id::text, v_b.offline_id::text)::jsonb,
      after  = replace(r.after::text,  p_user_id::text, v_b.offline_id::text)::jsonb
  FROM member_merges m
  WHERE m.id = r.merge_id AND m.trip_id = p_trip_id AND m.undone_at IS NULL
    AND (r.before::text LIKE '%' || p_user_id || '%' OR r.after::text LIKE '%' || p_user_id || '%');

  -- display_name can't drift while bound (rename needs the offline flag,
  -- profiles_update needs auth.uid() = id); restoring it is belt and braces.
  UPDATE profiles p SET offline_trip_id = p_trip_id, display_name = v_b.offline_name
  WHERE p.id = v_b.offline_id;
  INSERT INTO trip_members (trip_id, user_id) VALUES (p_trip_id, v_b.offline_id);
  DELETE FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = p_user_id;
  DELETE FROM member_bindings b WHERE b.trip_id = p_trip_id AND b.user_id = p_user_id;

  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (p_trip_id, auth.uid(), 'member.unbound',
          jsonb_build_object('offline_name', v_b.offline_name, 'user_id', p_user_id,
                             'offline_id', v_b.offline_id));
  RETURN jsonb_build_object('merged', false);
END;
$$;
REVOKE EXECUTE ON FUNCTION unbind_member(uuid, uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION unbind_member(uuid, uuid) TO authenticated;
