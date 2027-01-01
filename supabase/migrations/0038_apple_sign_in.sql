-- 0038: signing in with Apple. Names that are not email addresses, what is needed to
-- revoke Apple's authorization when an account is deleted, and who may sign up.
--
-- Goes live before the website and the app. The website of before works as it did:
-- it only sees another name for somebody new who has none. Needs 0031. Safe to re-run.
-- Names that are an email address already stay: supabase/scripts/count_email_names.sql counts them.
-- Order: this, the website, and only then Apple (and the hook) in the Supabase dashboard.
--   psql -v ON_ERROR_STOP=1 -1 -f supabase/migrations/0038_apple_sign_in.sql
-- Rollback: supabase/rollback/0038_apple_sign_in.sql, after Apple is switched off there and the website is back.

-- The foreign key needs auth.users for a moment: rather fail than queue up everybody who signs in.
SET lock_timeout = '5s';

-- ============================================================
-- 1. Names: everybody in the ledger sees them, so never an email address
-- ============================================================

-- Four characters of the id: two people without a name in one ledger must not look the same.
CREATE OR REPLACE FUNCTION new_member_name(p_user_id uuid)
RETURNS text LANGUAGE sql IMMUTABLE
SET search_path = public
AS $$ SELECT '新成員 ' || left(p_user_id::text, 4) $$;

-- The name as it may be shown, or NULL when there is none: empty, or with an address in it.
CREATE OR REPLACE FUNCTION usable_name(p_name text)
RETURNS text LANGUAGE sql IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE WHEN p_name !~ '[^[:space:]@]@[^[:space:]@]+\.[^[:space:]@]'
    THEN nullif(regexp_replace(left(regexp_replace(p_name, '^[[:space:]]+', ''), 50), '[[:space:]]+$', ''), '') END
$$;
REVOKE EXECUTE ON FUNCTION new_member_name(uuid), usable_name(text) FROM public, anon, authenticated, service_role;

-- Runs on sign-up only, so signing in again never brings a name or a photo back.
CREATE OR REPLACE FUNCTION handle_new_user()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.profiles (id, display_name)
  VALUES (new.id, COALESCE(usable_name(new.raw_user_meta_data->>'name'), new_member_name(new.id)))
  ON CONFLICT (id) DO NOTHING;
  -- A photo is not worth losing a sign-up over.
  BEGIN
    INSERT INTO public.member_avatars (user_id, original_url)
    SELECT new.id, new.raw_user_meta_data->>'avatar_url'
    WHERE new.raw_user_meta_data->>'avatar_url' IS NOT NULL
    ON CONFLICT (user_id) DO NOTHING;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sign-up without a photo: %', SQLSTATE;
  END;
  RETURN new;
END;
$$;

