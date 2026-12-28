-- supabase/scripts/set_trip_manager.sql
-- Operator step, NOT a migration: make one member of one trip a manager without
-- the creator's own click. Needs 0032. Run with psql (it uses psql variables):
--
--   psql -v ON_ERROR_STOP=1 -v trip_id=<uuid> -v member_id=<uuid> -v mode=check \
--        -f supabase/scripts/set_trip_manager.sql
--
--   mode=check  does everything apply does, then takes it back. Run this first
--               and read the names it prints.
--   mode=apply  saves the old value in trip_manager_changes, then sets it.
--               Already a manager: changes nothing. Safe to run again.
--   mode=undo   puts back the value from before apply. Nothing to put back, or
--               the member left and joined again or the creator decided
--               about them since: changes nothing.
--
-- The same rules and locks as set_trip_manager(). It writes no activity entry:
-- nobody in the trip did this. Never commit real ids to this repository.
\set ON_ERROR_STOP on
\pset pager off

BEGIN;
SELECT set_config('op.trip', :'trip_id', true), set_config('op.member', :'member_id', true), set_config('op.mode', :'mode', true) \g /dev/null

CREATE TABLE IF NOT EXISTS trip_manager_changes (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  trip_id     uuid NOT NULL,
  user_id     uuid NOT NULL,
  joined_at   timestamptz NOT NULL,  -- which membership: a new one is not ours to change
  was_manager boolean NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now(),
  undone_at   timestamptz
);
ALTER TABLE trip_manager_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON trip_manager_changes FROM public, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE trip_manager_changes_id_seq FROM public, anon, authenticated, service_role;

DO $$
DECLARE
  v_trip   uuid := current_setting('op.trip')::uuid;
  v_member uuid := current_setting('op.member')::uuid;
  v_mode   text := current_setting('op.mode');
  v_owner  uuid;
  v_tm     trip_members%ROWTYPE;
  v_c      trip_manager_changes%ROWTYPE;
BEGIN
  IF v_mode NOT IN ('check', 'apply', 'undo') THEN RAISE EXCEPTION 'mode must be check, apply or undo'; END IF;

  SELECT t.created_by INTO v_owner FROM trips t WHERE t.id = v_trip FOR UPDATE;
  IF v_owner IS NULL THEN RAISE EXCEPTION 'no such trip'; END IF;
  PERFORM 1 FROM profiles p WHERE p.id = v_member FOR SHARE;
  SELECT * INTO v_tm FROM trip_members tm WHERE tm.trip_id = v_trip AND tm.user_id = v_member;

  IF v_mode = 'undo' THEN
    SELECT * INTO v_c FROM trip_manager_changes c
    WHERE c.trip_id = v_trip AND c.user_id = v_member AND c.undone_at IS NULL ORDER BY c.id DESC LIMIT 1;
    IF v_c.id IS NULL THEN RAISE NOTICE 'nothing to undo'; RETURN; END IF;
    UPDATE trip_manager_changes c SET undone_at = now() WHERE c.id = v_c.id;
    IF EXISTS (SELECT 1 FROM activity_logs a WHERE a.trip_id = v_trip AND a.created_at >= v_c.changed_at
               AND a.action IN ('member.manager_added', 'member.manager_removed') AND a.details->>'user_id' = v_member::text) THEN
      RAISE NOTICE 'nothing changed: the creator has decided since';
      RETURN;
    END IF;
    UPDATE trip_members tm SET is_manager = v_c.was_manager
    WHERE tm.trip_id = v_trip AND tm.user_id = v_member AND tm.joined_at = v_c.joined_at AND tm.is_manager <> v_c.was_manager;
    RAISE NOTICE '%', CASE WHEN FOUND THEN 'put back' ELSE 'nothing to change: already back, or no longer the same membership' END;
    RETURN;
  END IF;

  IF v_member = v_owner THEN RAISE EXCEPTION 'this is the trip creator'; END IF;
  IF v_tm.user_id IS NULL THEN RAISE EXCEPTION 'not a member of this trip'; END IF;
  IF NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = v_member AND p.offline_trip_id IS NULL AND p.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'no account, or a deleted one';
  END IF;
  IF v_tm.is_manager THEN RAISE NOTICE 'already a manager: nothing changed'; RETURN; END IF;

  INSERT INTO trip_manager_changes (trip_id, user_id, joined_at, was_manager)
  VALUES (v_trip, v_member, v_tm.joined_at, v_tm.is_manager);
  UPDATE trip_members tm SET is_manager = true WHERE tm.trip_id = v_trip AND tm.user_id = v_member;
  RAISE NOTICE 'now a manager';
END;
$$;

SELECT t.name AS trip, p.display_name AS member, t.created_by = p.id AS creator, tm.is_manager AS manager
FROM trip_members tm JOIN trips t ON t.id = tm.trip_id JOIN profiles p ON p.id = tm.user_id
WHERE tm.trip_id = :'trip_id' AND p.offline_trip_id IS NULL ORDER BY tm.joined_at, tm.user_id;

SELECT :'mode' = 'check' AS dry_run \gset
\if :dry_run
ROLLBACK;
\echo 'check only: nothing was saved'
\else
COMMIT;
\endif
