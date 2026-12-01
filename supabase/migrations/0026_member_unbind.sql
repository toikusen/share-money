-- supabase/migrations/0026_member_unbind.sql
-- SHARE-001f: undo a wrong binding. Trip creator only; only for bindings
-- where the account was NOT already a member (merges can't be split back —
-- owner decision 8-9). The unbound account leaves the trip (8-7).
-- Design: docs/design/SHARE-001-offline-member.md (section 4.4).

-- ============================================================
-- trip_member_bindings — the creator's view of member_bindings (which has
-- no policy), so the member card knows who can be unbound.
-- ============================================================

CREATE OR REPLACE FUNCTION trip_member_bindings(p_trip_id uuid)
RETURNS TABLE (user_id uuid, offline_name text, merged boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM trips t WHERE t.id = p_trip_id AND t.created_by = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_OWNER';
  END IF;
  RETURN QUERY SELECT b.user_id, b.offline_name, b.merged_existing
  FROM member_bindings b WHERE b.trip_id = p_trip_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION trip_member_bindings(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION trip_member_bindings(uuid) TO authenticated;

-- ============================================================
-- unbind_member
-- Moves every reference the account holds in this trip back to the
-- placeholder id. Expenses the account created are handed to the trip
-- creator: update_expense_with_splits / delete_expense / expenses_delete
-- only check created_by, not membership, so leaving them would let the
-- removed account keep editing. Its pending splits become 'approved': the
-- placeholder can't review, so they would otherwise be stuck forever (same
-- rule as 001b / 8-6: offline splits are auto-approved). Rejected splits stay
-- rejected: that dispute is real history, and the creator fixes it by editing
-- (or, for a settlement, deleting — allowed with an offline party).
-- activity_logs.actor_id is history and is left alone.
-- ============================================================

CREATE OR REPLACE FUNCTION unbind_member(p_trip_id uuid, p_user_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid;
  v_b     member_bindings%ROWTYPE;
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
  -- always a merge; this also keeps the creator from unbinding themselves.
  IF v_b.merged_existing THEN RAISE EXCEPTION 'MERGED_BINDING'; END IF;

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

  -- display_name can't drift while bound (rename needs the offline flag,
  -- profiles_update needs auth.uid() = id); restoring it is belt and braces.
  UPDATE profiles p SET offline_trip_id = p_trip_id, display_name = v_b.offline_name
  WHERE p.id = v_b.offline_id;
  INSERT INTO trip_members (trip_id, user_id) VALUES (p_trip_id, v_b.offline_id);
  DELETE FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = p_user_id;
  DELETE FROM member_bindings b WHERE b.trip_id = p_trip_id AND b.user_id = p_user_id;

  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (p_trip_id, auth.uid(), 'member.unbound',
          jsonb_build_object('offline_name', v_b.offline_name, 'user_id', p_user_id));
END;
$$;
REVOKE EXECUTE ON FUNCTION unbind_member(uuid, uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION unbind_member(uuid, uuid) TO authenticated;
