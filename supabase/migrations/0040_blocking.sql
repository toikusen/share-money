-- 0040: blocking, who may join, and what is hidden from whom.
--
-- Goes live before the website and the app: those refuse to show a ledger when they cannot
-- ask what is hidden. The website of before works as it did.
-- Needs 0039. Safe to re-run. Design: docs/design/SHARE-IOS-3C-user-content.md
--   psql -v ON_ERROR_STOP=1 -1 -f supabase/migrations/0040_blocking.sql
-- Rollback: supabase/rollback/0040_blocking.sql, after the website is back. 0039 and older only after that.
--
-- No amount, share, payer or state is touched by anything in here.

SET lock_timeout = '5s';

-- ============================================================
-- 1. Who blocked whom
-- ============================================================

CREATE TABLE IF NOT EXISTS member_blocks (
  blocker_id uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  blocked_id uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id),
  CHECK (blocker_id <> blocked_id)
);
-- Functions only, and not in the realtime publication: nobody may find out that they were blocked.
ALTER TABLE member_blocks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON member_blocks FROM public, anon, authenticated, service_role;

-- What somebody reported is hidden from them, by the same rules. Lifted for a person who is unblocked.
-- Not what was reported before this was there: nobody was told that it would be. Run again, the first
-- line does nothing, so that is decided once.
ALTER TABLE reports ADD COLUMN IF NOT EXISTS hides boolean NOT NULL DEFAULT false;
ALTER TABLE reports ALTER COLUMN hides SET DEFAULT true;

-- Every report that counts leaves a request, also one that says nothing new.
CREATE OR REPLACE FUNCTION hide_what_was_reported()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE reports SET hides = true WHERE id = NEW.report_id AND NOT hides;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION hide_what_was_reported() FROM public, anon, authenticated, service_role;
CREATE OR REPLACE TRIGGER report_requests_hide AFTER INSERT ON report_requests
  FOR EACH ROW EXECUTE FUNCTION hide_what_was_reported();

-- The profile of a deleted account stays, so a foreign key would leave its blocks: whom the
-- creator of a ledger had blocked could then never come back. Suspending passes here as well.
CREATE OR REPLACE FUNCTION drop_blocks_of_deleted()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM member_blocks WHERE blocker_id = NEW.id;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION drop_blocks_of_deleted() FROM public, anon, authenticated, service_role;
CREATE OR REPLACE TRIGGER profiles_drop_blocks AFTER UPDATE OF deleted_at ON profiles
  FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL)
  EXECUTE FUNCTION drop_blocks_of_deleted();

-- ============================================================
-- 2. Who may join
-- ============================================================

-- The creator blocked this person, and they are not in the ledger yet.
CREATE OR REPLACE FUNCTION joining_refused(p_trip_id uuid, p_user_id uuid)
RETURNS boolean LANGUAGE sql STABLE
SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM trips t JOIN member_blocks b ON b.blocker_id = t.created_by WHERE t.id = p_trip_id AND b.blocked_id = p_user_id)
     AND NOT EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = p_user_id)
$$;
REVOKE EXECUTE ON FUNCTION joining_refused(uuid, uuid) FROM public, anon, authenticated, service_role;

-- All ways in end here: join_trip, join_trip_as, claim_offline_member. Merging adds no member.
-- The ledger first, then the creator's profile, and the block in a statement of its own after
-- that: block_member holds that profile until it commits, and only a new statement sees what it wrote.
CREATE OR REPLACE FUNCTION refuse_blocked_member()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid;
  v_path  text;
BEGIN
  SELECT created_by INTO v_owner FROM trips WHERE id = NEW.trip_id FOR SHARE;
  PERFORM 1 FROM profiles WHERE id = v_owner FOR SHARE;
  IF joining_refused(NEW.trip_id, NEW.user_id) THEN
    -- What an old or a made-up link says, or the answer would tell that they were blocked
    GET DIAGNOSTICS v_path = PG_CONTEXT;
    IF v_path LIKE '%claim_offline_member%' THEN RAISE EXCEPTION 'INVALID_CLAIM'; END IF;
    RAISE EXCEPTION 'INVALID_TOKEN';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION refuse_blocked_member() FROM public, anon, authenticated, service_role;
