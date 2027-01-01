-- Undoes 0040. Put the previous website back first; 0039 and older only after this.
-- Nobody is blocked from then on and nothing is hidden. What was still hidden and what had been taken
-- back with 「不再收起」 is lost as well: after 0040 is applied again, no report from before hides
-- anything until the same thing is reported once more. Who had blocked whom is lost; to keep it:
--   CREATE TABLE member_blocks_kept AS TABLE member_blocks;  (and REVOKE ALL on it from the API's roles)
SET lock_timeout = '5s';

DROP TRIGGER IF EXISTS trip_members_refuse_blocked ON trip_members;
DROP TRIGGER IF EXISTS profiles_drop_blocks ON profiles;
DROP TRIGGER IF EXISTS report_requests_hide ON report_requests;

-- As in 0029 and 0025
CREATE OR REPLACE FUNCTION peek_trip_invite(p_invite_token uuid)
RETURNS TABLE (offline_id uuid, member_name text, expense_count int)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_trip_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'NOT_AUTHENTICATED'; END IF;
  SELECT t.id INTO v_trip_id FROM trips t WHERE t.invite_token = p_invite_token;
  IF v_trip_id IS NULL THEN RAISE EXCEPTION 'INVALID_TOKEN'; END IF;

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

DROP FUNCTION IF EXISTS refuse_blocked_member();
DROP FUNCTION IF EXISTS drop_blocks_of_deleted();
DROP FUNCTION IF EXISTS hide_what_was_reported();
DROP FUNCTION IF EXISTS joining_refused(uuid, uuid);
DROP FUNCTION IF EXISTS blocked_in_link(uuid);
DROP FUNCTION IF EXISTS block_member(uuid, uuid, uuid);
DROP FUNCTION IF EXISTS unblock_member(uuid);
DROP FUNCTION IF EXISTS show_member(uuid);
DROP FUNCTION IF EXISTS show_reported();
DROP FUNCTION IF EXISTS my_hidden();
DROP FUNCTION IF EXISTS known_texts(uuid, text[]);
DROP FUNCTION IF EXISTS original_text(text, uuid, uuid);
DROP FUNCTION IF EXISTS who_hides(uuid[]);
ALTER TABLE reports DROP COLUMN IF EXISTS hides;
DROP TABLE IF EXISTS member_blocks;

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
