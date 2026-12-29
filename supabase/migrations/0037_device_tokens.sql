-- 0037: the iPhones that notices go to, and the one provider token for Apple.
--
-- Goes live before the website, which does not use any of it until the APNs key
-- is set. Only adds. Needs 0011. Safe to re-run.
-- Design: docs/design/SHARE-IOS-2B-app-push.md
--   psql -v ON_ERROR_STOP=1 -1 -f supabase/migrations/0037_device_tokens.sql
-- Rollback: supabase/rollback/0037_device_tokens.sql, after the website.

-- The trigger and the foreign key need profiles for a moment: rather fail than queue up everybody.
SET lock_timeout = '5s';

-- Signing out removes the row in auth.sessions. If that table cannot be read in
-- full, every phone would look signed out: rather find out now.
DO $$
BEGIN
  IF NOT has_table_privilege('auth.sessions', 'SELECT') OR row_security_active('auth.sessions') THEN
    RAISE EXCEPTION 'auth.sessions cannot be read as %', current_user;
  END IF;
END;
$$;

-- ============================================================
-- 1. Phones
-- ============================================================

CREATE TABLE IF NOT EXISTS device_tokens (
  -- Another one with every save, so that "Apple no longer knows this one" never hits a phone that came back.
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  -- The login that saved it (auth.sessions). No foreign key: that table is Supabase's.
  session_id  uuid NOT NULL,
  token       text NOT NULL UNIQUE CHECK (token ~ '^([0-9a-f]{2}){16,255}$'),
  environment text NOT NULL CHECK (environment IN ('sandbox', 'production')),
  app_version text NOT NULL CHECK (app_version ~ '^[0-9A-Za-z.()+ -]{1,40}$'),
  saved_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS device_tokens_user_idx ON device_tokens (user_id);

ALTER TABLE device_tokens ENABLE ROW LEVEL SECURITY;
-- Reading and removing one's own, like push_subscriptions. Saving only through
-- save_device_token: it knows which login is asking.
REVOKE ALL ON device_tokens FROM public, anon, authenticated, service_role;
GRANT SELECT, DELETE ON device_tokens TO authenticated, service_role;
DROP POLICY IF EXISTS "device_tokens_select" ON device_tokens;
CREATE POLICY "device_tokens_select" ON device_tokens FOR SELECT TO authenticated USING (user_id = auth.uid());
DROP POLICY IF EXISTS "device_tokens_delete" ON device_tokens;
CREATE POLICY "device_tokens_delete" ON device_tokens FOR DELETE TO authenticated USING (user_id = auth.uid());

-- The phone now belongs to the caller and to this login, whoever had it before;
-- unless a later login that still exists has it: then this request is an old one.
CREATE OR REPLACE FUNCTION save_device_token(p_token text, p_environment text, p_app_version text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_session uuid := nullif(current_setting('request.jwt.claims', true)::jsonb ->> 'session_id', '')::uuid;
BEGIN
  -- Waits for an account that is being deleted, and makes its deletion wait for this
  PERFORM 1 FROM profiles WHERE id = auth.uid() AND deleted_at IS NULL FOR SHARE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM auth.sessions s WHERE s.id = v_session AND s.user_id = auth.uid()) THEN
    RAISE EXCEPTION 'SIGNED_OUT';
  END IF;

  -- What logins that ended without removing theirs have left
  DELETE FROM device_tokens d
  WHERE d.user_id = auth.uid() AND d.token <> lower(p_token)
    AND NOT EXISTS (SELECT 1 FROM auth.sessions s WHERE s.id = d.session_id);

  INSERT INTO device_tokens (user_id, session_id, token, environment, app_version)
  VALUES (auth.uid(), v_session, lower(p_token), p_environment, p_app_version)
  ON CONFLICT (token) DO UPDATE SET
    id = gen_random_uuid(), user_id = EXCLUDED.user_id, session_id = EXCLUDED.session_id,
    environment = EXCLUDED.environment, app_version = EXCLUDED.app_version, saved_at = now()
  WHERE NOT EXISTS (
    SELECT 1 FROM auth.sessions theirs JOIN auth.sessions mine ON mine.id = v_session
    WHERE theirs.id = device_tokens.session_id AND theirs.created_at > mine.created_at);
  IF NOT FOUND THEN RAISE EXCEPTION 'NEWER_LOGIN'; END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION save_device_token(text, text, text) FROM public, anon, service_role;
GRANT  EXECUTE ON FUNCTION save_device_token(text, text, text) TO authenticated;

-- For signing out. Only what this login saved: one that arrives late does not
-- switch off the login after it. Runs as the caller, who may only remove their own.
CREATE OR REPLACE FUNCTION forget_device_token(p_token text)
RETURNS void LANGUAGE sql
SET search_path = public
AS $$
  DELETE FROM device_tokens
  WHERE token = lower(p_token) AND user_id = auth.uid()
    AND session_id::text = current_setting('request.jwt.claims', true)::jsonb ->> 'session_id';
$$;
REVOKE EXECUTE ON FUNCTION forget_device_token(text) FROM public, anon, service_role;
GRANT  EXECUTE ON FUNCTION forget_device_token(text) TO authenticated;

-- With the account go its phones, whichever version of the website deletes it.
CREATE OR REPLACE FUNCTION drop_devices_of_deleted()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM device_tokens WHERE user_id = NEW.id;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION drop_devices_of_deleted() FROM public, anon, authenticated, service_role;
CREATE OR REPLACE TRIGGER profiles_drop_devices AFTER UPDATE OF deleted_at ON profiles
  FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL)
  EXECUTE FUNCTION drop_devices_of_deleted();