CREATE OR REPLACE TRIGGER trip_members_refuse_blocked BEFORE INSERT ON trip_members
  FOR EACH ROW EXECUTE FUNCTION refuse_blocked_member();

-- As in 0029 and 0025, but for whom the link does not count
CREATE OR REPLACE FUNCTION peek_trip_invite(p_invite_token uuid)
RETURNS TABLE (offline_id uuid, member_name text, expense_count int)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_trip_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'NOT_AUTHENTICATED'; END IF;
  SELECT t.id INTO v_trip_id FROM trips t WHERE t.invite_token = p_invite_token;
  IF v_trip_id IS NULL OR joining_refused(v_trip_id, auth.uid()) THEN RAISE EXCEPTION 'INVALID_TOKEN'; END IF;

  RETURN QUERY
  SELECT p.id, p.display_name,
         (SELECT count(*)::int FROM expenses e
          WHERE e.trip_id = v_trip_id
            AND (e.paid_by = p.id
                 OR EXISTS (SELECT 1 FROM expense_splits s WHERE s.expense_id = e.id AND s.user_id = p.id)))
  FROM trip_members tm JOIN profiles p ON p.id = tm.user_id
  WHERE tm.trip_id = v_trip_id AND p.offline_trip_id = v_trip_id
    AND NOT EXISTS (SELECT 1 FROM trip_members me WHERE me.trip_id = v_trip_id AND me.user_id = auth.uid())
  ORDER BY tm.joined_at, p.display_name;
END;
$$;

