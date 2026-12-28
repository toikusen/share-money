-- supabase/rollback/0030_merge_offline_member.sql
-- Undo migration 0030. NOT a migration; revert the web app first, then run by
-- hand, in one transaction:
--   psql -v ON_ERROR_STOP=1 -1 -f supabase/rollback/0030_merge_offline_member.sql
--
-- FIRST undo (解除) every merge that should not stay: afterwards unbind_member
-- answers MERGED_BINDING for all of them. This lists what is still merged,
-- newest first, which is also the order to undo them in:
--   SELECT m.id, m.trip_id, m.user_id, b.offline_name, m.merged_at
--   FROM member_merges m JOIN member_bindings b USING (trip_id, user_id, offline_id)
--   WHERE m.undone_at IS NULL ORDER BY m.id DESC;
--
-- Merges that stay keep their amounts. member_merges / member_merge_rows are
-- kept too, so running 0030 again makes them undoable again; expenses renamed
-- by a bind or unbind in between are then reported as changed, not restored.
-- Members can merge themselves with the exclusive link again, without undo.
-- The function bodies are copied verbatim from before 0030 (0029, 0026).

DO $$ BEGIN
  RAISE NOTICE '0030 rollback: % merges stay and can no longer be undone',
    (SELECT count(*) FROM member_merges WHERE undone_at IS NULL);
END $$;

DROP FUNCTION IF EXISTS merge_offline_member(uuid, uuid, uuid, text, jsonb);
DROP FUNCTION IF EXISTS preview_member_merge(uuid, uuid, uuid, jsonb);
DROP FUNCTION IF EXISTS check_member_merge(uuid, uuid, uuid);
DROP FUNCTION IF EXISTS merge_version(uuid, uuid, uuid, jsonb);
DROP FUNCTION IF EXISTS merge_shares(uuid, uuid, uuid);
DROP FUNCTION IF EXISTS equal_split(numeric, int, text);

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

  RETURN QUERY SELECT v_trip_id, b.o_name, b.o_merged
  FROM bind_offline_member(v_trip_id, v_offline, v_user) b;
END;
$$;
REVOKE EXECUTE ON FUNCTION claim_offline_member(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION claim_offline_member(uuid) TO authenticated;

DROP FUNCTION IF EXISTS trip_member_bindings(uuid);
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

DROP FUNCTION IF EXISTS unbind_member(uuid, uuid);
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
          jsonb_build_object('offline_name', v_b.offline_name, 'user_id', p_user_id,
                             'offline_id', v_b.offline_id));
END;
$$;
REVOKE EXECUTE ON FUNCTION unbind_member(uuid, uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION unbind_member(uuid, uuid) TO authenticated;

DROP FUNCTION IF EXISTS merge_expense_state(uuid);
DROP FUNCTION IF EXISTS lock_trip_expenses(uuid);
