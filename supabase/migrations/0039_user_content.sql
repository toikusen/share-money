-- 0039: words that are refused in what others can read, and reports.
--
-- Goes live before the website and the app. The website of before works as it did; a
-- refused text is an error to it like any other, and its message can be shown as it is.
-- Needs 0038. Safe to re-run: words that were deleted since do not come back.
-- Design: docs/design/SHARE-IOS-3C-user-content.md
--   psql -v ON_ERROR_STOP=1 -1 -f supabase/migrations/0039_user_content.sql
-- Rollback: supabase/rollback/0039_user_content.sql, after the website is back. 0038 and older only after that.

-- The triggers need their tables for a moment: rather fail than queue up everybody.
SET lock_timeout = '5s';

-- ============================================================
-- 1. The words
-- ============================================================

-- As it is compared: full and half width alike, lower case, without what cannot be seen.
CREATE OR REPLACE FUNCTION plain_text(p_text text)
RETURNS text LANGUAGE sql IMMUTABLE
SET search_path = public
AS $$
  SELECT lower(regexp_replace(normalize(p_text, NFKC),
    '[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\U000E0000-\U000E0FFF]', '', 'g'))
$$;

-- word:  English, as a whole word. Only a to z is part of a word: 「吃fuck」 has one in it.
-- part:  anywhere, as Chinese has no spaces. Only what is never part of something harmless.
-- whole: only when there is nothing else. 「機掰」 is not 「手機掰掰」.
CREATE TABLE IF NOT EXISTS blocked_words (
  word text PRIMARY KEY CHECK (word <> '' AND word = plain_text(word)),
  kind text NOT NULL CHECK (kind IN ('word', 'part', 'whole')),
  CHECK (kind <> 'word' OR word ~ '^[a-z]+$')
);
ALTER TABLE blocked_words ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON blocked_words FROM public, anon, authenticated, service_role;

-- Left out on purpose, because they are also names, places or food: dick, cock, porn, fuk, kike,
-- 雞八 (炸雞八塊), 機八 (手機八折), 三小 (第三小組), 尼瑪, 草泥馬 (an alpaca), チンコ (パチンコ).
-- Only whole for the same reason: 雞掰 (烤雞掰開), 干你娘 (豆干你娘買的), 去你媽的 (去你媽的生日會), 死全家 (熱死全家買冰).
INSERT INTO blocked_words (word, kind)
SELECT w, k FROM (
  SELECT 'word' AS k, unnest(ARRAY[
    'fuck', 'fucks', 'fucked', 'fucker', 'fuckers', 'fucking', 'motherfucker', 'motherfuckers', 'fuckyou',
    'shit', 'shits', 'shitty', 'bullshit', 'bitch', 'bitches', 'asshole', 'assholes', 'dickhead',
    'cunt', 'cunts', 'pussy', 'slut', 'sluts', 'whore', 'whores', 'blowjob', 'handjob', 'cumshot',
    'nigger', 'niggers', 'nigga', 'niggas', 'faggot', 'faggots']) AS w
  UNION ALL SELECT 'part', unnest(ARRAY[
    '幹你娘', '幹妳娘', '幹您娘', '幹恁娘', '幹你老師', '幹你老母',
    '操你媽', '操妳媽', '操你妈', '操你娘', '肏你', '屌你老母',
    '王八蛋', '婊子', '賤人', '贱人', '賤貨', '贱货', '傻逼', '傻屄',
    '強姦', '强奸', '輪姦', '轮奸', '雞姦', '肛交', '淫蕩', '淫荡',
    '去死吧', '冚家鏟', '冚家铲', '仆街', 'おまんこ'])
  UNION ALL SELECT 'whole', unnest(ARRAY[
    '幹', '操', '肏', '屌', '屄', '賤', '贱', '機掰', '雞掰', '鸡掰', '干你娘', '干您娘', '死全家', '雞巴', '鸡巴', '靠北', '靠腰', '媽的', '妈的',
    '他媽的', '他妈的', '你媽的', '你妈的', '去他媽的', '去他妈的', '去你媽的', '去你妈的', '恁娘', '去死', '滾蛋', '滚蛋', '混蛋',
    '智障', '白痴', '白癡', '腦殘', '脑残', '黑鬼', '支那', '妓女', '約炮', '约炮', '做愛', '做爱',
    '口交', '性交', '自慰', '亂倫', '乱伦', '援交', '陰道', '阴道', '陰莖', '阴茎', '死ね'])
) list WHERE NOT EXISTS (SELECT 1 FROM blocked_words);

