-- supabase/migrations/0031_member_avatars.sql
-- SHARE-AVATAR-1: members can have a photo: the one from their Google account
-- (default), one they upload, or none (letter avatar). The trip creator can
-- add a photo for a 臨時成員. Only people who share a trip can see any of it.
-- Design: docs/design/SHARE-AVATAR-1-member-photos.md
--
-- New:     member_avatars, set_avatar, get_my_avatar, get_trip_avatars,
--          get_avatar_image, and internal helpers.
-- Changed: handle_new_user puts the Google photo in member_avatars. Existing
--          profiles.avatar_url values MOVE there, word for word: every signed-in
--          user can read that column (profiles_select) and its owner could put
--          any address in it. It stays, but only NULL is accepted from now on.
-- The web app from before this migration never showed avatar_url and only ever
-- sets it to NULL, so it keeps working. Works with or without 0030.
-- Run it statement by statement, NOT in one transaction (no psql -1, no SQL
-- editor): the new handle_new_user has to be live before the move, or someone
-- signing up at that moment gets an error.
--   psql -v ON_ERROR_STOP=1 -f supabase/migrations/0031_member_avatars.sql
-- Nothing is moved until the last statement, which moves all or nothing. If it
-- stops anywhere, run it again or run the rollback; both work from every step.
-- Rollback: supabase/rollback/0031_member_avatars.sql

-- ============================================================
-- Checks. Both answer NULL for "no" and for "can't tell".
-- ============================================================

-- The URL if it is a Google account photo. Only the lh3-lh6 hosts: other
-- googleusercontent.com subdomains serve content anyone can publish.
CREATE OR REPLACE FUNCTION google_photo_url(p_url text)
RETURNS text LANGUAGE sql IMMUTABLE
AS $$
  SELECT p_url WHERE char_length(p_url) <= 2048
    AND p_url ~ '^https://lh[3-6]\.googleusercontent\.com/[A-Za-z0-9_=/.~%?&+:,-]+$';
$$;
REVOKE EXECUTE ON FUNCTION google_photo_url(text) FROM public, anon, authenticated, service_role;

-- The MIME type if the bytes are a complete 256x256 JPEG, PNG or WebP. The
-- app always sends that size; checking it here stops a small file that
-- unpacks to a huge picture, since set_avatar can be called without the app.
CREATE OR REPLACE FUNCTION avatar_image_type(p_image bytea)
RETURNS text LANGUAGE plpgsql IMMUTABLE
AS $$
DECLARE
  v_len    int := octet_length(p_image);
  v_pos    int := 2;
  v_marker int;
  v_width  int;
  v_height int;
  v_type   text;
