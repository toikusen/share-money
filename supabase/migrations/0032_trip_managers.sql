-- supabase/migrations/0032_trip_managers.sql
-- SHARE-MANAGER-1: the trip creator can make members with an account managers.
-- A manager may do what until now only the creator could with 臨時成員: merge
-- (preview, merge, undo), unbind, claim links, the binding list, their photos.
-- Design: docs/design/SHARE-MANAGER-1-trip-managers.md
--
-- New:     trip_members.is_manager, set_trip_manager, can_manage_members
--          (internal), and triggers that end the role and its claim links.
-- Changed: create_member_claim, check_member_merge, merge_offline_member,
--          trip_member_bindings, unbind_member and set_avatar ask
--          can_manage_members instead of comparing trips.created_by. Apart from
--          that, and what is marked 0032, the bodies are 0029's, 0030's, 0031's.
-- No row is rewritten and nobody becomes a manager by this. The web app from
-- before this migration keeps working. Safe to re-run. Needs 0030 and 0031.
--   psql -v ON_ERROR_STOP=1 -1 -f supabase/migrations/0032_trip_managers.sql
-- Rollback: supabase/rollback/0032_trip_managers.sql

-- On the membership row, so leaving or being removed ends it and joining again
-- does not bring it back. Clients can't write it: trip_members has RLS and only
-- a SELECT policy.
ALTER TABLE trip_members ADD COLUMN IF NOT EXISTS is_manager boolean NOT NULL DEFAULT false;

ALTER TABLE activity_logs DROP CONSTRAINT IF EXISTS activity_logs_action_check;
ALTER TABLE activity_logs ADD CONSTRAINT activity_logs_action_check
  CHECK (action IN (
    'trip.created', 'trip.rate_updated', 'trip.info_updated', 'member.joined',
    'expense.created', 'expense.updated', 'expense.deleted',
    'expense.approved', 'expense.rejected',
    'settlement.created', 'settlement.deleted', 'settlement.confirmed',
    'settlement.rejected',
    'member.added_offline', 'member.removed_offline', 'member.renamed_offline',
    'member.bound', 'member.unbound',
    'member.manager_added', 'member.manager_removed'
  ));

-- The one answer to "may the caller manage 臨時成員 here": a member whose
-- account is not deleted, and the trip's creator or a manager. Never NULL.
CREATE OR REPLACE FUNCTION can_manage_members(p_trip_id uuid)
RETURNS boolean LANGUAGE sql STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM trip_members me
    JOIN trips t ON t.id = me.trip_id
    JOIN profiles p ON p.id = me.user_id AND p.deleted_at IS NULL
    WHERE me.trip_id = p_trip_id AND me.user_id = auth.uid()
      AND (me.is_manager OR t.created_by = me.user_id));
$$;
REVOKE EXECUTE ON FUNCTION can_manage_members(uuid) FROM public, anon, authenticated, service_role;

-- ============================================================
-- set_trip_manager (0032) — trip creator only: makes a member with an account a
-- manager, or no longer one. Asking for what already is changes and logs nothing.
-- Locks the trip like merge and unbind, so either they finish first or they
-- see the change; then the profile, so an account being deleted is not missed.
-- ============================================================

