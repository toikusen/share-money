-- 0041: a profile is read only by people who share a ledger with that person.
--
-- Until now everybody signed in could read the name of every account (0027 only kept the
-- offline members apart). From here on the caller reads: themselves; whoever is in one of
-- their ledgers, offline members and deleted accounts included; and whom one of their
-- ledgers still names as the payer of an expense or the author of an entry in its activity,
-- although they left. Everybody else is not there: not by id, in an embed, or in a count.
--
-- Invites, claims, reports, blocking and photos go through SECURITY DEFINER functions, and the
-- notices of a deleted account through the service role: neither asks this policy.
-- No data is touched, and the website and the app need no change: it can go live at any time.
-- Needs 0027. Safe to re-run.
--   psql -v ON_ERROR_STOP=1 -1 -f supabase/migrations/0041_profile_privacy.sql
-- Rollback: supabase/rollback/0041_profile_privacy.sql

SET lock_timeout = '5s';

-- Both read past row security, or the policy on trip_members would run for every row. They take no
-- argument and answer about the caller only: nobody signed in, no rows.

-- Everybody in the ledgers of the caller
CREATE OR REPLACE FUNCTION ledger_people()
RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT them.user_id FROM trip_members me JOIN trip_members them ON them.trip_id = me.trip_id
  WHERE me.user_id = auth.uid()
$$;
REVOKE EXECUTE ON FUNCTION ledger_people() FROM public, anon;
GRANT  EXECUTE ON FUNCTION ledger_people() TO authenticated;

-- Everybody whose name the pages take from an expense or an entry, still in the ledger or not.
-- Undoing a binding takes an account out of the ledger, and its entries stay (0032).
CREATE OR REPLACE FUNCTION ledger_names()
RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT e.paid_by FROM trip_members me JOIN expenses e ON e.trip_id = me.trip_id WHERE me.user_id = auth.uid()
  UNION
  SELECT a.actor_id FROM trip_members me JOIN activity_logs a ON a.trip_id = me.trip_id WHERE me.user_id = auth.uid()
$$;
REVOKE EXECUTE ON FUNCTION ledger_names() FROM public, anon;
GRANT  EXECUTE ON FUNCTION ledger_names() TO authenticated;

-- IN (SELECT ...), not a function of the row: each list is made once in a query, however many
-- profiles there are to check. The second one reads every expense and entry in the caller's ledgers.
-- ALTER, not DROP and CREATE: there is no moment without a policy.
ALTER POLICY "profiles_select" ON profiles
  USING (id = (SELECT auth.uid())
         OR id IN (SELECT public.ledger_people())
         OR id IN (SELECT public.ledger_names()));

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