BEGIN
  IF substring(p_image FROM 1 FOR 16) = '\x89504e470d0a1a0a0000000d49484452'::bytea THEN
    IF substring(p_image FROM v_len - 11) <> '\x0000000049454e44ae426082'::bytea THEN RETURN NULL; END IF;
    v_type := 'image/png';
    IF get_byte(p_image, 16) <> 0 OR get_byte(p_image, 17) <> 0
       OR get_byte(p_image, 20) <> 0 OR get_byte(p_image, 21) <> 0 THEN RETURN NULL; END IF;
    v_width  := get_byte(p_image, 18) * 256 + get_byte(p_image, 19);
    v_height := get_byte(p_image, 22) * 256 + get_byte(p_image, 23);

  ELSIF substring(p_image FROM 1 FOR 3) = '\xffd8ff'::bytea THEN
    IF substring(p_image FROM v_len - 1) <> '\xffd9'::bytea THEN RETURN NULL; END IF;
    v_type := 'image/jpeg';
    -- Walk the segments up to the pixel data; the size is in the SOF one.
    LOOP
      IF get_byte(p_image, v_pos) <> 255 THEN RETURN NULL; END IF;
      v_marker := get_byte(p_image, v_pos + 1);
      IF v_marker = 255 THEN v_pos := v_pos + 1; CONTINUE; END IF;  -- padding
      EXIT WHEN v_marker = 218;  -- SOS
      IF v_marker BETWEEN 192 AND 207 AND v_marker NOT IN (196, 200, 204) THEN
        IF v_width IS NOT NULL THEN RETURN NULL; END IF;
        v_height := get_byte(p_image, v_pos + 5) * 256 + get_byte(p_image, v_pos + 6);
        v_width  := get_byte(p_image, v_pos + 7) * 256 + get_byte(p_image, v_pos + 8);
      ELSIF v_marker < 192 OR v_marker BETWEEN 208 AND 217 THEN RETURN NULL;
      END IF;
      v_pos := v_pos + 2 + get_byte(p_image, v_pos + 2) * 256 + get_byte(p_image, v_pos + 3);
    END LOOP;

  ELSIF substring(p_image FROM 1 FOR 4) = 'RIFF'::bytea AND substring(p_image FROM 9 FOR 4) = 'WEBP'::bytea THEN
    IF get_byte(p_image, 4) + get_byte(p_image, 5) * 256 + get_byte(p_image, 6) * 65536 + 8 <> v_len
       OR get_byte(p_image, 7) <> 0 THEN RETURN NULL; END IF;
    v_type := 'image/webp';
    CASE convert_from(substring(p_image FROM 13 FOR 4), 'LATIN1')
      WHEN 'VP8 ' THEN
        IF substring(p_image FROM 24 FOR 3) <> '\x9d012a'::bytea THEN RETURN NULL; END IF;
        v_width  := (get_byte(p_image, 26) + get_byte(p_image, 27) * 256) & 16383;
        v_height := (get_byte(p_image, 28) + get_byte(p_image, 29) * 256) & 16383;
      WHEN 'VP8L' THEN
        IF get_byte(p_image, 20) <> 47 THEN RETURN NULL; END IF;
        v_width  := ((get_byte(p_image, 21) + get_byte(p_image, 22) * 256) & 16383) + 1;
        v_height := (((get_byte(p_image, 22) >> 6) + get_byte(p_image, 23) * 4 + get_byte(p_image, 24) * 1024) & 16383) + 1;
      WHEN 'VP8X' THEN
        IF get_byte(p_image, 20) & 2 <> 0 THEN RETURN NULL; END IF;  -- animated
        v_width  := get_byte(p_image, 24) + get_byte(p_image, 25) * 256 + get_byte(p_image, 26) * 65536 + 1;
        v_height := get_byte(p_image, 27) + get_byte(p_image, 28) * 256 + get_byte(p_image, 29) * 65536 + 1;
      ELSE RETURN NULL;
    END CASE;
  END IF;

  IF v_width = 256 AND v_height = 256 THEN RETURN v_type; END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;  -- ran off the end: cut short or nonsense
END;
$$;
REVOKE EXECUTE ON FUNCTION avatar_image_type(bytea) FROM public, anon, authenticated, service_role;

-- The same picture without what cameras and apps attach to it (Exif with the
-- place, XMP, comments, previews, colour profiles). Copies only the parts needed
-- to draw it and stops at the end of the picture. The app sends none of this,
-- but set_avatar can be called without the app. NULL when it can't be read.
CREATE OR REPLACE FUNCTION strip_image_metadata(p_image bytea)
RETURNS bytea LANGUAGE plpgsql IMMUTABLE
AS $$
DECLARE
  v_len    int := octet_length(p_image);
  v_pos    int;    -- counted from 0, like get_byte
  v_next   int;
  v_marker int;
  v_chunk  text;
  v_drawn  boolean := false;  -- has pixel data, not just headers
  v_jfif   boolean := false;
  v_out    bytea;
