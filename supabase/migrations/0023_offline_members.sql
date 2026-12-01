-- supabase/migrations/0023_offline_members.sql
-- SHARE-001a: offline members — a member with a name but no account (e.g.
-- 「媽媽」). Modelled as a placeholder profile row (no auth user), so every
-- ledger read path keeps working on profile ids unchanged.
-- Design: docs/design/SHARE-001-offline-member.md (section 2, 3).
-- Additive only: no existing row is rewritten.

-- ============================================================
-- SCHEMA
-- ============================================================

-- Non-null = offline member that belongs to exactly this trip. Real users: always null.
-- ponytail: deleting the trip leaves the placeholder profile orphaned
-- (offline_trip_id = null, harmless); add a cleanup job if it ever piles up.
ALTER TABLE profiles ADD COLUMN offline_trip_id uuid REFERENCES trips(id) ON DELETE SET NULL;

CREATE INDEX profiles_offline_trip_id_idx ON profiles (offline_trip_id)
  WHERE offline_trip_id IS NOT NULL;

-- offline_trip_id is the "no account, auto-approve" flag: only the
-- SECURITY DEFINER RPCs (running as the table owner) may set or clear it.
-- profiles_update (0011) lets a user UPDATE every column of their own row, so
-- without this a real account could flag itself offline. INSERT is already
-- closed (no INSERT policy); the check covers it too in case one is added.
CREATE OR REPLACE FUNCTION guard_offline_flag()
RETURNS trigger LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon')
     AND (CASE WHEN TG_OP = 'INSERT' THEN NEW.offline_trip_id IS NOT NULL
               ELSE NEW.offline_trip_id IS DISTINCT FROM OLD.offline_trip_id END)
  THEN RAISE EXCEPTION 'OFFLINE_FLAG_READONLY'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER profiles_guard_offline_flag
  BEFORE INSERT OR UPDATE OF offline_trip_id ON profiles
  FOR EACH ROW EXECUTE FUNCTION guard_offline_flag();

-- Per-member claim links (SHARE-001d). Not on profiles: profiles_select is
-- USING (true), so any signed-in user could read the token there.
CREATE TABLE member_claims (
  offline_id  uuid PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  token       uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  created_by  uuid NOT NULL REFERENCES profiles(id),
  expires_at  timestamptz NOT NULL
);
ALTER TABLE member_claims ENABLE ROW LEVEL SECURITY;  -- no policy: RPC-only

-- Binding history (SHARE-001d/f): uniqueness checks and unbind.
CREATE TABLE member_bindings (
  trip_id          uuid NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  offline_id       uuid NOT NULL REFERENCES profiles(id),
  user_id          uuid NOT NULL REFERENCES profiles(id),
  offline_name     text NOT NULL,       -- name at bind time, restored on unbind
  merged_existing  boolean NOT NULL,    -- the account was already a member (merge)
  bound_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (trip_id, user_id),       -- one account binds at most one member per trip
  UNIQUE (offline_id)                   -- one offline member is bound at most once
);
ALTER TABLE member_bindings ENABLE ROW LEVEL SECURITY;  -- no policy: RPC-only

ALTER TABLE activity_logs DROP CONSTRAINT activity_logs_action_check;
ALTER TABLE activity_logs ADD CONSTRAINT activity_logs_action_check
  CHECK (action IN (
    'trip.created', 'trip.rate_updated', 'trip.info_updated', 'member.joined',
    'expense.created', 'expense.updated', 'expense.deleted',
    'expense.approved', 'expense.rejected',
    'settlement.created', 'settlement.deleted', 'settlement.confirmed',
    'settlement.rejected',
    'member.added_offline', 'member.removed_offline', 'member.renamed_offline',
    'member.bound', 'member.unbound'
  ));

-- ============================================================
-- is_offline_member
-- ============================================================