-- ============================================================
-- 2. The provider token: Apple refuses senders that change it more often than
--    every 20 minutes, and tokens older than an hour. All instances of the website
--    use the one that is here.
-- ============================================================

CREATE TABLE IF NOT EXISTS apns_provider_tokens (
  -- A hash of the key and its ids: another key has a token of its own
  signer    text PRIMARY KEY,
  token     text NOT NULL,
  issued_at timestamptz NOT NULL
);
ALTER TABLE apns_provider_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON apns_provider_tokens FROM public, anon, authenticated, service_role;

-- What one round of notices needs: the phones of these people whose login still
-- exists, newest first, and the provider tokens unless it is time for another.
-- p_signers: {environment: signer}; an Apple key is for one environment only, and
-- phones of an environment without a key are left out.
CREATE OR REPLACE FUNCTION apns_outbox(p_user_ids uuid[], p_signers jsonb)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'devices', (
      SELECT coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'user_id', d.user_id, 'token', d.token, 'environment', d.environment)
                                ORDER BY d.saved_at DESC, d.id), '[]')
      FROM device_tokens d JOIN auth.sessions s ON s.id = d.session_id AND s.user_id = d.user_id
      WHERE d.user_id = ANY (p_user_ids) AND p_signers ? d.environment),
    'provider_tokens', (
      SELECT coalesce(jsonb_object_agg(k.key, t.token), '{}')
      FROM jsonb_each_text(p_signers) k JOIN apns_provider_tokens t ON t.signer = k.value
      WHERE t.issued_at > now() - interval '50 minutes'));
$$;
REVOKE EXECUTE ON FUNCTION apns_outbox(uuid[], jsonb) FROM public, anon, authenticated;
GRANT  EXECUTE ON FUNCTION apns_outbox(uuid[], jsonb) TO service_role;

-- Offers a new provider token and returns the one to use: this one, or the one
-- somebody else was quicker with. NULL when its time is not the time here.
CREATE OR REPLACE FUNCTION share_provider_token(p_signer text, p_token text, p_issued_at timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF abs(extract(epoch FROM clock_timestamp() - p_issued_at)) < 60 THEN
    INSERT INTO apns_provider_tokens AS t (signer, token, issued_at) VALUES (p_signer, p_token, p_issued_at)
    ON CONFLICT (signer) DO UPDATE SET token = EXCLUDED.token, issued_at = EXCLUDED.issued_at
      WHERE t.issued_at <= now() - interval '50 minutes';
    DELETE FROM apns_provider_tokens WHERE signer <> p_signer AND issued_at < now() - interval '1 day';
    -- Now and then: phones of logins that ended elsewhere. Nothing goes to them already.
    DELETE FROM device_tokens d
    WHERE d.saved_at < now() - interval '1 day' AND NOT EXISTS (SELECT 1 FROM auth.sessions s WHERE s.id = d.session_id);
  END IF;
  RETURN (SELECT token FROM apns_provider_tokens WHERE signer = p_signer AND issued_at > now() - interval '50 minutes');
END;
$$;
REVOKE EXECUTE ON FUNCTION share_provider_token(text, text, timestamptz) FROM public, anon, authenticated;
GRANT  EXECUTE ON FUNCTION share_provider_token(text, text, timestamptz) TO service_role;

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
