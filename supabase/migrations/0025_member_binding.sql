-- supabase/migrations/0025_member_binding.sql
-- SHARE-001d: per-member claim links. The trip creator issues a one-time,
-- 7-day link for one offline member; whoever opens it (signed in) takes over
-- that member's ledger rows, or merges them into their existing membership.
-- Design: docs/design/SHARE-001-offline-member.md (section 4.2, 4.3, 5).
-- member_claims / member_bindings stay policy-less: only these RPCs touch them.

-- Defense in depth: RLS without a policy already denies every row, but the
-- default grants also hand out TRUNCATE (which RLS does not cover).
REVOKE ALL ON member_claims, member_bindings FROM public, anon, authenticated;

-- ============================================================
-- create_member_claim — trip creator only (owner decision 8-2).
-- Re-issuing replaces the token, so the previous link dies.
-- ============================================================

CREATE OR REPLACE FUNCTION create_member_claim(p_offline_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_trip_id uuid;
  v_token   uuid := gen_random_uuid();
BEGIN
  SELECT offline_trip_id INTO v_trip_id FROM profiles WHERE id = p_offline_id;
  -- Same answer for "no such member" and "not your trip": don't leak existence.
  IF v_trip_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = v_trip_id AND user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM trips WHERE id = v_trip_id AND created_by = auth.uid()) THEN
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

-- ============================================================
-- peek_member_claim — read-only preview for /claim/[token].
-- Never returns the trip id or any ledger content: only the trip name,
-- the member name, how many expenses move, and the caller's current
-- name in the trip (NULL = not a member yet → join; else → merge).
-- ============================================================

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
  IF v_trip_id IS NULL THEN RAISE EXCEPTION 'INVALID_CLAIM'; END IF;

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
REVOKE EXECUTE ON FUNCTION peek_member_claim(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION peek_member_claim(uuid) TO authenticated;

-- ============================================================
-- claim_offline_member — design 4.3, one transaction.
-- Rewrites every reference to the placeholder id inside its trip to the
-- caller. Approval states are kept (owner decision 8-5). Merged self-
-- settlements are left as-is (8-8): they net to 0.
-- ponytail: an expense created concurrently with a bind could still land on
-- the placeholder id after the rewrite (create_expense_with_splits doesn't
-- lock the trip); lock trips in those RPCs if that ever shows up.
-- unbind_member has the same race in reverse (a row landing on the account
-- id after it left); if it happens, re-saving the expense via 「編輯費用」 fixes it.
-- ============================================================

CREATE OR REPLACE FUNCTION claim_offline_member(p_token uuid)
RETURNS TABLE (trip_id uuid, offline_name text, merged boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user    uuid := auth.uid();
  v_offline uuid;
  v_trip_id uuid;
  v_name    text;
  v_merged  boolean;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'NOT_AUTHENTICATED'; END IF;

  -- 1. token: one-time, unexpired; FOR UPDATE makes a second concurrent
  --    claimer wait, then find the row gone → INVALID_CLAIM.
  SELECT c.offline_id INTO v_offline FROM member_claims c
  WHERE c.token = p_token AND c.expires_at > now() FOR UPDATE;
  IF v_offline IS NULL THEN RAISE EXCEPTION 'INVALID_CLAIM'; END IF;

  -- 2. placeholder still offline and still in its trip
  SELECT p.offline_trip_id, p.display_name INTO v_trip_id, v_name
  FROM profiles p WHERE p.id = v_offline FOR UPDATE;
  IF v_trip_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = v_trip_id AND tm.user_id = v_offline) THEN
    RAISE EXCEPTION 'ALREADY_BOUND';
  END IF;

  -- 3. caller is a live account (placeholders can't sign in, but don't rely on it)
  IF NOT EXISTS (SELECT 1 FROM profiles p
                 WHERE p.id = v_user AND p.deleted_at IS NULL AND p.offline_trip_id IS NULL) THEN
    RAISE EXCEPTION 'INVALID_ACCOUNT';
  END IF;

  -- 4. one account binds at most one member per trip
  IF EXISTS (SELECT 1 FROM member_bindings b WHERE b.trip_id = v_trip_id AND b.user_id = v_user) THEN
    RAISE EXCEPTION 'ALREADY_BOUND_ANOTHER';
  END IF;

  -- 5.
  v_merged := EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = v_trip_id AND tm.user_id = v_user);

  -- 6. rewrite references, this trip only
  UPDATE expenses e SET paid_by = v_user WHERE e.trip_id = v_trip_id AND e.paid_by = v_offline;

  -- merge: fold the placeholder's share into the caller's row on the same
  -- expense (caller's approval state wins), then drop the placeholder row
  UPDATE expense_splits u SET amount = u.amount + o.amount
  FROM expense_splits o JOIN expenses e ON e.id = o.expense_id
  WHERE e.trip_id = v_trip_id AND o.user_id = v_offline
    AND u.expense_id = o.expense_id AND u.user_id = v_user;
  DELETE FROM expense_splits o USING expenses e
  WHERE e.id = o.expense_id AND e.trip_id = v_trip_id AND o.user_id = v_offline
    AND EXISTS (SELECT 1 FROM expense_splits u WHERE u.expense_id = o.expense_id AND u.user_id = v_user);
  UPDATE expense_splits o SET user_id = v_user FROM expenses e
  WHERE e.id = o.expense_id AND e.trip_id = v_trip_id AND o.user_id = v_offline;

  -- ponytail: uuids can't collide with other text, so a plain text replace
  -- covers every details key (to_user, from_user, paid_by, splits[].user_id…)
  UPDATE activity_logs a SET details = replace(a.details::text, v_offline::text, v_user::text)::jsonb
  WHERE a.trip_id = v_trip_id AND a.details::text LIKE '%' || v_offline::text || '%'
    AND a.action NOT IN ('member.bound', 'member.unbound');

  IF NOT v_merged THEN
    INSERT INTO trip_members (trip_id, user_id) VALUES (v_trip_id, v_user);
  END IF;
  DELETE FROM trip_members tm WHERE tm.trip_id = v_trip_id AND tm.user_id = v_offline;

  -- 7.
  INSERT INTO member_bindings (trip_id, offline_id, user_id, offline_name, merged_existing)
  VALUES (v_trip_id, v_offline, v_user, v_name, v_merged);
  DELETE FROM member_claims c WHERE c.offline_id = v_offline;

  -- 8. keep the row (unbind restores the same id); clearing the flag also
  --    ends offline auto-approval for it
  UPDATE profiles p SET offline_trip_id = NULL WHERE p.id = v_offline;

  -- 9.
  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (v_trip_id, v_user, 'member.bound',
          jsonb_build_object('offline_name', v_name, 'user_id', v_user, 'merged', v_merged));

  RETURN QUERY SELECT v_trip_id, v_name, v_merged;
END;
$$;
REVOKE EXECUTE ON FUNCTION claim_offline_member(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION claim_offline_member(uuid) TO authenticated;