CREATE OR REPLACE FUNCTION is_offline_member(p_user_id uuid)
RETURNS boolean LANGUAGE sql STABLE
SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM profiles WHERE id = p_user_id AND offline_trip_id IS NOT NULL);
$$;
REVOKE EXECUTE ON FUNCTION is_offline_member(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION is_offline_member(uuid) TO authenticated;

-- ============================================================
-- Shared name check for add / rename. Caller holds the trip row lock.
-- Returns the trimmed name; raises INVALID_NAME / DUPLICATE_NAME.
-- p_except: the member being renamed (its own current name is not a clash).
-- Known gap (by design): a real user renaming themselves later can still clash.
-- ============================================================

CREATE OR REPLACE FUNCTION offline_member_name(p_trip_id uuid, p_name text, p_except uuid)
RETURNS text LANGUAGE plpgsql STABLE
SET search_path = public
AS $$
DECLARE v_name text := btrim(coalesce(p_name, ''));
BEGIN
  IF char_length(v_name) NOT BETWEEN 1 AND 20 THEN RAISE EXCEPTION 'INVALID_NAME'; END IF;
  IF EXISTS (
    SELECT 1 FROM trip_members tm JOIN profiles p ON p.id = tm.user_id
    WHERE tm.trip_id = p_trip_id
      AND p.id IS DISTINCT FROM p_except
      AND lower(btrim(p.display_name)) = lower(v_name)
  ) THEN RAISE EXCEPTION 'DUPLICATE_NAME'; END IF;
  RETURN v_name;
END;
$$;
REVOKE EXECUTE ON FUNCTION offline_member_name(uuid, text, uuid) FROM public, anon, authenticated;

-- ============================================================
-- add_offline_member — any trip member (owner decision 8-1).
-- ============================================================

CREATE OR REPLACE FUNCTION add_offline_member(p_trip_id uuid, p_name text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_name text;
  v_id   uuid := gen_random_uuid();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = p_trip_id AND user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;

  -- Serialize adds/renames per trip so the duplicate and cap checks can't race.
  PERFORM 1 FROM trips WHERE id = p_trip_id FOR UPDATE;

  v_name := offline_member_name(p_trip_id, p_name, NULL);

  IF (SELECT count(*) FROM profiles WHERE offline_trip_id = p_trip_id) >= 20 THEN
    RAISE EXCEPTION 'TOO_MANY_OFFLINE';
  END IF;

  INSERT INTO profiles (id, display_name, offline_trip_id) VALUES (v_id, v_name, p_trip_id);
  INSERT INTO trip_members (trip_id, user_id) VALUES (p_trip_id, v_id);

  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (p_trip_id, auth.uid(), 'member.added_offline',
          jsonb_build_object('offline_id', v_id, 'name', v_name));

  RETURN v_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION add_offline_member(uuid, text) FROM public, anon;
GRANT  EXECUTE ON FUNCTION add_offline_member(uuid, text) TO authenticated;

-- ============================================================
-- rename_offline_member — any trip member.
-- ============================================================

CREATE OR REPLACE FUNCTION rename_offline_member(p_offline_id uuid, p_name text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_trip_id  uuid;
  v_old_name text;
  v_name     text;
BEGIN
  SELECT offline_trip_id, display_name INTO v_trip_id, v_old_name
  FROM profiles WHERE id = p_offline_id;
  -- Same answer for "no such member" and "not your trip": don't leak existence.
  IF v_trip_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = v_trip_id AND user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;

  PERFORM 1 FROM trips WHERE id = v_trip_id FOR UPDATE;

  v_name := offline_member_name(v_trip_id, p_name, p_offline_id);
  IF v_name = v_old_name THEN RETURN; END IF;

  UPDATE profiles SET display_name = v_name WHERE id = p_offline_id;

  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (v_trip_id, auth.uid(), 'member.renamed_offline',
          jsonb_build_object('offline_id', p_offline_id, 'old_name', v_old_name, 'name', v_name));
END;
$$;
REVOKE EXECUTE ON FUNCTION rename_offline_member(uuid, text) FROM public, anon;
GRANT  EXECUTE ON FUNCTION rename_offline_member(uuid, text) TO authenticated;

-- ============================================================
-- remove_offline_member — trip creator only; refused while any expense
-- (paid_by or split) references the member, so balances never shift silently.
-- Error carries the count: 'MEMBER_HAS_EXPENSES:<n>'.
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
  IF v_trip_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = v_trip_id AND user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM trips WHERE id = v_trip_id AND created_by = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_OWNER';
  END IF;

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
