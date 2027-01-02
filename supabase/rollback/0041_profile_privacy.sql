-- Undoes 0041: everybody signed in can read the name of every account again. No data is touched,
-- and the website and the app work with either.
--   psql -v ON_ERROR_STOP=1 -1 -f supabase/rollback/0041_profile_privacy.sql
SET lock_timeout = '5s';

-- As in 0027
ALTER POLICY "profiles_select" ON profiles
  USING (offline_trip_id IS NULL OR public.is_trip_member(offline_trip_id));

DROP FUNCTION IF EXISTS ledger_people();
DROP FUNCTION IF EXISTS ledger_names();

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
