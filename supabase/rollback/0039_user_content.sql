-- Undoes 0039. Put the previous website back first; 0038 and older only after this.
-- Nothing is refused from then on, and nobody can report anything. Texts stay as they are.
-- The reports stay, out of reach of everybody who is signed in. To remove them as well:
--   DROP TABLE report_requests, report_snapshots, reports;
SET lock_timeout = '5s';

DROP TRIGGER IF EXISTS profiles_refuse_name ON profiles;
DROP TRIGGER IF EXISTS trips_refuse_name ON trips;
DROP TRIGGER IF EXISTS expenses_refuse_title ON expenses;
DROP TRIGGER IF EXISTS expenses_refuse_note ON expenses;

-- As in 0038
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

DROP FUNCTION IF EXISTS refuse_objectionable();
DROP FUNCTION IF EXISTS is_objectionable(text);
DROP TABLE IF EXISTS blocked_words;
DROP FUNCTION IF EXISTS plain_text(text);
DROP FUNCTION IF EXISTS send_report(uuid, text, uuid, uuid);
DROP FUNCTION IF EXISTS report_content(text, uuid, uuid);
DROP FUNCTION IF EXISTS reports_waiting();
DROP FUNCTION IF EXISTS drop_old_snapshots();

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