CREATE OR REPLACE FUNCTION set_trip_manager(p_trip_id uuid, p_user_id uuid, p_manager boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid;
BEGIN
  SELECT t.created_by INTO v_owner FROM trips t WHERE t.id = p_trip_id FOR UPDATE;
  PERFORM 1 FROM profiles p WHERE p.id = p_user_id FOR SHARE;

  IF v_owner IS NULL
     OR NOT EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;
  IF v_owner <> auth.uid() OR NOT can_manage_members(p_trip_id) THEN RAISE EXCEPTION 'NOT_OWNER'; END IF;
  IF p_manager IS NULL THEN RAISE EXCEPTION 'INVALID_VALUE'; END IF;
  -- One answer for the creator, 臨時成員, deleted accounts and non-members.
  IF p_user_id = v_owner
     OR NOT EXISTS (SELECT 1 FROM trip_members tm JOIN profiles p ON p.id = tm.user_id
                    WHERE tm.trip_id = p_trip_id AND tm.user_id = p_user_id
                      AND p.offline_trip_id IS NULL AND p.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'TARGET_UNAVAILABLE';
  END IF;

  UPDATE trip_members tm SET is_manager = p_manager
  WHERE tm.trip_id = p_trip_id AND tm.user_id = p_user_id AND tm.is_manager <> p_manager;
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (p_trip_id, auth.uid(), CASE WHEN p_manager THEN 'member.manager_added' ELSE 'member.manager_removed' END,
          jsonb_build_object('user_id', p_user_id));
END;
$$;
REVOKE EXECUTE ON FUNCTION set_trip_manager(uuid, uuid, boolean) FROM public, anon;
GRANT  EXECUTE ON FUNCTION set_trip_manager(uuid, uuid, boolean) TO authenticated;

-- ============================================================
-- The role ends with the account. A deleted account stays in trip_members, so
-- the ledger keeps adding up; that row must not keep the role.
-- ============================================================

CREATE OR REPLACE FUNCTION drop_manager()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE trip_members SET is_manager = false WHERE user_id = NEW.id AND is_manager;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION drop_manager() FROM public, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS profiles_drop_manager ON profiles;
CREATE TRIGGER profiles_drop_manager
  AFTER UPDATE OF deleted_at ON profiles
  FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL)
  EXECUTE FUNCTION drop_manager();

-- Claim links a manager handed out end with the role, however it ended.
CREATE OR REPLACE FUNCTION drop_manager_claims()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM member_claims c USING profiles p
  WHERE p.id = c.offline_id AND p.offline_trip_id = OLD.trip_id AND c.created_by = OLD.user_id;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION drop_manager_claims() FROM public, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trip_members_manager_demoted ON trip_members;
CREATE TRIGGER trip_members_manager_demoted
  AFTER UPDATE OF is_manager ON trip_members
  FOR EACH ROW WHEN (OLD.is_manager AND NOT NEW.is_manager)
  EXECUTE FUNCTION drop_manager_claims();
DROP TRIGGER IF EXISTS trip_members_manager_left ON trip_members;
CREATE TRIGGER trip_members_manager_left
  AFTER DELETE ON trip_members
  FOR EACH ROW WHEN (OLD.is_manager)
  EXECUTE FUNCTION drop_manager_claims();

-- ============================================================
-- Changed functions
-- ============================================================

CREATE OR REPLACE FUNCTION create_member_claim(p_offline_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_trip_id uuid;
  v_token   uuid := gen_random_uuid();
BEGIN
  -- Trip row first (0029), the same order as a bind.
  PERFORM 1 FROM trips
  WHERE id = (SELECT offline_trip_id FROM profiles WHERE id = p_offline_id) FOR SHARE;

  -- Then the caller's profile (0032): deleting their account waits for this
  -- link and removes it, or is seen by the check below.
  PERFORM 1 FROM profiles WHERE id = auth.uid() FOR SHARE;

  SELECT offline_trip_id INTO v_trip_id FROM profiles WHERE id = p_offline_id;
  -- Same answer for "no such member" and "not your trip": don't leak existence.
  IF v_trip_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = v_trip_id AND user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;
  IF NOT can_manage_members(v_trip_id) THEN
    RAISE EXCEPTION 'NOT_OWNER';
  END IF;

  INSERT INTO member_claims (offline_id, token, created_by, expires_at)
  VALUES (p_offline_id, v_token, auth.uid(), now() + interval '7 days')  -- owner decision 8-4
  ON CONFLICT (offline_id) DO UPDATE
    SET token = EXCLUDED.token, created_by = EXCLUDED.created_by, expires_at = EXCLUDED.expires_at;

  RETURN v_token;
END;
$$;
REVOKE EXECUTE ON FUNCTION create_member_claim(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION create_member_claim(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION check_member_merge(p_trip_id uuid, p_offline_id uuid, p_user_id uuid)
RETURNS void LANGUAGE plpgsql STABLE
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;
  IF NOT can_manage_members(p_trip_id) THEN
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
  JOIN member_bindings b ON b.trip_id = m.trip_id AND b.user_id = m.user_id AND b.offline_id = m.offline_id
  WHERE m.trip_id = p_trip_id AND m.offline_id = p_offline_id AND m.user_id = p_user_id
    AND m.undone_at IS NULL AND m.version = p_version AND can_manage_members(m.trip_id);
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

CREATE OR REPLACE FUNCTION trip_member_bindings(p_trip_id uuid)
RETURNS TABLE (user_id uuid, offline_name text, merged boolean, can_undo boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT can_manage_members(p_trip_id) THEN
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
  IF NOT can_manage_members(p_trip_id) THEN RAISE EXCEPTION 'NOT_OWNER'; END IF;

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

  -- Releasing an account removes it from the trip. A manager (0032) may not use
  -- that to get around what only the creator or the account itself decides.
  -- The trip lock above keeps all three answers true until we are done: new
  -- repayments and set_trip_manager wait for it, and the creator's profile is
  -- locked here against an account deletion.
  IF v_owner <> auth.uid() THEN
    PERFORM 1 FROM profiles p WHERE p.id = v_owner AND p.deleted_at IS NULL FOR SHARE;
    -- the account's expenses would go to someone who can never edit them
    IF NOT FOUND THEN RAISE EXCEPTION 'OWNER_GONE'; END IF;
    IF p_user_id <> auth.uid() AND EXISTS (SELECT 1 FROM trip_members tm
         WHERE tm.trip_id = p_trip_id AND tm.user_id = p_user_id AND tm.is_manager) THEN
      RAISE EXCEPTION 'TARGET_IS_MANAGER';
    END IF;
    -- the approval below would confirm repayments the account never confirmed
    IF EXISTS (SELECT 1 FROM expenses e JOIN expense_splits s ON s.expense_id = e.id
               WHERE e.trip_id = p_trip_id AND e.kind = 'settlement'
                 AND s.user_id = p_user_id AND s.approval_status = 'pending') THEN
      RAISE EXCEPTION 'TARGET_HAS_PENDING';
    END IF;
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
    AND a.action NOT IN ('member.bound', 'member.unbound', 'member.manager_added', 'member.manager_removed');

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

CREATE OR REPLACE FUNCTION set_avatar(p_user_id uuid, p_mode text, p_image text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_image bytea;
BEGIN
  -- Lock first, then check: a bind, a removal or an account deletion that is
  -- under way either waits and drops this photo, or is seen here. All of them
  -- update or delete this row; no trip lock (0029) is needed, nothing here
  -- writes the ledger.
  PERFORM 1 FROM profiles WHERE id = p_user_id FOR SHARE;

  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM profiles p
    WHERE p.id = p_user_id AND p.deleted_at IS NULL
      AND ((p.id = auth.uid() AND p.offline_trip_id IS NULL)
           OR can_manage_members(p.offline_trip_id))
  ) THEN RAISE EXCEPTION 'NOT_ALLOWED'; END IF;

  IF p_mode = 'upload' THEN
    -- 102400 bytes are 136536 base64 characters, plus line breaks.
    IF length(p_image) > 140000 THEN RAISE EXCEPTION 'IMAGE_TOO_LARGE'; END IF;
    BEGIN
      v_image := decode(p_image, 'base64');
    EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'INVALID_IMAGE';
    END;
    IF octet_length(v_image) > 102400 THEN RAISE EXCEPTION 'IMAGE_TOO_LARGE'; END IF;
    v_image := strip_image_metadata(v_image);
    IF avatar_image_type(v_image) IS NULL THEN RAISE EXCEPTION 'INVALID_IMAGE'; END IF;
  ELSIF p_mode = 'google' THEN
    IF NOT EXISTS (SELECT 1 FROM member_avatars a WHERE a.user_id = p_user_id AND a.google_url IS NOT NULL) THEN
      RAISE EXCEPTION 'NO_GOOGLE_PHOTO';
    END IF;
  ELSIF p_mode IS DISTINCT FROM 'text' THEN
    RAISE EXCEPTION 'INVALID_MODE';
  END IF;

  INSERT INTO member_avatars AS a (user_id, mode, image, version)
  VALUES (p_user_id, p_mode, v_image, CASE p_mode WHEN 'upload' THEN gen_random_uuid() END)
  ON CONFLICT (user_id) DO UPDATE
    SET mode = EXCLUDED.mode, image = EXCLUDED.image, version = EXCLUDED.version;
END;
$$;
REVOKE EXECUTE ON FUNCTION set_avatar(uuid, text, text) FROM public, anon;
GRANT  EXECUTE ON FUNCTION set_avatar(uuid, text, text) TO authenticated;
