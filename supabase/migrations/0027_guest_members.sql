-- supabase/migrations/0027_guest_members.sql
-- SHARE-GUEST-1: 臨時成員 (the offline members of 0023) become manageable by
-- every member, and invisible outside their trip.
--   1. remove_offline_member: any trip member may delete one, the same as
--      adding or renaming (tabi 015 lets any member remove a guest). Still
--      refused while any expense references them (MEMBER_HAS_EXPENSES:<n>).
--   2. profiles_select: a placeholder profile is readable only by members of
--      its trip. Real profiles stay readable as before (USING (true), 0001).
--   3. is_offline_member: SECURITY DEFINER, so (2) does not change its answer.
-- No table or row is rewritten; safe to run on existing data.

-- ============================================================
-- 1. remove_offline_member — any trip member
-- ============================================================

CREATE OR REPLACE FUNCTION remove_offline_member(p_offline_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_trip_id uuid;
  v_name    text;
  v_count   int;
BEGIN
  SELECT offline_trip_id, display_name INTO v_trip_id, v_name
  FROM profiles WHERE id = p_offline_id FOR UPDATE;
  -- Same answer for "no such member", "a real account", "already bound" and
  -- "not your trip": don't leak existence.
  IF v_trip_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = v_trip_id AND user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;

  -- Race with a concurrent expense naming this member: its FK check holds a
  -- KEY SHARE lock on the profile row, which the FOR UPDATE above waits for,
  -- so the count sees it; an expense arriving later fails the FK instead.
  SELECT count(*) INTO v_count FROM expenses e
  WHERE e.trip_id = v_trip_id
    AND (e.paid_by = p_offline_id
         OR EXISTS (SELECT 1 FROM expense_splits s WHERE s.expense_id = e.id AND s.user_id = p_offline_id));
  IF v_count > 0 THEN RAISE EXCEPTION 'MEMBER_HAS_EXPENSES:%', v_count; END IF;

  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (v_trip_id, auth.uid(), 'member.removed_offline',
          jsonb_build_object('offline_id', p_offline_id, 'name', v_name));

  DELETE FROM trip_members WHERE trip_id = v_trip_id AND user_id = p_offline_id;
  DELETE FROM profiles WHERE id = p_offline_id;  -- member_claims cascades
END;
$$;
REVOKE EXECUTE ON FUNCTION remove_offline_member(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION remove_offline_member(uuid) TO authenticated;

-- ============================================================
-- 2. profiles_select — placeholders only for their own trip's members
-- ============================================================
-- is_trip_member is SECURITY DEFINER (0002), so this does not recurse into
-- trip_members RLS. A bound placeholder (offline_trip_id cleared, kept for
-- unbind) falls under the first branch; its rows were rewritten to the
-- account, so nothing reads it any more.

DROP POLICY IF EXISTS "profiles_select" ON profiles;
CREATE POLICY "profiles_select" ON profiles FOR SELECT TO authenticated
  USING (offline_trip_id IS NULL OR public.is_trip_member(offline_trip_id));

-- ============================================================
-- 3. is_offline_member — answer from the data, not from what the caller may
-- read. It was a plain SQL function (0023), so with the policy above it would
-- say false for another trip's placeholder. The RPCs that use it are
-- SECURITY DEFINER already; expenses_delete (0024) uses it as the caller.
-- It returns only a boolean for an unguessable id.
-- ============================================================

CREATE OR REPLACE FUNCTION is_offline_member(p_user_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM profiles WHERE id = p_user_id AND offline_trip_id IS NOT NULL);
$$;
REVOKE EXECUTE ON FUNCTION is_offline_member(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION is_offline_member(uuid) TO authenticated;