CREATE OR REPLACE FUNCTION is_objectionable(p_text text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM blocked_words b, (SELECT plain_text(p_text) AS txt) t
    WHERE CASE b.kind
      WHEN 'word' THEN t.txt ~ ('(^|[^a-z])' || b.word || '([^a-z]|$)')
      WHEN 'part' THEN strpos(t.txt, b.word) > 0
      ELSE regexp_replace(t.txt, '^[[:space:][:punct:]。、…「」『』]+|[[:space:][:punct:]。、…「」『』]+$', '', 'g') = b.word END)
$$;
REVOKE EXECUTE ON FUNCTION plain_text(text), is_objectionable(text) FROM public, anon, authenticated, service_role;

-- One trigger per column, each with its own old and new value: an old title that would be
-- refused now must not keep anybody from changing the note, the amount or who paid.
-- Not on logs, bindings or merge snapshots: they repeat what was there before.
-- TG_ARGV: the column, the field for programs, the field for people.
CREATE OR REPLACE FUNCTION refuse_objectionable()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_text text := to_jsonb(NEW) ->> TG_ARGV[0];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF v_text IS NOT DISTINCT FROM to_jsonb(OLD) ->> TG_ARGV[0] THEN RETURN NEW; END IF;
  END IF;
  -- Ours, never theirs: signing up and deleting an account must not depend on the list
  IF TG_TABLE_NAME = 'profiles' AND v_text IN ('已刪除使用者', new_member_name((to_jsonb(NEW) ->> 'id')::uuid)) THEN RETURN NEW; END IF;
  IF is_objectionable(v_text) THEN
    RAISE EXCEPTION '%裡有不適合的文字，這次沒有存。請換個寫法。', TG_ARGV[2] USING DETAIL = 'TEXT_REFUSED:' || TG_ARGV[1];
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION refuse_objectionable() FROM public, anon, authenticated, service_role;

CREATE OR REPLACE TRIGGER profiles_refuse_name BEFORE INSERT OR UPDATE OF display_name ON profiles
  FOR EACH ROW EXECUTE FUNCTION refuse_objectionable('display_name', 'name', '名稱');
CREATE OR REPLACE TRIGGER trips_refuse_name BEFORE INSERT OR UPDATE OF name ON trips
  FOR EACH ROW EXECUTE FUNCTION refuse_objectionable('name', 'ledger', '帳本名稱');
CREATE OR REPLACE TRIGGER expenses_refuse_title BEFORE INSERT OR UPDATE OF title ON expenses
  FOR EACH ROW EXECUTE FUNCTION refuse_objectionable('title', 'title', '費用名稱');
CREATE OR REPLACE TRIGGER expenses_refuse_note BEFORE INSERT OR UPDATE OF note ON expenses
  FOR EACH ROW EXECUTE FUNCTION refuse_objectionable('note', 'note', '備註');

-- 0038's, and a name that would be refused is no name. Whatever goes wrong with that, they can sign up.
CREATE OR REPLACE FUNCTION handle_new_user()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_name text;
BEGIN
  BEGIN
    v_name := usable_name(new.raw_user_meta_data->>'name');
    IF is_objectionable(v_name) THEN v_name := NULL; END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sign-up without the name: %', SQLSTATE;
    v_name := NULL;
  END;
  INSERT INTO public.profiles (id, display_name)
  VALUES (new.id, COALESCE(v_name, new_member_name(new.id)))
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
-- 2. Reports
-- ============================================================