BEGIN
  IF substring(p_image FROM 1 FOR 8) = '\x89504e470d0a1a0a'::bytea THEN
    -- length, name, data, checksum
    v_out := substring(p_image FROM 1 FOR 8); v_pos := 8;
    LOOP
      v_chunk := convert_from(substring(p_image FROM v_pos + 5 FOR 4), 'LATIN1');
      IF get_byte(p_image, v_pos) <> 0 THEN RETURN NULL; END IF;
      v_next := v_pos + 12 + get_byte(p_image, v_pos + 1) * 65536 + get_byte(p_image, v_pos + 2) * 256 + get_byte(p_image, v_pos + 3);
      IF v_next > v_len THEN RETURN NULL; END IF;
      IF v_chunk IN ('IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND') THEN
        v_out := v_out || substring(p_image FROM v_pos + 1 FOR v_next - v_pos);
      END IF;
      v_drawn := v_drawn OR v_chunk = 'IDAT';
      IF v_chunk = 'IEND' THEN RETURN CASE WHEN v_drawn THEN v_out END; END IF;
      v_pos := v_next;
    END LOOP;

  ELSIF substring(p_image FROM 1 FOR 2) = '\xffd8'::bytea THEN
    v_out := '\xffd8'::bytea; v_pos := 2;
    LOOP
      IF get_byte(p_image, v_pos) <> 255 THEN RETURN NULL; END IF;
      v_marker := get_byte(p_image, v_pos + 1);
      IF v_marker = 255 THEN v_pos := v_pos + 1; CONTINUE; END IF;  -- padding
      IF v_marker = 217 THEN RETURN v_out || '\xffd9'::bytea; END IF;  -- end of picture
      IF v_marker < 192 OR v_marker BETWEEN 208 AND 216 THEN RETURN NULL; END IF;
      v_next := v_pos + 2 + get_byte(p_image, v_pos + 2) * 256 + get_byte(p_image, v_pos + 3);
      IF v_next < v_pos + 4 OR v_next > v_len THEN RETURN NULL; END IF;
      IF v_marker = 218 THEN
        -- pixel data follows, up to the next marker that is not part of it
        WHILE get_byte(p_image, v_next) <> 255
              OR get_byte(p_image, v_next + 1) = 0 OR get_byte(p_image, v_next + 1) BETWEEN 208 AND 215 LOOP
          v_next := v_next + 1;
        END LOOP;
      END IF;
      -- Keep frames, tables and scans. Of the rest only the standard part of two:
      -- the first JFIF header without its thumbnail, and Adobe's, which says how
      -- the colours are stored (without it CMYK comes out inverted).
      IF v_marker BETWEEN 192 AND 207 AND v_marker <> 200 OR v_marker BETWEEN 218 AND 221 THEN
        v_out := v_out || substring(p_image FROM v_pos + 1 FOR v_next - v_pos);
      ELSIF v_marker = 224 AND NOT v_jfif AND v_next - v_pos >= 18
            AND substring(p_image FROM v_pos + 5 FOR 5) = '\x4a46494600'::bytea THEN
        v_out := v_out || '\xffe00010'::bytea || substring(p_image FROM v_pos + 5 FOR 12) || '\x0000'::bytea;
        v_jfif := true;
      ELSIF v_marker = 238 AND v_next - v_pos >= 16 AND substring(p_image FROM v_pos + 5 FOR 5) = 'Adobe'::bytea THEN
        v_out := v_out || '\xffee000e'::bytea || substring(p_image FROM v_pos + 5 FOR 12);
      END IF;
      v_pos := v_next;
    END LOOP;

  ELSIF substring(p_image FROM 1 FOR 4) = 'RIFF'::bytea AND substring(p_image FROM 9 FOR 4) = 'WEBP'::bytea THEN
    -- name, length, data, padded to an even length
    v_next := 8 + get_byte(p_image, 4) + get_byte(p_image, 5) * 256 + get_byte(p_image, 6) * 65536;
    IF get_byte(p_image, 7) <> 0 OR v_next > v_len THEN RETURN NULL; END IF;  -- cut short
    v_len := v_next; v_out := ''; v_pos := 12;
    WHILE v_pos < v_len LOOP
      v_chunk := convert_from(substring(p_image FROM v_pos + 1 FOR 4), 'LATIN1');
      IF get_byte(p_image, v_pos + 7) <> 0 THEN RETURN NULL; END IF;
      v_next := get_byte(p_image, v_pos + 4) + get_byte(p_image, v_pos + 5) * 256 + get_byte(p_image, v_pos + 6) * 65536;
      v_next := v_pos + 8 + v_next + v_next % 2;
      IF v_next > v_len THEN RETURN NULL; END IF;
      IF v_chunk IN ('VP8 ', 'VP8L', 'VP8X', 'ALPH') THEN
        v_out := v_out || substring(p_image FROM v_pos + 1 FOR v_next - v_pos);
        v_drawn := v_drawn OR v_chunk IN ('VP8 ', 'VP8L');
        -- VP8X lists what follows: keep "transparent" and "animated" (refused later)
        IF v_chunk = 'VP8X' THEN
          v_out := set_byte(v_out, octet_length(v_out) - v_next + v_pos + 8, get_byte(p_image, v_pos + 8) & 18);
        END IF;
      END IF;
      v_pos := v_next;
    END LOOP;
    IF NOT v_drawn THEN RETURN NULL; END IF;
    v_len := octet_length(v_out) + 4;
    RETURN 'RIFF'::bytea || set_byte(set_byte(set_byte('\x00000000'::bytea, 0, v_len & 255), 1, (v_len >> 8) & 255), 2, v_len >> 16)
      || 'WEBP'::bytea || v_out;
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;  -- ran off the end
END;
$$;
REVOKE EXECUTE ON FUNCTION strip_image_metadata(bytea) FROM public, anon, authenticated, service_role;

