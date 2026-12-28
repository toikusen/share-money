-- supabase/rollback/0031_member_avatars.sql
-- Undo migration 0031. NOT a migration; revert the web app first, then run by
-- hand, in one transaction:
--   psql -v ON_ERROR_STOP=1 -1 -f supabase/rollback/0031_member_avatars.sql
--
-- Every profiles.avatar_url gets back exactly what it held (or what sign-up
-- would have put there since). Accounts deleted meanwhile have no row left to
-- restore from, so theirs stays NULL. LOST: uploaded photos, and who had chosen
-- letters. To keep them, dump member_avatars first.
-- handle_new_user is copied verbatim from 0001.

-- Also undoes a 0031 that stopped halfway, whatever it got to.
DO $$
BEGIN
  IF to_regclass('public.member_avatars') IS NOT NULL THEN
    LOCK TABLE profiles, member_avatars IN SHARE ROW EXCLUSIVE MODE;
    ALTER TABLE profiles DROP CONSTRAINT IF EXISTS profiles_avatar_url_moved;
    UPDATE profiles p SET avatar_url = a.original_url
    FROM member_avatars a WHERE a.user_id = p.id AND a.original_url IS NOT NULL;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION handle_new_user()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  INSERT INTO public.profiles (id, display_name, avatar_url)
  VALUES (
    new.id,
    COALESCE(new.raw_user_meta_data->>'name', new.email),
    new.raw_user_meta_data->>'avatar_url'
  )
  ON CONFLICT (id) DO NOTHING;
  RETURN new;
END;
$$;

DROP TRIGGER IF EXISTS profiles_drop_avatar ON profiles;
DROP FUNCTION IF EXISTS drop_avatar();
DROP FUNCTION IF EXISTS get_avatar_image(uuid, uuid);
DROP FUNCTION IF EXISTS get_trip_avatars(uuid);
DROP FUNCTION IF EXISTS get_my_avatar();
DROP FUNCTION IF EXISTS set_avatar(uuid, text, text);
DROP TABLE IF EXISTS member_avatars;
DROP FUNCTION IF EXISTS strip_image_metadata(bytea);
DROP FUNCTION IF EXISTS avatar_image_type(bytea);
DROP FUNCTION IF EXISTS google_photo_url(text);
