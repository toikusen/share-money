-- SHARE-AVATAR-1 smoke test: who can see and change whose photo, what counts as
-- an image, and when a photo goes away.
-- Run ONLY against a local/dev database, never prod (wrapped in BEGIN..ROLLBACK).
--   supabase/tests/run_local.sh avatar_smoke
-- Expected output: NOTICE "avatar smoke: ALL PASS" and ROLLBACK.
-- The move of existing URLs and the rollback are in avatar_migration.sh.
BEGIN;
\ir avatar_images.sql

-- ---------- helpers ----------
CREATE FUNCTION pg_temp.eq(what text, got anyelement, want anyelement) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF got IS DISTINCT FROM want THEN RAISE EXCEPTION 'FAIL %: got %, want %', what, got, want; END IF; END $$;
-- a = creator, b = member, c = shares no trip, d = joins later, z = no session
CREATE FUNCTION pg_temp.k(who text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT (rpad(to_hex(ascii(who)), 8, '0') || '-0000-4000-8000-000000000001')::uuid $$;
CREATE FUNCTION pg_temp.act(who text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', CASE who WHEN 'z' THEN '{}' ELSE format('{"sub":"%s"}', pg_temp.k(who)) END, true) $$;
CREATE FUNCTION pg_temp.b64(n text) RETURNS text LANGUAGE sql AS $$ SELECT b64 FROM pg_temp.img WHERE name = n $$;
-- Runs a statement as `who` through the authenticated role; returns the error or 'ok'.
CREATE FUNCTION pg_temp.try(who text, stmt text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.act(who);
  SET LOCAL ROLE authenticated;
  EXECUTE stmt;
  RESET ROLE;
  RETURN 'ok';
EXCEPTION WHEN OTHERS THEN RESET ROLE; RETURN SQLERRM; END $$;
CREATE FUNCTION pg_temp.put(who text, target uuid, mode text, image text DEFAULT NULL) RETURNS text LANGUAGE sql AS $$
  SELECT pg_temp.try(who, format('SELECT set_avatar(%L, %L, %L)', target, mode, image)) $$;
-- What `who` sees of `target` in the trip list: google / upload / letters / the error.
CREATE FUNCTION pg_temp.sees(who text, target uuid, trip uuid) RETURNS text LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  PERFORM pg_temp.act(who);
  SELECT * INTO r FROM get_trip_avatars(trip) WHERE user_id = target;
  RETURN CASE WHEN r.user_id IS NULL THEN 'letters' WHEN r.google_url IS NOT NULL AND r.version IS NULL THEN 'google'
              WHEN r.version IS NOT NULL AND r.google_url IS NULL THEN 'upload' ELSE 'BOTH' END;
EXCEPTION WHEN OTHERS THEN RETURN SQLERRM; END $$;
CREATE FUNCTION pg_temp.fetch(who text, target uuid, v uuid) RETURNS text LANGUAGE plpgsql AS $$
BEGIN PERFORM pg_temp.act(who); RETURN (SELECT mime FROM get_avatar_image(target, v)); END $$;
CREATE FUNCTION pg_temp.ver(target uuid) RETURNS uuid LANGUAGE sql AS $$ SELECT version FROM public.member_avatars WHERE user_id = target $$;
CREATE FUNCTION pg_temp.ledger(trip uuid) RETURNS text LANGUAGE sql AS $$
  SELECT string_agg(r, E'\n' ORDER BY r) FROM (SELECT (to_jsonb(x) - 'version')::text AS r FROM public.expenses x WHERE x.trip_id = trip
    UNION ALL SELECT s::text FROM public.expense_splits s JOIN public.expenses x ON x.id = s.expense_id WHERE x.trip_id = trip) q $$;
CREATE FUNCTION pg_temp.rows(target uuid) RETURNS bigint LANGUAGE sql AS $$ SELECT count(*) FROM public.member_avatars WHERE user_id = target $$;

-- ---------- fixture ----------
INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
  (pg_temp.k('a'), 'a@smoke.test', '{"name":"A","avatar_url":"https://lh3.googleusercontent.com/a/AAA=s96-c"}'),
  (pg_temp.k('b'), 'b@smoke.test', '{"name":"B","avatar_url":"https://lh3.googleusercontent.com/a/BBB=s96-c"}'),
  (pg_temp.k('c'), 'c@smoke.test', '{"name":"C","avatar_url":"https://evil.example/track.png"}'),
  (pg_temp.k('d'), 'd@smoke.test', '{"name":"D"}');
INSERT INTO trips (id, name, created_by, invite_token) VALUES
  (pg_temp.k('t'), 'trip', pg_temp.k('a'), pg_temp.k('i')), (pg_temp.k('u'), 'other', pg_temp.k('c'), pg_temp.k('j'));
INSERT INTO trip_members (trip_id, user_id) VALUES
  (pg_temp.k('t'), pg_temp.k('a')), (pg_temp.k('t'), pg_temp.k('b')), (pg_temp.k('u'), pg_temp.k('c'));

-- 1. sign-up: Google photo by default, anything else is letters, avatar_url stays empty
DO $$ BEGIN
  PERFORM pg_temp.eq('google default', pg_temp.sees('a', pg_temp.k('b'), pg_temp.k('t')), 'google');
  PERFORM pg_temp.eq('not a google url', pg_temp.sees('c', pg_temp.k('c'), pg_temp.k('u')), 'letters');
  PERFORM pg_temp.eq('no url, no row', pg_temp.rows(pg_temp.k('d')), 0::bigint);
  PERFORM pg_temp.eq('nothing left in profiles', (SELECT count(*) FROM profiles WHERE avatar_url IS NOT NULL), 0::bigint);
  PERFORM pg_temp.eq('owner cannot refill avatar_url',
    pg_temp.try('b', format('UPDATE profiles SET avatar_url = ''https://evil.example'' WHERE id = %L', pg_temp.k('b')))
      LIKE '%profiles_avatar_url_moved%', true);
  PERFORM pg_temp.eq('owner can still rename', pg_temp.try('b', format('UPDATE profiles SET display_name = ''BB'' WHERE id = %L', pg_temp.k('b'))), 'ok');
END $$;

-- 2. a photo that cannot be stored never stops a sign-up
ALTER TABLE member_avatars RENAME TO member_avatars_gone;
INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
  (pg_temp.k('e'), 'e@smoke.test', '{"name":"E","avatar_url":"https://lh3.googleusercontent.com/a/EEE"}');
ALTER TABLE member_avatars_gone RENAME TO member_avatars;
DO $$ BEGIN
  PERFORM pg_temp.eq('signed up anyway', (SELECT display_name FROM profiles WHERE id = pg_temp.k('e')), 'E');
  PERFORM pg_temp.eq('just without a photo', pg_temp.rows(pg_temp.k('e')), 0::bigint);
END $$;

-- 3. which addresses count as Google photos
DO $$ DECLARE u text; BEGIN
  FOREACH u IN ARRAY ARRAY['https://lh3.googleusercontent.com/a/ACg8oc_x-Y=s96-c', 'https://lh6.googleusercontent.com/-a/AAA/photo.jpg'] LOOP
    PERFORM pg_temp.eq('accept ' || u, google_photo_url(u), u);
  END LOOP;
  FOREACH u IN ARRAY ARRAY['http://lh3.googleusercontent.com/a', 'https://evil.example/a', 'https://lh3.googleusercontent.com.evil.example/a',
      'https://evil.example/https://lh3.googleusercontent.com/a', 'https://lh3.googleusercontent.com@evil.example/a', 'https://lh3.googleusercontent.com:8443/a',
      'https://script.googleusercontent.com/a', 'https://googleusercontent.com/a', 'https://lh3xgoogleusercontent.com/a', 'javascript:alert(1)', '',
      'https://lh3.googleusercontent.com/', E'https://lh3.googleusercontent.com/a\nb', 'https://lh3.googleusercontent.com/a"b',
      E'https://lh3.googleusercontent.com/a\n', 'https://lh3.googleusercontent.com/' || repeat('a', 2048), NULL] LOOP
    PERFORM pg_temp.eq('refuse ' || coalesce(u, 'NULL'), google_photo_url(u), NULL::text);
  END LOOP;
END $$;

-- 4. what counts as an image
DO $$ DECLARE r record; v bytea; big bytea; n int; BEGIN
  FOR r IN SELECT * FROM pg_temp.img LOOP
    PERFORM pg_temp.eq('type of ' || r.name, avatar_image_type(decode(r.b64, 'base64')), r.mime);
    PERFORM pg_temp.eq('upload ' || r.name, pg_temp.put('b', pg_temp.k('b'), 'upload', r.b64), CASE WHEN r.mime IS NULL THEN 'INVALID_IMAGE' ELSE 'ok' END);
    IF r.mime IS NOT NULL THEN
      PERFORM pg_temp.eq('comes back as ' || r.name, pg_temp.fetch('a', pg_temp.k('b'), pg_temp.ver(pg_temp.k('b'))), r.mime);
      PERFORM pg_temp.eq('same bytes ' || r.name, (SELECT image FROM member_avatars WHERE user_id = pg_temp.k('b')), strip_image_metadata(decode(r.b64, 'base64')));
      -- cut anywhere, it is not an image any more, and never an exception
      v := decode(r.b64, 'base64');
      FOR i IN 0..least(octet_length(v) - 1, 400) LOOP
        IF avatar_image_type(substring(v FROM 1 FOR i)) IS NOT NULL THEN RAISE EXCEPTION 'FAIL % cut at % accepted', r.name, i; END IF;
      END LOOP;
      PERFORM pg_temp.eq('last byte missing ' || r.name, avatar_image_type(substring(v FROM 1 FOR octet_length(v) - 1)), NULL::text);
    END IF;
  END LOOP;

  PERFORM pg_temp.eq('svg', pg_temp.put('b', pg_temp.k('b'), 'upload', encode('<svg xmlns="http://www.w3.org/2000/svg"/>', 'base64')), 'INVALID_IMAGE');
  PERFORM pg_temp.eq('gif', pg_temp.put('b', pg_temp.k('b'), 'upload', encode('GIF89a\001\000\001\000'::bytea, 'base64')), 'INVALID_IMAGE');
  PERFORM pg_temp.eq('html with a jpeg start', pg_temp.put('b', pg_temp.k('b'), 'upload', encode('\xffd8ff'::bytea || '<script>'::bytea || '\xffd9'::bytea, 'base64')), 'INVALID_IMAGE');
  PERFORM pg_temp.eq('empty', pg_temp.put('b', pg_temp.k('b'), 'upload', ''), 'INVALID_IMAGE');
  PERFORM pg_temp.eq('missing', pg_temp.put('b', pg_temp.k('b'), 'upload', NULL), 'INVALID_IMAGE');
  PERFORM pg_temp.eq('broken base64', pg_temp.put('b', pg_temp.k('b'), 'upload', '%%% not base64'), 'INVALID_IMAGE');

  -- a jpeg padded with comments to exactly the limit, then one byte more
  v := decode(pg_temp.b64('jpeg'), 'base64');
  n := 102400 - 60004 - 2 - (octet_length(v) - 2);
  big := '\xffd8fffe'::bytea || substring(int4send(60000) FROM 3) || convert_to(repeat('x', 59998), 'UTF8')
      || '\xfffe'::bytea || substring(int4send(n) FROM 3) || convert_to(repeat('x', n - 2), 'UTF8') || substring(v FROM 3);
  PERFORM pg_temp.eq('limit is a real jpeg', avatar_image_type(big), 'image/jpeg');
  PERFORM pg_temp.eq('at the limit', octet_length(big), 102400);
  PERFORM pg_temp.eq('at the limit is fine', pg_temp.put('b', pg_temp.k('b'), 'upload', encode(big, 'base64')), 'ok');
  big := '\xffd8fffe000378'::bytea || substring(big FROM 3);
  PERFORM pg_temp.eq('over the limit', pg_temp.put('b', pg_temp.k('b'), 'upload', encode(big, 'base64')), 'IMAGE_TOO_LARGE');
  PERFORM pg_temp.eq('far over the limit', pg_temp.put('b', pg_temp.k('b'), 'upload', repeat('A', 10000000)), 'IMAGE_TOO_LARGE');
END $$;

-- 4b. a place in the file never gets stored, and is no reason to refuse the picture
DO $$ DECLARE r record; b uuid := pg_temp.k('b'); v bytea; w bytea; before uuid; m bytea := 'PLACEMARK'; BEGIN
  FOR r IN SELECT * FROM pg_temp.placed_img LOOP
    v := decode(r.b64, 'base64');
    PERFORM pg_temp.eq('fixture has a place: ' || r.name, position(m IN v) > 0 AND position('\x4d4d002a'::bytea IN v) > 0, true);
    PERFORM pg_temp.eq('accepted: ' || r.name, pg_temp.put('b', b, 'upload', r.b64), 'ok');
    SELECT image INTO w FROM member_avatars WHERE user_id = b;
    PERFORM pg_temp.eq('no place kept: ' || r.name, position(m IN w) + position('\x4d4d002a'::bytea IN w) + position('Exif'::bytea IN w)
      + position('EXIF'::bytea IN w) + position('XMP '::bytea IN w), 0);
    PERFORM pg_temp.eq('nothing left to strip: ' || r.name, strip_image_metadata(w), w);
    -- cut anywhere: refused, never an exception, and the photo in use stays
    before := pg_temp.ver(b);
    FOR i IN 0..least(octet_length(v) - 1, 1200) LOOP
      IF avatar_image_type(strip_image_metadata(substring(v FROM 1 FOR i))) IS NOT NULL
         -- once the first picture is complete the rest is only extra
         AND strip_image_metadata(substring(v FROM 1 FOR i)) IS DISTINCT FROM w THEN RAISE EXCEPTION 'FAIL % cut at % accepted', r.name, i; END IF;
    END LOOP;
    PERFORM pg_temp.eq('cut: refused ' || r.name, pg_temp.put('b', b, 'upload', encode(substring(v FROM 1 FOR 300), 'base64')), 'INVALID_IMAGE');
    PERFORM pg_temp.eq('cut: photo in use stays ' || r.name, pg_temp.ver(b), before);
  END LOOP;
  -- only the extras go: the plain ones come out as they went in
  FOR r IN SELECT * FROM pg_temp.img WHERE name IN ('png', 'webp lossy', 'webp lossless') LOOP
    PERFORM pg_temp.eq('untouched: ' || r.name, strip_image_metadata(decode(r.b64, 'base64')), decode(r.b64, 'base64'));
  END LOOP;
  -- a jpeg header keeps only what drawing needs, to the byte
  FOR r IN SELECT * FROM pg_temp.header_img LOOP
    PERFORM pg_temp.eq('fixture hides something: ' || r.name, position(m IN decode(r.b64, 'base64')) > 0, true);
    PERFORM pg_temp.eq('accepted: ' || r.name, pg_temp.put('b', b, 'upload', r.b64), 'ok');
    PERFORM pg_temp.eq('only the picture is kept: ' || r.name, (SELECT image FROM member_avatars WHERE user_id = b), decode(r.clean, 'base64'));
    PERFORM pg_temp.eq('nothing left to strip: ' || r.name, strip_image_metadata(decode(r.clean, 'base64')), decode(r.clean, 'base64'));
  END LOOP;
  FOR r IN SELECT * FROM (VALUES ('png with a place', 'png'), ('webp lossy with a place', 'webp lossy')) x(a, b) LOOP
    PERFORM pg_temp.eq('same pixels: ' || r.a, position(substring(decode(pg_temp.b64(r.b), 'base64') FROM CASE r.b WHEN 'png' THEN 34 ELSE 13 END)
      IN strip_image_metadata((SELECT decode(b64, 'base64') FROM pg_temp.placed_img WHERE name = r.a))) > 0, true);
  END LOOP;
END $$;

-- 5. switching: google → upload → upload → letters → google; signing in again changes nothing
DO $$ DECLARE b uuid := pg_temp.k('b'); t uuid := pg_temp.k('t'); v1 uuid; v2 uuid; BEGIN
  PERFORM pg_temp.put('b', b, 'upload', pg_temp.b64('png')); v1 := pg_temp.ver(b);
  PERFORM pg_temp.eq('uploaded', pg_temp.sees('a', b, t), 'upload');
  PERFORM pg_temp.put('b', b, 'upload', pg_temp.b64('jpeg')); v2 := pg_temp.ver(b);
  PERFORM pg_temp.eq('new address', v1 <> v2, true);
  PERFORM pg_temp.eq('old address is gone', pg_temp.fetch('a', b, v1), NULL::text);
  PERFORM pg_temp.eq('new one works', pg_temp.fetch('a', b, v2), 'image/jpeg');
  PERFORM pg_temp.eq('refused upload', pg_temp.put('b', b, 'upload', 'AAAA'), 'INVALID_IMAGE');
  PERFORM pg_temp.eq('refused upload keeps the photo', pg_temp.ver(b), v2);

  PERFORM pg_temp.eq('to letters', pg_temp.put('b', b, 'text'), 'ok');
  PERFORM pg_temp.eq('letters', pg_temp.sees('a', b, t), 'letters');
  PERFORM pg_temp.eq('upload is deleted', (SELECT image IS NULL AND version IS NULL FROM member_avatars WHERE user_id = b), true);
  UPDATE auth.users SET raw_user_meta_data = raw_user_meta_data || '{"avatar_url":"https://lh3.googleusercontent.com/a/NEW"}' WHERE id = b;
  PERFORM pg_temp.eq('still letters after signing in again', pg_temp.sees('a', b, t), 'letters');
  PERFORM pg_temp.eq('settings know there is a google photo', pg_temp.try('b', 'DO $x$ BEGIN IF (SELECT mode || (google_url IS NOT NULL)::text FROM get_my_avatar()) <> ''texttrue'' THEN RAISE EXCEPTION ''no''; END IF; END $x$'), 'ok');
  PERFORM pg_temp.eq('back to google', pg_temp.put('b', b, 'google'), 'ok');
  PERFORM pg_temp.eq('google', pg_temp.sees('a', b, t), 'google');

  PERFORM pg_temp.eq('no google photo to go back to', pg_temp.put('c', pg_temp.k('c'), 'google'), 'NO_GOOGLE_PHOTO');
  PERFORM pg_temp.eq('no row either', pg_temp.put('d', pg_temp.k('d'), 'google'), 'NO_GOOGLE_PHOTO');
  PERFORM pg_temp.eq('unknown mode', pg_temp.put('b', b, 'nope'), 'INVALID_MODE');
  PERFORM pg_temp.eq('missing mode', pg_temp.put('b', b, NULL), 'INVALID_MODE');
END $$;

-- 6. who can see and who can change
DO $$ DECLARE a uuid := pg_temp.k('a'); b uuid := pg_temp.k('b'); t uuid := pg_temp.k('t'); mom uuid; v uuid; s text; BEGIN
  PERFORM pg_temp.put('b', b, 'upload', pg_temp.b64('png')); v := pg_temp.ver(b);
  PERFORM pg_temp.eq('myself', pg_temp.fetch('b', b, v), 'image/png');
  PERFORM pg_temp.eq('same trip', pg_temp.fetch('a', b, v), 'image/png');
  PERFORM pg_temp.eq('other trip', pg_temp.fetch('c', b, v), NULL::text);
  PERFORM pg_temp.eq('no session', pg_temp.fetch('z', b, v), NULL::text);
  PERFORM pg_temp.eq('wrong version', pg_temp.fetch('a', b, gen_random_uuid()), NULL::text);
  PERFORM pg_temp.eq('no version', pg_temp.fetch('a', b, NULL), NULL::text);
  PERFORM pg_temp.eq('list: other trip', pg_temp.sees('c', b, t), 'NOT_MEMBER');
  PERFORM pg_temp.eq('list: no session', pg_temp.sees('z', b, t), 'NOT_MEMBER');
  PERFORM pg_temp.eq('list: unknown trip', pg_temp.sees('a', b, gen_random_uuid()), 'NOT_MEMBER');

  PERFORM pg_temp.act('b');
  mom := add_offline_member(t, '媽媽');
  FOREACH s IN ARRAY ARRAY['upload', 'text', 'google'] LOOP
    PERFORM pg_temp.eq('not the creator ' || s, pg_temp.put('b', mom, s, pg_temp.b64('png')), 'NOT_ALLOWED');
    PERFORM pg_temp.eq('stranger ' || s, pg_temp.put('c', mom, s, pg_temp.b64('png')), 'NOT_ALLOWED');
    PERFORM pg_temp.eq('no session ' || s, pg_temp.put('z', mom, s, pg_temp.b64('png')), 'NOT_ALLOWED');
    PERFORM pg_temp.eq('the creator, but for an account ' || s, pg_temp.put('a', b, s, pg_temp.b64('png')), 'NOT_ALLOWED');
    PERFORM pg_temp.eq('nobody ' || s, pg_temp.put('a', gen_random_uuid(), s, pg_temp.b64('png')), 'NOT_ALLOWED');
    PERFORM pg_temp.eq('null ' || s, pg_temp.put('a', NULL, s, pg_temp.b64('png')), 'NOT_ALLOWED');
  END LOOP;
  PERFORM pg_temp.eq('nothing was written', pg_temp.rows(mom), 0::bigint);
  PERFORM pg_temp.eq('b kept theirs', pg_temp.ver(b), v);
  PERFORM pg_temp.eq('the creator', pg_temp.put('a', mom, 'upload', pg_temp.b64('png')), 'ok');
  PERFORM pg_temp.eq('a member sees it', pg_temp.fetch('b', mom, pg_temp.ver(mom)), 'image/png');
  PERFORM pg_temp.eq('a stranger does not', pg_temp.fetch('c', mom, pg_temp.ver(mom)), NULL::text);
  PERFORM pg_temp.eq('no google photo for a placeholder', pg_temp.put('a', mom, 'google'), 'NO_GOOGLE_PHOTO');
  PERFORM pg_temp.eq('back to letters', pg_temp.put('a', mom, 'text'), 'ok');
  PERFORM pg_temp.eq('letters', pg_temp.sees('b', mom, t), 'letters');

  -- the table itself, for every API role
  FOREACH s IN ARRAY ARRAY['SELECT 1 FROM member_avatars', 'UPDATE member_avatars SET mode = ''text''', 'DELETE FROM member_avatars',
      'TRUNCATE member_avatars', format('INSERT INTO member_avatars (user_id, mode) VALUES (%L, ''text'')', pg_temp.k('d')),
      'SELECT avatar_image_type(''x'')', 'SELECT strip_image_metadata(''x'')', 'SELECT google_photo_url(''x'')'] LOOP
    PERFORM pg_temp.eq('direct: ' || s, pg_temp.try('b', s) LIKE 'permission denied%', true);
  END LOOP;
  PERFORM pg_temp.eq('no grants at all', (SELECT count(*) FROM information_schema.role_table_grants
    WHERE table_name = 'member_avatars' AND grantee IN ('anon', 'authenticated', 'service_role', 'PUBLIC')), 0::bigint);
  PERFORM pg_temp.eq('anon calls nothing', (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
    AND proname IN ('set_avatar', 'get_my_avatar', 'get_trip_avatars', 'get_avatar_image', 'google_photo_url', 'avatar_image_type', 'strip_image_metadata', 'drop_avatar')
    AND has_function_privilege('anon', oid, 'EXECUTE')), 0::bigint);
  PERFORM pg_temp.eq('not broadcast', (SELECT count(*) FROM pg_publication_tables WHERE tablename = 'member_avatars'), 0::bigint);
END $$;

-- 7. binding, undoing, leaving, deleting. Also the old web app's calls: join, spend, settle.
DO $$ DECLARE a uuid := pg_temp.k('a'); b uuid := pg_temp.k('b'); d uuid := pg_temp.k('d'); t uuid := pg_temp.k('t');
  mom uuid; dad uuid; v uuid; p jsonb; e uuid; ledger text; BEGIN
  mom := (SELECT id FROM profiles WHERE offline_trip_id = t);
  PERFORM pg_temp.put('a', mom, 'upload', pg_temp.b64('png')); v := pg_temp.ver(mom);
  PERFORM pg_temp.act('d');
  PERFORM join_trip_as(pg_temp.k('i'), mom);
  PERFORM pg_temp.eq('d is in', pg_temp.sees('d', d, t), 'letters');
  PERFORM pg_temp.eq('photo is not handed over', pg_temp.rows(mom) + pg_temp.rows(d), 0::bigint);
  PERFORM pg_temp.eq('its address is dead', pg_temp.fetch('a', mom, v), NULL::text);
  PERFORM pg_temp.eq('nobody can give it a new one', pg_temp.put('a', mom, 'upload', pg_temp.b64('png')), 'NOT_ALLOWED');
  PERFORM pg_temp.put('d', d, 'upload', pg_temp.b64('jpeg')); v := pg_temp.ver(d);
  PERFORM pg_temp.eq('d sees b', pg_temp.fetch('d', b, pg_temp.ver(b)), 'image/png');

  PERFORM pg_temp.act('d');
  e := create_expense_with_splits(t, '晚餐', 100, 'TWD', d, now(), jsonb_build_array(jsonb_build_object('user_id', b, 'amount', 100)));
  PERFORM pg_temp.act('b');
  PERFORM create_settlement(t, d, 40, 'TWD', now());

  PERFORM pg_temp.act('a');
  PERFORM unbind_member(t, d);
  PERFORM pg_temp.eq('placeholder is back with letters', pg_temp.sees('a', mom, t), 'letters');
  PERFORM pg_temp.eq('no longer sees b', pg_temp.fetch('d', b, pg_temp.ver(b)), NULL::text);
  PERFORM pg_temp.eq('b no longer sees d', pg_temp.fetch('b', d, v), NULL::text);
  PERFORM pg_temp.eq('d keeps the photo', pg_temp.fetch('d', d, v), 'image/jpeg');
  PERFORM pg_temp.eq('list is closed', pg_temp.sees('d', b, t), 'NOT_MEMBER');

  -- merge into an existing member, undo: the ledger moves and comes back, photos stay with their owner
  PERFORM pg_temp.put('a', mom, 'upload', pg_temp.b64('png')); v := pg_temp.ver(b);
  PERFORM pg_temp.act('b');
  PERFORM create_expense_with_splits(t, '住宿', 90, 'TWD', b, now(), jsonb_build_array(
    jsonb_build_object('user_id', a, 'amount', 30), jsonb_build_object('user_id', b, 'amount', 30), jsonb_build_object('user_id', mom, 'amount', 30)));
  ledger := pg_temp.ledger(t);
  PERFORM pg_temp.eq('mom has records to move', ledger LIKE '%' || mom || '%', true);
  PERFORM pg_temp.act('a');
  p := preview_member_merge(t, mom, b);
  PERFORM merge_offline_member(t, mom, b, p->>'version', p->'choices');
  PERFORM pg_temp.eq('merged: placeholder photo dropped', pg_temp.rows(mom), 0::bigint);
  PERFORM pg_temp.eq('merged: b keeps their own', pg_temp.ver(b), v);
  PERFORM pg_temp.eq('merged: a still sees it', pg_temp.fetch('a', b, v), 'image/png');
  PERFORM pg_temp.eq('merged: no record names mom', pg_temp.ledger(t) LIKE '%' || mom || '%', false);
  PERFORM pg_temp.eq('merged: every record adds up', (SELECT count(*) FROM expenses x WHERE x.trip_id = t
    AND x.amount <> (SELECT sum(amount) FROM expense_splits WHERE expense_id = x.id)), 0::bigint);
  PERFORM pg_temp.act('a');
  PERFORM unbind_member(t, b);
  PERFORM pg_temp.eq('undone: every record is back', pg_temp.ledger(t), ledger);
  PERFORM pg_temp.eq('undone: letters', pg_temp.sees('a', mom, t), 'letters');
  PERFORM pg_temp.eq('undone: b still keeps their own', pg_temp.ver(b), v);

  PERFORM pg_temp.act('b');
  dad := add_offline_member(t, '爸爸');
  PERFORM pg_temp.put('a', dad, 'upload', pg_temp.b64('png'));
  PERFORM pg_temp.act('a');
  PERFORM remove_offline_member(dad);
  PERFORM pg_temp.eq('placeholder removed', pg_temp.rows(dad), 0::bigint);

  -- deleting an account: what deleteAccountAction does, with the service role
  SET LOCAL ROLE service_role;
  UPDATE profiles SET display_name = '已刪除使用者', avatar_url = NULL, deleted_at = now() WHERE id = b;
  RESET ROLE;
  PERFORM pg_temp.eq('account deleted, all of it', pg_temp.rows(b), 0::bigint);
  PERFORM pg_temp.eq('its session cannot upload', pg_temp.put('b', b, 'upload', pg_temp.b64('png')), 'NOT_ALLOWED');
  PERFORM pg_temp.eq('still in the trip, with letters', pg_temp.sees('a', b, t), 'letters');

  -- deleting the trip
  PERFORM pg_temp.put('a', mom, 'upload', pg_temp.b64('png'));
  PERFORM pg_temp.eq('has one', pg_temp.rows(mom), 1::bigint);
  PERFORM pg_temp.eq('trip deleted', pg_temp.try('a', format('DELETE FROM trips WHERE id = %L', t)), 'ok');
  PERFORM pg_temp.eq('placeholder photo gone too', pg_temp.rows(mom), 0::bigint);
END $$;

DO $$ BEGIN RAISE NOTICE 'avatar smoke: ALL PASS'; END $$;
ROLLBACK;