-- Apple tells the name to the app, once, and not to Auth: by then the account exists.
-- Only for somebody who still has the name from above, never over one they chose.
CREATE OR REPLACE FUNCTION name_new_member(p_user_id uuid, p_name text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE profiles SET display_name = usable_name(p_name)
  WHERE id = p_user_id AND display_name = new_member_name(id) AND deleted_at IS NULL AND usable_name(p_name) IS NOT NULL;
  RETURN FOUND;
END;
$$;
REVOKE EXECUTE ON FUNCTION name_new_member(uuid, text) FROM public, anon, authenticated;
GRANT  EXECUTE ON FUNCTION name_new_member(uuid, text) TO service_role;

-- ============================================================
-- 2. What Apple wants back when an account is deleted
-- ============================================================

CREATE TABLE IF NOT EXISTS apple_grants (
  -- Apple's id for the person, and the app or website that they signed in to
  sub       text NOT NULL CHECK (sub <> ''),
  client_id text NOT NULL CHECK (client_id <> ''),
  -- auth.users, not profiles: that row outlives the account. This one goes in the same
  -- moment as the login, so a deletion that stopped halfway can still be finished.
  user_id   uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- The refresh token, encrypted by the website (lib/apple.ts). The CHECK keeps a plain one out.
  sealed    text NOT NULL CHECK (sealed ~ '^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{24,}$'),
  saved_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (sub, client_id)
);
CREATE INDEX IF NOT EXISTS apple_grants_user_idx ON apple_grants (user_id);

-- Nobody who is signed in can see it: RLS without a policy, and no grants. Not in the realtime publication.
ALTER TABLE apple_grants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON apple_grants FROM public, anon, authenticated, service_role;
GRANT SELECT ON apple_grants TO service_role;

-- Keeps the newest one. The website has asked Apple and Auth whose it is.
CREATE OR REPLACE FUNCTION save_apple_grant(p_user_id uuid, p_sub text, p_client_id text, p_sealed text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Waits for an account that is being deleted, and makes its deletion wait for this
  PERFORM 1 FROM profiles WHERE id = p_user_id AND deleted_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'SIGNED_OUT'; END IF;

  INSERT INTO apple_grants (sub, client_id, user_id, sealed) VALUES (p_sub, p_client_id, p_user_id, p_sealed)
  ON CONFLICT (sub, client_id) DO UPDATE SET user_id = EXCLUDED.user_id, sealed = EXCLUDED.sealed, saved_at = clock_timestamp();
END;
$$;
REVOKE EXECUTE ON FUNCTION save_apple_grant(uuid, text, text, text) FROM public, anon, authenticated;
GRANT  EXECUTE ON FUNCTION save_apple_grant(uuid, text, text, text) TO service_role;

-- When each Apple account last signed in here. Apple also answers 200 for a token that was no
-- longer good, so one from before the last sign-in says nothing about that sign-in, and
-- keeping the newer one may have failed or never have been asked for (the app was closed).
-- Auth's own last_sign_in_at does not move when the app signs in with a token from Apple.
CREATE TABLE IF NOT EXISTS apple_sign_ins (
  sub          text PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  signed_in_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS apple_sign_ins_user_idx ON apple_sign_ins (user_id);
ALTER TABLE apple_sign_ins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON apple_sign_ins FROM public, anon, authenticated, service_role;

-- Auth writes the identity on signing up, on linking and on every later sign-in.
CREATE OR REPLACE FUNCTION note_apple_sign_in()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO apple_sign_ins (sub, user_id, signed_in_at) VALUES (new.provider_id, new.user_id, clock_timestamp())
  ON CONFLICT (sub) DO UPDATE SET user_id = EXCLUDED.user_id, signed_in_at = EXCLUDED.signed_in_at;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION note_apple_sign_in() FROM public, anon, authenticated, service_role;
CREATE OR REPLACE TRIGGER on_apple_sign_in AFTER INSERT OR UPDATE ON auth.identities
  FOR EACH ROW WHEN (new.provider = 'apple') EXECUTE FUNCTION note_apple_sign_in();

-- Every Apple account of somebody, with what is kept for it. `latest`: kept after its last sign-in;
-- also false when nobody knows when that was.
CREATE OR REPLACE FUNCTION apple_grants_of(p_user_id uuid)
RETURNS TABLE (sub text, client_id text, sealed text, latest boolean, signed_in_at timestamptz) LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT sub, g.client_id, g.sealed, coalesce(g.saved_at > s.signed_in_at, false), s.signed_in_at
  FROM (SELECT * FROM apple_grants WHERE user_id = p_user_id) g
  FULL JOIN (SELECT * FROM apple_sign_ins WHERE user_id = p_user_id) s USING (sub)
$$;
REVOKE EXECUTE ON FUNCTION apple_grants_of(uuid) FROM public, anon, authenticated;
GRANT  EXECUTE ON FUNCTION apple_grants_of(uuid) TO service_role;

-- ============================================================
-- 3. Who may sign up: Supabase's "Before User Created" hook
-- ============================================================

-- Does nothing until it is chosen in the dashboard (Authentication > Hooks). Accounts that are
-- created in the dashboard do not pass here; "Send invitation" does, and is refused. Anything but these two is refused, also when it is missing.
CREATE OR REPLACE FUNCTION only_google_or_apple(event jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE WHEN event #>> '{user,app_metadata,provider}' IN ('google', 'apple') THEN '{}'::jsonb
    ELSE jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', '這裡不能用信箱註冊，請用 Google 或 Apple 登入。')) END
$$;
REVOKE EXECUTE ON FUNCTION only_google_or_apple(jsonb) FROM public, anon, authenticated, service_role;
GRANT  USAGE ON SCHEMA public TO supabase_auth_admin;
GRANT  EXECUTE ON FUNCTION only_google_or_apple(jsonb) TO supabase_auth_admin;

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