-- ============================================================
-- SCHEMA
-- ============================================================

-- No row = no photo known: letter avatar.
CREATE TABLE IF NOT EXISTS member_avatars (
  user_id    uuid PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  mode       text NOT NULL DEFAULT 'google' CHECK (mode IN ('google', 'upload', 'text')),
  -- What sign-up gave us, unchecked. Only the rollback reads it; no function returns it.
  original_url text,
  google_url text GENERATED ALWAYS AS (google_photo_url(original_url)) STORED,
  image      bytea CHECK (octet_length(image) <= 102400),
  mime       text GENERATED ALWAYS AS (avatar_image_type(image)) STORED,
  -- New for every upload, and part of the image's address.
  version    uuid,
  -- An uploaded photo exists only while it is the one shown.
  CONSTRAINT member_avatars_upload_check CHECK (
    CASE mode WHEN 'upload' THEN image IS NOT NULL AND mime IS NOT NULL AND version IS NOT NULL
              ELSE image IS NULL AND version IS NULL END)
);

-- RPC-only: RLS without a policy, and no grants. Not in the realtime publication.
ALTER TABLE member_avatars ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON member_avatars FROM public, anon, authenticated, service_role;

-- ============================================================
-- Google photos: store new ones here. The existing ones move at the very end.
-- ============================================================

-- Runs on sign-up only, so signing in again never brings a photo back.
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

-- ============================================================
-- A photo goes away with what it belongs to, whichever function does it:
--   account deleted            deleted_at is set
--   臨時成員 bound or merged    offline_trip_id is cleared (its photo is not
--                              handed over, and an undo starts with letters)
--   trip deleted               offline_trip_id is cleared by the FK
-- Deleting the profile row (臨時成員 removed) cascades.
-- ============================================================

CREATE OR REPLACE FUNCTION drop_avatar()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM member_avatars WHERE user_id = NEW.id;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION drop_avatar() FROM public, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS profiles_drop_avatar ON profiles;
CREATE TRIGGER profiles_drop_avatar
  AFTER UPDATE OF deleted_at, offline_trip_id ON profiles
  FOR EACH ROW
  WHEN ((NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL)
        OR NEW.offline_trip_id IS DISTINCT FROM OLD.offline_trip_id)
  EXECUTE FUNCTION drop_avatar();

-- ============================================================
-- set_avatar — your own, or a 臨時成員's if you created its trip.
-- p_mode: 'google' | 'text' | 'upload' (p_image = base64 of the file).
-- Every refusal is NOT_ALLOWED, whether or not the person exists.
-- ============================================================

CREATE OR REPLACE FUNCTION set_avatar(p_user_id uuid, p_mode text, p_image text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_image bytea;
BEGIN
  -- Lock first, then check: a bind, a removal or an account deletion that is
  -- under way either waits and drops this photo, or is seen here. All of them
  -- update or delete this row; no trip lock (0029) is needed, nothing here
  -- writes the ledger.
  PERFORM 1 FROM profiles WHERE id = p_user_id FOR SHARE;

  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM profiles p
    WHERE p.id = p_user_id AND p.deleted_at IS NULL
      AND ((p.id = auth.uid() AND p.offline_trip_id IS NULL)
           OR EXISTS (SELECT 1 FROM trips t
                      JOIN trip_members me ON me.trip_id = t.id AND me.user_id = auth.uid()
                      JOIN profiles c ON c.id = me.user_id AND c.deleted_at IS NULL
                      WHERE t.id = p.offline_trip_id AND t.created_by = auth.uid()))
  ) THEN RAISE EXCEPTION 'NOT_ALLOWED'; END IF;

  IF p_mode = 'upload' THEN
    -- 102400 bytes are 136536 base64 characters, plus line breaks.
    IF length(p_image) > 140000 THEN RAISE EXCEPTION 'IMAGE_TOO_LARGE'; END IF;
    BEGIN
      v_image := decode(p_image, 'base64');
    EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'INVALID_IMAGE';
    END;
    IF octet_length(v_image) > 102400 THEN RAISE EXCEPTION 'IMAGE_TOO_LARGE'; END IF;
    v_image := strip_image_metadata(v_image);
    IF avatar_image_type(v_image) IS NULL THEN RAISE EXCEPTION 'INVALID_IMAGE'; END IF;
  ELSIF p_mode = 'google' THEN
    IF NOT EXISTS (SELECT 1 FROM member_avatars a WHERE a.user_id = p_user_id AND a.google_url IS NOT NULL) THEN
      RAISE EXCEPTION 'NO_GOOGLE_PHOTO';
    END IF;
  ELSIF p_mode IS DISTINCT FROM 'text' THEN
    RAISE EXCEPTION 'INVALID_MODE';
  END IF;

  INSERT INTO member_avatars AS a (user_id, mode, image, version)
  VALUES (p_user_id, p_mode, v_image, CASE p_mode WHEN 'upload' THEN gen_random_uuid() END)
  ON CONFLICT (user_id) DO UPDATE
    SET mode = EXCLUDED.mode, image = EXCLUDED.image, version = EXCLUDED.version;
