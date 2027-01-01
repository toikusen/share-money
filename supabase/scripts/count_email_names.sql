-- How many people are shown with an email address as their name (before 0038, somebody
-- without a name got it). Only counts: no names, no addresses, no changes.
--   psql -v ON_ERROR_STOP=1 -f supabase/scripts/count_email_names.sql
BEGIN TRANSACTION READ ONLY;
SELECT count(*) AS shown_with_an_address,
       count(*) FILTER (WHERE lower(p.display_name) = lower(u.email)) AS of_these_their_own
FROM profiles p LEFT JOIN auth.users u ON u.id = p.id
WHERE p.deleted_at IS NULL AND p.display_name ~ '[^[:space:]@]@[^[:space:]@]+\.[^[:space:]@]';
ROLLBACK;