-- No foreign key to the ledger or to what was reported: the report outlives both.
CREATE TABLE IF NOT EXISTS reports (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_id uuid NOT NULL REFERENCES profiles(id),
  kind        text NOT NULL CHECK (kind IN ('member', 'expense', 'trip', 'activity')),
  trip_id     uuid NOT NULL,
  target_id   uuid NOT NULL,
  -- Whose it is, as far as the database knows
  about_id    uuid,
  trip_name   text NOT NULL,
  about_name  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  closed_at   timestamptz,
  -- When whoever handles them was told because of it
  told_at     timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS reports_one_open ON reports (reporter_id, kind, trip_id, target_id) WHERE closed_at IS NULL;

-- What it said. One more when it was changed and reported again; none is ever replaced.
CREATE TABLE IF NOT EXISTS report_snapshots (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  report_id uuid NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  content   jsonb NOT NULL,
  taken_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS report_snapshots_report_idx ON report_snapshots (report_id);

CREATE TABLE IF NOT EXISTS report_requests (
  reporter_id uuid NOT NULL REFERENCES profiles(id),
  request_id  uuid NOT NULL,
  report_id   uuid NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  PRIMARY KEY (reporter_id, request_id)
);

-- Functions only: RLS without a policy, and no grants. Not in the realtime publication.
ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON reports, report_snapshots, report_requests FROM public, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE report_snapshots_id_seq FROM public, anon, authenticated, service_role;

-- As the privacy page says: 90 days after a report is closed, what it quoted goes.
CREATE OR REPLACE FUNCTION drop_old_snapshots()
RETURNS void LANGUAGE sql
SET search_path = public
AS $$ DELETE FROM report_snapshots s USING reports r WHERE r.id = s.report_id AND r.closed_at < now() - interval '90 days' $$;
REVOKE EXECUTE ON FUNCTION drop_old_snapshots() FROM public, anon, authenticated, service_role;

-- What a report quotes: text only, never an amount or an account. NULL: it is not in this ledger.
CREATE OR REPLACE FUNCTION report_content(p_kind text, p_trip_id uuid, p_target_id uuid, OUT about_id uuid, OUT content jsonb)
LANGUAGE plpgsql STABLE
SET search_path = public
AS $$
BEGIN
  IF p_kind = 'member' THEN
    SELECT p.id, jsonb_build_object('name', p.display_name, 'photo', a.mode, 'photo_version', a.version) INTO about_id, content
    FROM trip_members tm JOIN profiles p ON p.id = tm.user_id LEFT JOIN member_avatars a ON a.user_id = p.id
    WHERE tm.trip_id = p_trip_id AND tm.user_id = p_target_id;
  ELSIF p_kind = 'expense' THEN
    SELECT e.created_by, jsonb_build_object('title', e.title, 'note', e.note) INTO about_id, content
    FROM expenses e WHERE e.id = p_target_id AND e.trip_id = p_trip_id;
  ELSIF p_kind = 'trip' THEN
    SELECT t.created_by, jsonb_build_object('name', t.name) INTO about_id, content
    FROM trips t WHERE t.id = p_trip_id AND t.id = p_target_id;
  ELSIF p_kind = 'activity' THEN
    SELECT a.actor_id, jsonb_build_object('action', a.action, 'title', a.details->'title', 'name', a.details->'name',
        'old_name', a.details->'old_name', 'offline_name', a.details->'offline_name',
        'title_before', a.details#>'{old,title}', 'title_after', a.details#>'{new,title}',
        'note_before', a.details#>'{old,note}', 'note_after', a.details#>'{new,note}',
        'changed', CASE WHEN jsonb_typeof(a.details->'changed') = 'array' THEN jsonb_path_query_array(a.details, '$.changed[*].title') END)
    INTO about_id, content
    FROM activity_logs a WHERE a.id = p_target_id AND a.trip_id = p_trip_id;
  END IF;
  content := jsonb_strip_nulls(content);
END;
$$;
REVOKE EXECUTE ON FUNCTION report_content(text, uuid, uuid) FROM public, anon, authenticated, service_role;

-- Nobody can report what is their own. Returns {status, tell}; tell: whoever handles them is to be
-- told. Once an hour for each person, or one of them could keep those phones ringing.
--   received  a new report;  updated  reported before, and it says something else now
--   already   this very request, or nothing new since the last one
CREATE OR REPLACE FUNCTION send_report(p_request_id uuid, p_kind text, p_trip_id uuid, p_target_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_report uuid;
  v_about  uuid;
  v_now    jsonb;
  v_status text := 'already';
  v_tell   boolean := false;
BEGIN
  IF p_request_id IS NULL OR auth.uid() IS NULL THEN RAISE EXCEPTION 'REQUEST_ID_REQUIRED'; END IF;
  -- One after the other for each person: the same one sent twice waits here
  PERFORM pg_advisory_xact_lock(hashtextextended(auth.uid()::text, 39));
  PERFORM drop_old_snapshots();
  -- Before anything else: what it was about may be gone since
  IF EXISTS (SELECT 1 FROM report_requests WHERE reporter_id = auth.uid() AND request_id = p_request_id) THEN
    RETURN jsonb_build_object('status', 'already', 'tell', false);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM trip_members tm JOIN profiles p ON p.id = tm.user_id
                 WHERE tm.trip_id = p_trip_id AND tm.user_id = auth.uid() AND p.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;
  SELECT c.about_id, c.content INTO v_about, v_now FROM report_content(p_kind, p_trip_id, p_target_id) c;
  IF v_now IS NULL THEN RAISE EXCEPTION 'TARGET_UNAVAILABLE'; END IF;
  IF v_about = auth.uid() THEN RAISE EXCEPTION 'OWN_CONTENT'; END IF;

  SELECT id INTO v_report FROM reports
  WHERE reporter_id = auth.uid() AND kind = p_kind AND trip_id = p_trip_id AND target_id = p_target_id AND closed_at IS NULL FOR UPDATE;
  IF v_report IS NULL THEN
    INSERT INTO reports (reporter_id, kind, trip_id, target_id, about_id, trip_name, about_name)
    SELECT auth.uid(), p_kind, p_trip_id, p_target_id, v_about, t.name, (SELECT display_name FROM profiles WHERE id = v_about)
    FROM trips t WHERE t.id = p_trip_id RETURNING id INTO v_report;
    v_status := 'received';
  ELSIF v_now IS DISTINCT FROM (SELECT content FROM report_snapshots WHERE report_id = v_report ORDER BY id DESC LIMIT 1) THEN
    v_status := 'updated';
  END IF;
  IF v_status <> 'already' THEN
    INSERT INTO report_snapshots (report_id, content) VALUES (v_report, v_now);
    v_tell := NOT EXISTS (SELECT 1 FROM reports WHERE reporter_id = auth.uid() AND told_at > now() - interval '1 hour');
    IF v_tell THEN UPDATE reports SET told_at = now() WHERE id = v_report; END IF;
  END IF;
  INSERT INTO report_requests (reporter_id, request_id, report_id) VALUES (auth.uid(), p_request_id, v_report);
  RETURN jsonb_build_object('status', v_status, 'tell', v_tell);
END;
$$;
REVOKE EXECUTE ON FUNCTION send_report(uuid, text, uuid, uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION send_report(uuid, text, uuid, uuid) TO authenticated;

-- For whoever handles them. The website knows who that is (REPORT_HANDLERS), the database does not.
CREATE OR REPLACE FUNCTION reports_waiting()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM drop_old_snapshots();
  RETURN (SELECT jsonb_build_object('waiting', count(*), 'oldest', min(created_at)) FROM reports WHERE closed_at IS NULL);
END;
$$;
REVOKE EXECUTE ON FUNCTION reports_waiting() FROM public, anon, authenticated;
GRANT  EXECUTE ON FUNCTION reports_waiting() TO service_role;

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