CREATE OR REPLACE FUNCTION peek_member_claim(p_token uuid)
RETURNS TABLE (trip_name text, member_name text, expense_count int, current_name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_offline uuid;
  v_trip_id uuid;
BEGIN
  SELECT c.offline_id, p.offline_trip_id INTO v_offline, v_trip_id
  FROM member_claims c JOIN profiles p ON p.id = c.offline_id
  WHERE c.token = p_token AND c.expires_at > now();
  IF v_trip_id IS NULL OR joining_refused(v_trip_id, auth.uid()) THEN RAISE EXCEPTION 'INVALID_CLAIM'; END IF;

  RETURN QUERY
  SELECT t.name,
         (SELECT display_name FROM profiles WHERE id = v_offline),
         (SELECT count(*)::int FROM expenses e
          WHERE e.trip_id = v_trip_id
            AND (e.paid_by = v_offline
                 OR EXISTS (SELECT 1 FROM expense_splits s WHERE s.expense_id = e.id AND s.user_id = v_offline))),
         (SELECT p.display_name FROM trip_members tm JOIN profiles p ON p.id = tm.user_id
          WHERE tm.trip_id = v_trip_id AND tm.user_id = auth.uid())
  FROM trips t WHERE t.id = v_trip_id;
END;
$$;

-- Before joining: is somebody in there whom the caller has blocked? Of an invite or a claim link.
CREATE OR REPLACE FUNCTION blocked_in_link(p_token uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM member_blocks b JOIN trip_members tm ON tm.user_id = b.blocked_id
    WHERE b.blocker_id = auth.uid() AND tm.trip_id IN (
      SELECT t.id FROM trips t WHERE t.invite_token = p_token
      UNION ALL
      SELECT p.offline_trip_id FROM member_claims c JOIN profiles p ON p.id = c.offline_id WHERE c.token = p_token AND c.expires_at > now()))
$$;
REVOKE EXECUTE ON FUNCTION blocked_in_link(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION blocked_in_link(uuid) TO authenticated;

-- ============================================================
-- 3. Blocking, and taking it back
-- ============================================================

-- Blocks somebody in a ledger of the caller, and reports them, all or nothing. Returns {status} of
-- send_report. Once it has answered nobody is still on the way in: joining waits for the profile.
CREATE OR REPLACE FUNCTION block_member(p_request_id uuid, p_trip_id uuid, p_user_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM 1 FROM profiles WHERE id = auth.uid() AND deleted_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_AUTHENTICATED'; END IF;
  -- Sent again after the answer was lost; they may have left since
  IF EXISTS (SELECT 1 FROM member_blocks WHERE blocker_id = auth.uid() AND blocked_id = p_user_id) THEN
    RETURN jsonb_build_object('status', 'already');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = p_trip_id AND user_id = auth.uid()) THEN RAISE EXCEPTION 'NOT_MEMBER'; END IF;
  -- Only accounts: anybody can rename an offline member, and it cannot join anything
  IF p_user_id = auth.uid() OR NOT EXISTS (
    SELECT 1 FROM trip_members tm JOIN profiles p ON p.id = tm.user_id
    WHERE tm.trip_id = p_trip_id AND tm.user_id = p_user_id AND p.offline_trip_id IS NULL) THEN
    RAISE EXCEPTION 'TARGET_UNAVAILABLE';
  END IF;
  INSERT INTO member_blocks (blocker_id, blocked_id) VALUES (auth.uid(), p_user_id);
  RETURN send_report(p_request_id, 'member', p_trip_id, p_user_id);
END;
$$;
REVOKE EXECUTE ON FUNCTION block_member(uuid, uuid, uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION block_member(uuid, uuid, uuid) TO authenticated;

-- The reports stay with whoever handles them, but no longer hide this person.
CREATE OR REPLACE FUNCTION unblock_member(p_user_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM 1 FROM profiles WHERE id = auth.uid() FOR NO KEY UPDATE;
  DELETE FROM member_blocks WHERE blocker_id = auth.uid() AND blocked_id = p_user_id;
  UPDATE reports SET hides = false WHERE reporter_id = auth.uid() AND kind = 'member' AND target_id = p_user_id AND hides;
END;
$$;
REVOKE EXECUTE ON FUNCTION unblock_member(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION unblock_member(uuid) TO authenticated;

-- 「不再收起」, of one person who was only reported. Somebody who was blocked since, on another phone,
-- stays blocked and hidden: the button was pressed on a page from before that.
CREATE OR REPLACE FUNCTION show_member(p_user_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM 1 FROM profiles WHERE id = auth.uid() FOR NO KEY UPDATE;
  IF EXISTS (SELECT 1 FROM member_blocks WHERE blocker_id = auth.uid() AND blocked_id = p_user_id) THEN RETURN; END IF;
  UPDATE reports SET hides = false WHERE reporter_id = auth.uid() AND kind = 'member' AND target_id = p_user_id AND hides;
END;
$$;
REVOKE EXECUTE ON FUNCTION show_member(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION show_member(uuid) TO authenticated;

-- 「全部不再收起」: everything the caller reported, also what is deleted or theirs by now. The reports
-- stay with whoever handles them, and whom the caller blocked stays blocked and hidden.
CREATE OR REPLACE FUNCTION show_reported()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM 1 FROM profiles WHERE id = auth.uid() FOR NO KEY UPDATE;
  UPDATE reports SET hides = false WHERE reporter_id = auth.uid() AND hides;
END;
$$;
REVOKE EXECUTE ON FUNCTION show_reported() FROM public, anon;
GRANT  EXECUTE ON FUNCTION show_reported() TO authenticated;

-- ============================================================
-- 4. What is hidden. Everybody learns about their own list only.
-- ============================================================

-- {blocked: [{id, since}], members, expenses, trips, entries: [id], reported}: whom the caller blocked, and what
-- they reported. `reported`: how many things, by the condition of who_hides and not by what the lists show. So
-- it is 0 exactly when blocking nobody would bring the names back to the notices. Blocked people are not in it.
CREATE OR REPLACE FUNCTION my_hidden()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'blocked', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', blocked_id, 'since', created_at) ORDER BY created_at, blocked_id), '[]')
                FROM member_blocks WHERE blocker_id = auth.uid()),
    'members',  coalesce(jsonb_agg(DISTINCT target_id) FILTER (WHERE kind = 'member'), '[]'),
    'expenses', coalesce(jsonb_agg(DISTINCT target_id) FILTER (WHERE kind = 'expense' AND NOT EXISTS (
                  -- Theirs by now, after its author was unbound: they edit it, and must not save what stands in for its title
                  SELECT 1 FROM expenses e WHERE e.id = target_id AND e.created_by = auth.uid())), '[]'),
    'trips',    coalesce(jsonb_agg(DISTINCT target_id) FILTER (WHERE kind = 'trip'), '[]'),
    'entries',  coalesce(jsonb_agg(DISTINCT target_id) FILTER (WHERE kind = 'activity'), '[]'),
    'reported', count(DISTINCT (kind, target_id)) FILTER (WHERE NOT (kind = 'member' AND EXISTS (
                  SELECT 1 FROM member_blocks b WHERE b.blocker_id = auth.uid() AND b.blocked_id = target_id))))
  FROM reports WHERE reporter_id = auth.uid() AND hides
$$;
REVOKE EXECUTE ON FUNCTION my_hidden() FROM public, anon;
GRANT  EXECUTE ON FUNCTION my_hidden() TO authenticated;

-- The entries of the activity do not say who wrote a title. Returns {titles, offline, names}:
--   titles  those of p_titles that are certainly written by somebody who is not blocked (or by the
--           caller): they made an expense with it, or renamed one to it. Not one the caller reported.
--   offline the offline members whose name is hidden: reported ones, and those a hidden person took over.
--           By every id an entry has for them: taking one over puts that of the account in its place (0029).
--   names   what those were called, for what has no id of them: 'member.bound', and trip_member_bindings
CREATE OR REPLACE FUNCTION known_texts(p_trip_id uuid, p_titles text[])
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_reported uuid[];
  v_offline  uuid[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = p_trip_id AND user_id = auth.uid()) THEN RAISE EXCEPTION 'NOT_MEMBER'; END IF;
  -- Removed ones have no profile any more, and those that were taken over look like an account
  SELECT coalesce(array_agg(r.target_id), '{}') INTO v_reported FROM reports r
  WHERE r.reporter_id = auth.uid() AND r.hides AND r.kind = 'member' AND r.trip_id = p_trip_id
    AND NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = r.target_id AND p.offline_trip_id IS NULL
                    AND NOT EXISTS (SELECT 1 FROM member_bindings m WHERE m.offline_id = p.id));
  SELECT v_reported || coalesce(array_agg(x), '{}') INTO v_offline
  FROM member_bindings m, unnest(ARRAY[m.offline_id, m.user_id]) x
  WHERE m.trip_id = p_trip_id
    AND (m.offline_id = ANY (v_reported)
         OR EXISTS (SELECT 1 FROM member_blocks b WHERE b.blocker_id = auth.uid() AND b.blocked_id = m.user_id)
         OR EXISTS (SELECT 1 FROM reports r WHERE r.reporter_id = auth.uid() AND r.hides AND r.kind = 'member' AND r.target_id = m.user_id));
  RETURN jsonb_build_object(
    'titles', (
      WITH written AS (
        SELECT a.actor_id, CASE a.action WHEN 'expense.created' THEN a.details->>'title' ELSE a.details#>>'{new,title}' END AS title
        FROM activity_logs a WHERE a.trip_id = p_trip_id AND a.action IN ('expense.created', 'expense.updated')
      ), reported AS (
        SELECT e.title FROM reports r JOIN expenses e ON e.id = r.target_id
        WHERE r.reporter_id = auth.uid() AND r.hides AND r.kind = 'expense' AND r.trip_id = p_trip_id
        UNION ALL
        SELECT x FROM reports r JOIN report_snapshots s ON s.report_id = r.id,
          unnest(ARRAY[s.content->>'title', s.content->>'title_before', s.content->>'title_after']) x
        WHERE r.reporter_id = auth.uid() AND r.hides AND r.kind IN ('expense', 'activity') AND r.trip_id = p_trip_id
      )
      SELECT coalesce(jsonb_agg(DISTINCT w.title), '[]') FROM written w
      WHERE w.title = ANY (p_titles)
        AND (w.actor_id = auth.uid()
             OR (NOT EXISTS (SELECT 1 FROM member_blocks b WHERE b.blocker_id = auth.uid() AND b.blocked_id = w.actor_id)
                 AND NOT EXISTS (SELECT 1 FROM reported r WHERE r.title = w.title)))),
    'offline', (SELECT coalesce(jsonb_agg(DISTINCT x), '[]') FROM unnest(v_offline) x),
    'names', (
      SELECT coalesce(jsonb_agg(DISTINCT x), '[]') FROM (
        SELECT m.offline_name AS x FROM member_bindings m WHERE m.trip_id = p_trip_id AND m.offline_id = ANY (v_offline)
        UNION ALL
        -- Undone since: the binding is gone, and its 'member.bound' is still there
        SELECT a.details->>'offline_name' FROM activity_logs a
        WHERE a.trip_id = p_trip_id AND a.action = 'member.unbound' AND a.details->>'offline_id' = ANY (v_reported::text[])
        UNION ALL
        SELECT s.content->>'name' FROM reports r JOIN report_snapshots s ON s.report_id = r.id
        WHERE r.reporter_id = auth.uid() AND r.hides AND r.kind = 'member' AND r.target_id = ANY (v_reported)
        UNION ALL
        -- Stays when the snapshots are deleted
        SELECT r.about_name FROM reports r
        WHERE r.reporter_id = auth.uid() AND r.hides AND r.kind = 'member' AND r.target_id = ANY (v_reported)
      ) called WHERE x IS NOT NULL));
END;
$$;
REVOKE EXECUTE ON FUNCTION known_texts(uuid, text[]) FROM public, anon;
GRANT  EXECUTE ON FUNCTION known_texts(uuid, text[]) TO authenticated;

-- 「看原文」, one at a time: text only, as in a report. NULL: not theirs to read.
-- Whom the caller blocked can be read without a ledger in common, for the list in the settings.
CREATE OR REPLACE FUNCTION original_text(p_kind text, p_trip_id uuid, p_target_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_kind = 'member' AND EXISTS (SELECT 1 FROM member_blocks WHERE blocker_id = auth.uid() AND blocked_id = p_target_id) THEN
    RETURN (SELECT jsonb_build_object('name', display_name) FROM profiles WHERE id = p_target_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = p_trip_id AND user_id = auth.uid()) THEN RETURN NULL; END IF;
  RETURN (SELECT c.content - ARRAY['photo', 'photo_version'] FROM report_content(p_kind, p_trip_id, p_target_id) c);
END;
$$;
REVOKE EXECUTE ON FUNCTION original_text(text, uuid, uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION original_text(text, uuid, uuid) TO authenticated;

-- Which of these people hide anything: their notices get the fixed text. For the server only.
-- The same condition as `reported` in my_hidden.
CREATE OR REPLACE FUNCTION who_hides(p_user_ids uuid[])
RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT blocker_id FROM member_blocks WHERE blocker_id = ANY (p_user_ids)
  UNION
  SELECT reporter_id FROM reports WHERE reporter_id = ANY (p_user_ids) AND hides
$$;
REVOKE EXECUTE ON FUNCTION who_hides(uuid[]) FROM public, anon, authenticated;
GRANT  EXECUTE ON FUNCTION who_hides(uuid[]) TO service_role;

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