END;
$$;
REVOKE EXECUTE ON FUNCTION set_avatar(uuid, text, text) FROM public, anon;
GRANT  EXECUTE ON FUNCTION set_avatar(uuid, text, text) TO authenticated;

-- ============================================================
-- Reads. Only get_avatar_image returns the picture itself.
-- ============================================================

-- For the settings page. No row = nothing set and no Google photo.
CREATE OR REPLACE FUNCTION get_my_avatar()
RETURNS TABLE (mode text, google_url text, version uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT a.mode, a.google_url, a.version FROM member_avatars a WHERE a.user_id = auth.uid();
$$;
REVOKE EXECUTE ON FUNCTION get_my_avatar() FROM public, anon;
GRANT  EXECUTE ON FUNCTION get_my_avatar() TO authenticated;

-- Members with a photo, and where it is: exactly one of the two is set.
CREATE OR REPLACE FUNCTION get_trip_avatars(p_trip_id uuid)
RETURNS TABLE (user_id uuid, google_url text, version uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;
  RETURN QUERY
  SELECT a.user_id, CASE a.mode WHEN 'google' THEN a.google_url END, a.version
  FROM trip_members tm JOIN member_avatars a ON a.user_id = tm.user_id
  WHERE tm.trip_id = p_trip_id
    AND (a.mode = 'upload' OR (a.mode = 'google' AND a.google_url IS NOT NULL));
END;
$$;
REVOKE EXECUTE ON FUNCTION get_trip_avatars(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION get_trip_avatars(uuid) TO authenticated;

-- One uploaded photo as base64, for yourself and people you share a trip with.
-- No row for everything else: not yours to see, no such person, no photo, or
-- an address that has been replaced.
CREATE OR REPLACE FUNCTION get_avatar_image(p_user_id uuid, p_version uuid)
RETURNS TABLE (mime text, image text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT a.mime, encode(a.image, 'base64') FROM member_avatars a
  WHERE a.user_id = p_user_id AND a.version = p_version
    AND (a.user_id = auth.uid()
         OR EXISTS (SELECT 1 FROM trip_members me JOIN trip_members them ON them.trip_id = me.trip_id
                    WHERE me.user_id = auth.uid() AND them.user_id = a.user_id));
$$;
REVOKE EXECUTE ON FUNCTION get_avatar_image(uuid, uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION get_avatar_image(uuid, uuid) TO authenticated;

-- ============================================================
-- LAST STEP: move the existing addresses.
-- ============================================================

-- One statement, so it moves everything or nothing. The lock waits for sign-ups
-- that are still using the old function and keeps owners from editing meanwhile.
DO $$
BEGIN
  LOCK TABLE profiles IN SHARE ROW EXCLUSIVE MODE;
  INSERT INTO member_avatars (user_id, mode, original_url)
  SELECT id, CASE WHEN deleted_at IS NULL THEN 'google' ELSE 'text' END, avatar_url
  FROM profiles WHERE avatar_url IS NOT NULL
  -- someone already picked a photo or letters: keep that, add only the address
  ON CONFLICT (user_id) DO UPDATE SET original_url = EXCLUDED.original_url;
  UPDATE profiles SET avatar_url = NULL WHERE avatar_url IS NOT NULL;
  ALTER TABLE profiles DROP CONSTRAINT IF EXISTS profiles_avatar_url_moved;
  ALTER TABLE profiles ADD CONSTRAINT profiles_avatar_url_moved CHECK (avatar_url IS NULL);
END;
$$;
