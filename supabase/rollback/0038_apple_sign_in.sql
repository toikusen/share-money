-- Undoes 0038. Order: switch Apple off in the Supabase dashboard, put the previous website
-- back, then this; 0037 and older only after this.
-- From then on somebody new without a name is shown with their email address again: with
-- Apple still on, that is everybody new. And the previous website deletes accounts without
-- asking Apple: who used it has to remove the app on their iPhone themselves.
-- Names given in the meantime stay.
--
-- These stay, out of reach of everybody who is signed in:
--   apple_grants            without it nobody's Apple authorization can be revoked any more
--   apple_sign_ins          when they last signed in, written by a trigger on auth.identities:
--                           without it a grant that is too old would pass for the newest
--   only_google_or_apple()  while it is chosen in the dashboard (Authentication > Hooks),
--                           nobody could sign up without it
-- To remove them as well: switch the hook off in the dashboard first, then
--   DROP FUNCTION only_google_or_apple(jsonb); DROP TABLE apple_grants;
--   DROP TRIGGER on_apple_sign_in ON auth.identities; DROP FUNCTION note_apple_sign_in(); DROP TABLE apple_sign_ins;
SET lock_timeout = '5s';

-- As in 0031
CREATE OR REPLACE FUNCTION handle_new_user()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  INSERT INTO public.profiles (id, display_name)
  VALUES (new.id, COALESCE(new.raw_user_meta_data->>'name', new.email))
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

DROP FUNCTION IF EXISTS apple_grants_of(uuid);
DROP FUNCTION IF EXISTS save_apple_grant(uuid, text, text, text);
DROP FUNCTION IF EXISTS name_new_member(uuid, text);
DROP FUNCTION IF EXISTS usable_name(text);
DROP FUNCTION IF EXISTS new_member_name(uuid);

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
