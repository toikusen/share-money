-- supabase/scripts/suspend_account.sql
-- Operator step, NOT a migration: nobody can sign in to this account any more, and it looks
-- like a deleted one. The ledgers stay as they are. Needs 0039. Take a backup first: the name,
-- photo and bank account cannot be brought back. Remove what they wrote first (remove_content.sql).
--
--   psql -v id=<uuid> -f supabase/scripts/suspend_account.sql                  shows who it is and what would go
--   psql -v id=<uuid> -v mode=apply -f supabase/scripts/suspend_account.sql    suspends
--   psql -v id=<uuid> -v mode=verify -f supabase/scripts/suspend_account.sql   what they wrote after that
--
-- The login goes off first, and only when that is certain is the account marked. Marked with a
-- login that works means "deletion stopped halfway": they would be asked to finish it, and could
-- then sign up again. A token from before works until it expires (jwt_expiry): run verify after that.
-- Never commit real ids to this repository.
\set ON_ERROR_STOP on
\pset pager off
\if :{?mode}
\else
  \set mode check
\endif

BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT set_config('op.id', :'id', true), set_config('op.mode', :'mode', true) \g /dev/null

DO $$
DECLARE
  v_id   uuid := current_setting('op.id')::uuid;
  v_mode text := current_setting('op.mode');
  v_p    public.profiles%ROWTYPE;
  v_off  boolean;
BEGIN
  IF v_mode NOT IN ('check', 'apply', 'verify') THEN RAISE EXCEPTION 'mode must be check, apply or verify'; END IF;
  SELECT * INTO v_p FROM public.profiles WHERE id = v_id;
  IF v_p.id IS NULL OR v_p.offline_trip_id IS NOT NULL THEN RAISE EXCEPTION 'no such account'; END IF;
  IF v_mode = 'verify' THEN
    IF v_p.deleted_at IS NULL THEN RAISE EXCEPTION 'this account is not suspended'; END IF;
    RETURN;
  END IF;

  -- 1. The login. Its sessions go too, so that no token is renewed.
  UPDATE auth.users SET banned_until = now() + interval '100 years' WHERE id = v_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'this account has no login: nothing was done'; END IF;
  DELETE FROM auth.sessions WHERE user_id = v_id;
  SELECT banned_until > now() + interval '99 years' INTO v_off FROM auth.users WHERE id = v_id;
  IF v_off IS NOT TRUE THEN RAISE EXCEPTION 'the login is not off: nothing was done'; END IF;

  -- 2. As deleting an account does. Triggers take the photo, the bank account, the phones and the
  --    role of a manager. The browsers that get notices are taken here: no trigger does.
  DELETE FROM public.push_subscriptions WHERE user_id = v_id;
  UPDATE public.profiles SET display_name = '已刪除使用者', avatar_url = NULL, deleted_at = coalesce(deleted_at, now()) WHERE id = v_id;
END;
$$;

SELECT p.display_name AS name_now, p.deleted_at AS suspended_at, u.banned_until,
  (SELECT count(*) FROM public.trip_members WHERE user_id = p.id) AS ledgers,
  (SELECT count(*) FROM public.trips WHERE created_by = p.id) AS created,
  (SELECT count(*) FROM public.push_subscriptions WHERE user_id = p.id) AS browsers,
  (SELECT count(*) FROM public.device_tokens WHERE user_id = p.id) AS phones,
  (SELECT count(*) FROM public.payment_accounts WHERE user_id = p.id) AS bank_accounts
FROM public.profiles p LEFT JOIN auth.users u ON u.id = p.id WHERE p.id = :'id';

SELECT :'mode' = 'apply' AS applying, :'mode' = 'verify' AS verifying \gset
\if :verifying
-- The entry is written with every change, so a text that came back shows up as one
SELECT a.created_at, a.trip_id, a.action, a.details FROM public.activity_logs a JOIN public.profiles p ON p.id = a.actor_id
WHERE p.id = :'id' AND a.created_at > p.deleted_at ORDER BY a.created_at;
SELECT 'left over: ' || (SELECT count(*) FROM public.activity_logs a WHERE a.actor_id = p.id AND a.created_at > p.deleted_at)
  || ' written since, ' || (SELECT count(*) FROM public.push_subscriptions WHERE user_id = p.id) || ' browsers, '
  || CASE WHEN u.id IS NULL THEN 'no login' WHEN u.banned_until > now() THEN 'login off' ELSE 'LOGIN WORKS' END AS result
FROM public.profiles p LEFT JOIN auth.users u ON u.id = p.id WHERE p.id = :'id';
ROLLBACK;
\elif :applying
COMMIT;
\echo 'suspended. Run mode=verify when their last token has expired'
\else
ROLLBACK;
\echo 'check only: nothing was changed. Add -v mode=apply'
\endif
