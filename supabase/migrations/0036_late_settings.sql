-- 0036: a setting that arrives late does not replace what was saved after it.
--
-- Goes live before the website: every function and direct write in use keeps
-- working as it is. Needs 0035. Safe to re-run. Only adds; no value is changed.
-- Design: docs/design/SHARE-RATE-1-late-settings.md
--   psql -v ON_ERROR_STOP=1 -1 -f supabase/migrations/0036_late_settings.sql
-- Rollback: supabase/rollback/0036_late_settings.sql, in this order: website, 0036,
-- 0035, 0034, 0033.

-- Adding the columns needs the tables for a moment: rather fail than queue up everybody.
SET lock_timeout = '5s';

-- ============================================================
-- 1. A version for every setting: another number with every write, whoever makes
--    it, also when the value stays the same. Never used twice, so a member who
--    left and came back does not start over. Only ever compared.
-- ============================================================

CREATE SEQUENCE IF NOT EXISTS setting_version_seq;
REVOKE ALL ON SEQUENCE setting_version_seq FROM public, anon, authenticated, service_role;

-- rate: the currency and its rate together, neither means anything alone.
ALTER TABLE trips ADD COLUMN IF NOT EXISTS setting_versions jsonb NOT NULL DEFAULT '{"rate": 0, "name": 0, "type": 0, "dates": 0}';
ALTER TABLE trip_members ADD COLUMN IF NOT EXISTS setting_versions jsonb NOT NULL DEFAULT '{"manager": 0}';
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS setting_versions jsonb NOT NULL DEFAULT '{"name": 0}';

-- Runs as its owner: people write their own profile directly, and may not use the sequence.
CREATE OR REPLACE FUNCTION bump_setting_version()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- The owner may write every column of a profile (0011), but not choose this one.
  IF TG_TABLE_NAME = 'profiles' THEN NEW.setting_versions := OLD.setting_versions; END IF;
  NEW.setting_versions := NEW.setting_versions || jsonb_build_object(TG_ARGV[0], nextval('setting_version_seq'));
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION bump_setting_version() FROM public, anon, authenticated, service_role;

CREATE OR REPLACE TRIGGER trips_rate_version BEFORE UPDATE OF exchange_rate, foreign_currency ON trips
  FOR EACH ROW EXECUTE FUNCTION bump_setting_version('rate');
CREATE OR REPLACE TRIGGER trips_name_version BEFORE UPDATE OF name ON trips
  FOR EACH ROW EXECUTE FUNCTION bump_setting_version('name');
CREATE OR REPLACE TRIGGER trips_type_version BEFORE UPDATE OF type ON trips
  FOR EACH ROW EXECUTE FUNCTION bump_setting_version('type');
CREATE OR REPLACE TRIGGER trips_dates_version BEFORE UPDATE OF start_date, end_date ON trips
  FOR EACH ROW EXECUTE FUNCTION bump_setting_version('dates');
CREATE OR REPLACE TRIGGER trip_members_manager_version BEFORE INSERT OR UPDATE OF is_manager ON trip_members
  FOR EACH ROW EXECUTE FUNCTION bump_setting_version('manager');
CREATE OR REPLACE TRIGGER profiles_name_version BEFORE UPDATE OF display_name, setting_versions ON profiles
  FOR EACH ROW EXECUTE FUNCTION bump_setting_version('name');

-- Not a column of payment_accounts, whose row goes when the account is deleted;
-- nor of profiles, which everybody can read. No row = never written since 0036.
CREATE TABLE IF NOT EXISTS payment_account_versions (
  user_id uuid PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  version bigint NOT NULL
);
ALTER TABLE payment_account_versions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON payment_account_versions FROM public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION bump_payment_version()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Not for an account that goes together with its profile
  INSERT INTO payment_account_versions AS v (user_id, version)
  SELECT p.id, nextval('setting_version_seq') FROM profiles p WHERE p.id = coalesce(NEW.user_id, OLD.user_id)
  ON CONFLICT (user_id) DO UPDATE SET version = EXCLUDED.version;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION bump_payment_version() FROM public, anon, authenticated, service_role;
CREATE OR REPLACE TRIGGER payment_accounts_version AFTER INSERT OR UPDATE OR DELETE ON payment_accounts
  FOR EACH ROW EXECUTE FUNCTION bump_payment_version();

-- An account saved while its owner's account is being deleted goes as well.
CREATE OR REPLACE FUNCTION drop_payment_of_deleted()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM payment_accounts WHERE user_id = NEW.id;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION drop_payment_of_deleted() FROM public, anon, authenticated, service_role;
CREATE OR REPLACE TRIGGER profiles_drop_payment_account AFTER UPDATE OF deleted_at ON profiles
  FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL)
  EXECUTE FUNCTION drop_payment_of_deleted();

-- ============================================================
-- 2. Which request is which
-- ============================================================

-- One row for every request that was written. It keeps no content.
CREATE TABLE IF NOT EXISTS setting_requests (
  user_id    uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  -- What was set, like 'trip:<id>'
  target     text NOT NULL,
  -- The settings it was free to write, with the version each one got. Not those
  -- that only went through because they already were what it said: see judge_setting.
  versions   jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, request_id)
);
ALTER TABLE setting_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON setting_requests FROM public, anon, authenticated, service_role;

-- What to do with a request, once its row is locked and the caller may write it.
--   p_versions  of each setting when the form was opened
--   p_earlier   what this same form sent before; it may replace those
--   p_fields    the settings that are sent;  p_same: those that already are what is sent
--   p_now       the versions now
-- Returns {status}: write, already_done (this very request was saved, and it still
-- says so) or conflict, with the {fields} that were changed since and {was_saved}.
-- An equal value is written as well: otherwise an older request could still replace it.
-- {own} are the settings that nobody had changed. Only for those may this request
-- vouch as an earlier one: sent as A, B and A again, a late A finds its own value
-- and goes through, but the B that names it must not follow.
CREATE OR REPLACE FUNCTION judge_setting(
  p_request_id uuid, p_versions jsonb, p_earlier uuid[], p_target text, p_fields text[], p_same text[], p_now jsonb
) RETURNS jsonb LANGUAGE plpgsql STABLE
SET search_path = public
AS $$
DECLARE
  v_request setting_requests%ROWTYPE;
  v_own     text[];
  v_blocked text[];
BEGIN
  IF p_request_id IS NULL OR coalesce(cardinality(p_fields), 0) = 0
     OR EXISTS (SELECT 1 FROM unnest(p_fields) f WHERE jsonb_typeof(p_versions -> f) IS DISTINCT FROM 'number') THEN
    RAISE EXCEPTION 'VERSION_REQUIRED';
  END IF;

  SELECT * INTO v_request FROM setting_requests WHERE user_id = auth.uid() AND request_id = p_request_id;
  SELECT coalesce(array_agg(f), '{}') INTO v_own FROM unnest(p_fields) f
  WHERE v_request.request_id IS NULL AND (
    p_versions -> f = p_now -> f
    OR EXISTS (SELECT 1 FROM setting_requests w
               WHERE w.user_id = auth.uid() AND w.request_id = ANY (p_earlier)
                 AND w.target = p_target AND w.versions -> f = p_now -> f));
  SELECT coalesce(array_agg(f), '{}') INTO v_blocked FROM unnest(p_fields) f
  WHERE f <> ALL (v_own) AND f <> ALL (coalesce(p_same, '{}'));

  IF cardinality(v_blocked) > 0 THEN
    RETURN jsonb_build_object('status', 'conflict', 'fields', to_jsonb(v_blocked), 'versions', pick_settings(p_now, v_blocked),
                              'was_saved', coalesce(v_request.target = p_target, false));
  END IF;
  RETURN jsonb_build_object('status', CASE WHEN v_request.request_id IS NULL THEN 'write' ELSE 'already_done' END,
                            'versions', pick_settings(p_now, p_fields), 'own', to_jsonb(v_own));
END;
$$;

CREATE OR REPLACE FUNCTION pick_settings(p_versions jsonb, p_fields text[])
RETURNS jsonb LANGUAGE sql IMMUTABLE
AS $$ SELECT coalesce(jsonb_object_agg(f, p_versions -> f), '{}') FROM unnest(p_fields) f $$;

-- Remembers what was written, p_own of p_fields; the answer to the caller has all of them.
CREATE OR REPLACE FUNCTION setting_saved(p_request_id uuid, p_target text, p_fields text[], p_own jsonb, p_now jsonb)
RETURNS jsonb LANGUAGE sql
SET search_path = public
AS $$
  INSERT INTO setting_requests (user_id, request_id, target, versions)
  VALUES (auth.uid(), p_request_id, p_target, pick_settings(p_now, ARRAY(SELECT jsonb_array_elements_text(p_own))))
  RETURNING jsonb_build_object('status', 'saved', 'versions', pick_settings(p_now, p_fields));
$$;
REVOKE EXECUTE ON FUNCTION judge_setting(uuid, jsonb, uuid[], text, text[], text[], jsonb) FROM public, anon, authenticated, service_role;
REVOKE EXECUTE ON FUNCTION pick_settings(jsonb, text[]) FROM public, anon, authenticated, service_role;
REVOKE EXECUTE ON FUNCTION setting_saved(uuid, text, text[], jsonb, jsonb) FROM public, anon, authenticated, service_role;

-- ============================================================
-- 3. The writes. All of them: lock, ask who may, compare, and only then write with
--    the function that did it before. They return {status, versions}:
--      saved, already_done
--      conflict   nothing written; with {fields, was_saved, current}
-- ============================================================

-- The rate of p_currency, the one the page showed.
CREATE OR REPLACE FUNCTION save_trip_rate(p_request_id uuid, p_versions jsonb, p_earlier uuid[], p_trip_id uuid, p_currency text, p_rate numeric)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_trip   trips%ROWTYPE;
  v_target text := 'trip:' || p_trip_id;
  v_answer jsonb;
BEGIN
  SELECT * INTO v_trip FROM trips WHERE id = p_trip_id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = p_trip_id AND user_id = auth.uid()) THEN RAISE EXCEPTION 'NOT_MEMBER'; END IF;
  IF p_currency IS NULL THEN RAISE EXCEPTION 'INVALID_CURRENCY'; END IF;
  IF p_rate IS NULL OR p_rate = 'NaN' OR round(p_rate, 4) <= 0 THEN RAISE EXCEPTION 'INVALID_RATE'; END IF;

  v_answer := judge_setting(p_request_id, p_versions, p_earlier, v_target, '{rate}',
    CASE WHEN v_trip.foreign_currency = p_currency AND v_trip.exchange_rate = round(p_rate, 4) THEN '{rate}'::text[] END, v_trip.setting_versions);
  IF v_answer ->> 'status' = 'conflict' THEN RETURN v_answer || jsonb_build_object('current', trip_settings_now(p_trip_id)); END IF;
  IF v_answer ->> 'status' <> 'write' THEN RETURN v_answer - 'own'; END IF;
  -- Not a late request, but one that names another currency than the ledger has
  IF v_trip.foreign_currency IS DISTINCT FROM p_currency THEN RAISE EXCEPTION 'CURRENCY_CHANGED'; END IF;

  PERFORM update_trip_exchange_rate(p_trip_id, round(p_rate, 4));
  UPDATE trips SET exchange_rate = exchange_rate WHERE id = p_trip_id RETURNING * INTO v_trip;
  RETURN setting_saved(p_request_id, v_target, '{rate}', v_answer -> 'own', v_trip.setting_versions);
END;
$$;

-- Starts or switches the foreign currency, together with its rate.
CREATE OR REPLACE FUNCTION save_trip_currency(p_request_id uuid, p_versions jsonb, p_earlier uuid[], p_trip_id uuid, p_currency text, p_rate numeric)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_trip   trips%ROWTYPE;
  v_target text := 'trip:' || p_trip_id;
  v_answer jsonb;
BEGIN
  SELECT * INTO v_trip FROM trips WHERE id = p_trip_id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = p_trip_id AND user_id = auth.uid()) THEN RAISE EXCEPTION 'NOT_MEMBER'; END IF;
  -- update_trip_currency would take NULL for "no foreign currency"
  IF p_currency IS NULL THEN RAISE EXCEPTION 'INVALID_CURRENCY'; END IF;
  IF p_rate IS NULL OR p_rate = 'NaN' OR round(p_rate, 4) <= 0 THEN RAISE EXCEPTION 'INVALID_RATE'; END IF;

  v_answer := judge_setting(p_request_id, p_versions, p_earlier, v_target, '{rate}',
    CASE WHEN v_trip.foreign_currency = p_currency AND v_trip.exchange_rate = round(p_rate, 4) THEN '{rate}'::text[] END, v_trip.setting_versions);
  IF v_answer ->> 'status' = 'conflict' THEN RETURN v_answer || jsonb_build_object('current', trip_settings_now(p_trip_id)); END IF;
  IF v_answer ->> 'status' <> 'write' THEN RETURN v_answer - 'own'; END IF;

  -- Somebody else started this very currency meanwhile, and spent: only the rate is left to set
  IF v_trip.foreign_currency = p_currency AND EXISTS (SELECT 1 FROM expenses WHERE trip_id = p_trip_id) THEN
    PERFORM update_trip_exchange_rate(p_trip_id, round(p_rate, 4));
  ELSE
    PERFORM update_trip_currency(p_trip_id, p_currency, round(p_rate, 4));
  END IF;
  UPDATE trips SET exchange_rate = exchange_rate WHERE id = p_trip_id RETURNING * INTO v_trip;
  RETURN setting_saved(p_request_id, v_target, '{rate}', v_answer -> 'own', v_trip.setting_versions);
END;
$$;

-- p_changes: any of name, type and dates {start, end}. What is not in it is left
-- alone, so two devices can change different ones. Trip creator only.
CREATE OR REPLACE FUNCTION save_trip_info(p_request_id uuid, p_versions jsonb, p_earlier uuid[], p_trip_id uuid, p_changes jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_trip   trips%ROWTYPE;
  v_target text := 'trip:' || p_trip_id;
  v_fields text[];
  v_name   text := trim(p_changes ->> 'name');
  v_type   text := p_changes ->> 'type';
  v_start  date := (p_changes #>> '{dates,start}')::date;
  v_end    date := (p_changes #>> '{dates,end}')::date;
  v_answer jsonb;
BEGIN
  SELECT * INTO v_trip FROM trips WHERE id = p_trip_id AND created_by = auth.uid() FOR UPDATE;
  IF v_trip.id IS NULL THEN RAISE EXCEPTION 'NOT_OWNER'; END IF;

  IF jsonb_typeof(p_changes) IS DISTINCT FROM 'object' OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_changes) k WHERE k NOT IN ('name', 'type', 'dates')) THEN
    RAISE EXCEPTION 'INVALID_CHANGES';
  END IF;
  SELECT array_agg(k) INTO v_fields FROM jsonb_object_keys(p_changes) k;
  IF p_changes ? 'name' AND coalesce(v_name, '') = '' THEN RAISE EXCEPTION 'EMPTY_NAME'; END IF;
  IF p_changes ? 'type' AND v_type IS NULL THEN RAISE EXCEPTION 'INVALID_CHANGES'; END IF;
  -- Without a date has to be said, not left out
  IF p_changes ? 'dates' AND NOT coalesce(p_changes -> 'dates' ?& ARRAY['start', 'end'], false) THEN RAISE EXCEPTION 'INVALID_CHANGES'; END IF;

  v_answer := judge_setting(p_request_id, p_versions, p_earlier, v_target, v_fields, array_remove(ARRAY[
    CASE WHEN v_trip.name = v_name THEN 'name' END,
    CASE WHEN v_trip.type = v_type THEN 'type' END,
    CASE WHEN v_trip.start_date IS NOT DISTINCT FROM v_start AND v_trip.end_date IS NOT DISTINCT FROM v_end THEN 'dates' END
  ], NULL), v_trip.setting_versions);
  IF v_answer ->> 'status' = 'conflict' THEN RETURN v_answer || jsonb_build_object('current', trip_settings_now(p_trip_id)); END IF;
  IF v_answer ->> 'status' <> 'write' THEN RETURN v_answer - 'own'; END IF;

  -- One by one, not update_trip_info: a column that is named gets a new version.
  IF 'name' = ANY (v_fields) THEN UPDATE trips SET name = v_name WHERE id = p_trip_id; END IF;
  IF 'type' = ANY (v_fields) THEN UPDATE trips SET type = v_type WHERE id = p_trip_id; END IF;
  IF 'dates' = ANY (v_fields) THEN UPDATE trips SET start_date = v_start, end_date = v_end WHERE id = p_trip_id; END IF;
  SELECT * INTO v_trip FROM trips WHERE id = p_trip_id;
  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (p_trip_id, auth.uid(), 'trip.info_updated', jsonb_build_object('name', v_trip.name));
  RETURN setting_saved(p_request_id, v_target, v_fields, v_answer -> 'own', v_trip.setting_versions);
END;
$$;

-- What a blocked request is told. No permission check: internal.
CREATE OR REPLACE FUNCTION trip_settings_now(p_trip_id uuid)
RETURNS jsonb LANGUAGE sql STABLE
SET search_path = public
AS $$
  SELECT jsonb_build_object('name', t.name, 'type', t.type, 'start', t.start_date, 'end', t.end_date,
                            'currency', t.foreign_currency, 'rate', t.exchange_rate,
                            'has_expenses', EXISTS (SELECT 1 FROM expenses WHERE trip_id = t.id))
  FROM trips t WHERE t.id = p_trip_id;
$$;
REVOKE EXECUTE ON FUNCTION trip_settings_now(uuid) FROM public, anon, authenticated, service_role;

-- Trip creator only; set_trip_manager decides who can be one.
CREATE OR REPLACE FUNCTION save_trip_manager(p_request_id uuid, p_versions jsonb, p_earlier uuid[], p_trip_id uuid, p_user_id uuid, p_manager boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner  uuid;
  v_member trip_members%ROWTYPE;
  v_target text := 'member:' || p_trip_id || ':' || p_user_id;
  v_answer jsonb;
BEGIN
  -- In the order of set_trip_manager
  SELECT created_by INTO v_owner FROM trips WHERE id = p_trip_id FOR UPDATE;
  PERFORM 1 FROM profiles WHERE id = p_user_id FOR SHARE;
  SELECT * INTO v_member FROM trip_members WHERE trip_id = p_trip_id AND user_id = p_user_id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = p_trip_id AND user_id = auth.uid()) THEN RAISE EXCEPTION 'NOT_MEMBER'; END IF;
  IF v_owner IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'NOT_OWNER'; END IF;
  IF p_manager IS NULL THEN RAISE EXCEPTION 'INVALID_VALUE'; END IF;
  IF v_member.user_id IS NULL THEN RAISE EXCEPTION 'TARGET_UNAVAILABLE'; END IF;

  v_answer := judge_setting(p_request_id, p_versions, p_earlier, v_target, '{manager}',
    CASE WHEN v_member.is_manager = p_manager THEN '{manager}'::text[] END, v_member.setting_versions);
  IF v_answer ->> 'status' = 'conflict' THEN RETURN v_answer || jsonb_build_object('current', jsonb_build_object('manager', v_member.is_manager)); END IF;
  IF v_answer ->> 'status' <> 'write' THEN RETURN v_answer - 'own'; END IF;

  PERFORM set_trip_manager(p_trip_id, p_user_id, p_manager);
  UPDATE trip_members SET is_manager = is_manager WHERE trip_id = p_trip_id AND user_id = p_user_id RETURNING * INTO v_member;
  RETURN setting_saved(p_request_id, v_target, '{manager}', v_answer -> 'own', v_member.setting_versions);
END;
$$;

-- My own display name, or that of a 臨時成員 in a trip of mine.
CREATE OR REPLACE FUNCTION save_profile_name(p_request_id uuid, p_versions jsonb, p_earlier uuid[], p_user_id uuid, p_name text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_profile profiles%ROWTYPE;
  v_target  text := 'profile:' || p_user_id;
  v_name    text := trim(p_name);
  v_answer  jsonb;
BEGIN
  -- Trip row first (0029), then read: the member may just have been bound.
  PERFORM 1 FROM trips WHERE id = (SELECT offline_trip_id FROM profiles WHERE id = p_user_id) FOR UPDATE;
  SELECT * INTO v_profile FROM profiles WHERE id = p_user_id FOR NO KEY UPDATE;
  IF v_profile.offline_trip_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = v_profile.offline_trip_id AND user_id = auth.uid()) THEN RAISE EXCEPTION 'NOT_MEMBER'; END IF;
  ELSIF v_profile.id IS DISTINCT FROM auth.uid() OR v_profile.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;
  IF coalesce(v_name, '') = '' THEN RAISE EXCEPTION 'INVALID_NAME'; END IF;

  v_answer := judge_setting(p_request_id, p_versions, p_earlier, v_target, '{name}',
    CASE WHEN v_profile.display_name = v_name THEN '{name}'::text[] END, v_profile.setting_versions);
  IF v_answer ->> 'status' = 'conflict' THEN RETURN v_answer || jsonb_build_object('current', jsonb_build_object('name', v_profile.display_name)); END IF;
  IF v_answer ->> 'status' <> 'write' THEN RETURN v_answer - 'own'; END IF;

  IF v_profile.offline_trip_id IS NOT NULL THEN PERFORM rename_offline_member(p_user_id, v_name);
  ELSE UPDATE profiles SET display_name = v_name WHERE id = p_user_id; END IF;
  UPDATE profiles SET display_name = display_name WHERE id = p_user_id RETURNING * INTO v_profile;
  RETURN setting_saved(p_request_id, v_target, '{name}', v_answer -> 'own', v_profile.setting_versions);
END;
$$;

-- My payment account with its version, from one moment. {account: null} = none.
CREATE OR REPLACE FUNCTION my_payment_account()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'account', (SELECT jsonb_build_object('bank_code', bank_code, 'account_number', account_number, 'account_holder', account_holder)
                FROM payment_accounts WHERE user_id = auth.uid()),
    'versions', jsonb_build_object('payment', coalesce((SELECT version FROM payment_account_versions WHERE user_id = auth.uid()), 0)))
  WHERE auth.uid() IS NOT NULL;
$$;

-- p_account {bank_code, account_number, account_holder}, always as a whole:
-- a holder from one and a number from another would be nobody's account.
CREATE OR REPLACE FUNCTION save_payment_account(p_request_id uuid, p_versions jsonb, p_earlier uuid[], p_account jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now    jsonb;
  v_answer jsonb;
BEGIN
  IF jsonb_typeof(p_account) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'INVALID_ACCOUNT'; END IF;
  v_now := lock_payment_account();
  v_answer := judge_setting(p_request_id, p_versions, p_earlier, 'payment', '{payment}',
    CASE WHEN v_now -> 'account' = jsonb_build_object('bank_code', p_account ->> 'bank_code', 'account_number', p_account ->> 'account_number',
                                                      'account_holder', p_account ->> 'account_holder') THEN '{payment}'::text[] END, v_now -> 'versions');
  IF v_answer ->> 'status' = 'conflict' THEN RETURN v_answer || jsonb_build_object('current', v_now -> 'account'); END IF;
  IF v_answer ->> 'status' <> 'write' THEN RETURN v_answer - 'own'; END IF;

  INSERT INTO payment_accounts AS a (user_id, bank_code, account_number, account_holder, updated_at)
  VALUES (auth.uid(), p_account ->> 'bank_code', p_account ->> 'account_number', p_account ->> 'account_holder', now())
  ON CONFLICT (user_id) DO UPDATE SET bank_code = EXCLUDED.bank_code, account_number = EXCLUDED.account_number,
                                      account_holder = EXCLUDED.account_holder, updated_at = EXCLUDED.updated_at;
  RETURN setting_saved(p_request_id, 'payment', '{payment}', v_answer -> 'own', my_payment_account() -> 'versions');
END;
$$;

CREATE OR REPLACE FUNCTION drop_payment_account(p_request_id uuid, p_versions jsonb, p_earlier uuid[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now    jsonb;
  v_answer jsonb;
BEGIN
  v_now := lock_payment_account();
  v_answer := judge_setting(p_request_id, p_versions, p_earlier, 'payment', '{payment}',
    CASE WHEN jsonb_typeof(v_now -> 'account') = 'null' THEN '{payment}'::text[] END, v_now -> 'versions');
  IF v_answer ->> 'status' = 'conflict' THEN RETURN v_answer || jsonb_build_object('current', v_now -> 'account'); END IF;
  IF v_answer ->> 'status' <> 'write' THEN RETURN v_answer - 'own'; END IF;

  DELETE FROM payment_accounts WHERE user_id = auth.uid();
  -- Also when there was none to delete
  UPDATE payment_account_versions SET version = nextval('setting_version_seq') WHERE user_id = auth.uid();
  RETURN setting_saved(p_request_id, 'payment', '{payment}', v_answer -> 'own', my_payment_account() -> 'versions');
END;
$$;

-- Makes every other write of my payment account wait, and says what it is then.
-- In the order of a direct write and of an account deletion: profile, account, version.
CREATE OR REPLACE FUNCTION lock_payment_account()
RETURNS jsonb LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  PERFORM 1 FROM profiles WHERE id = auth.uid() AND deleted_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_ALLOWED'; END IF;
  PERFORM 1 FROM payment_accounts WHERE user_id = auth.uid() FOR UPDATE;
  INSERT INTO payment_account_versions (user_id, version) VALUES (auth.uid(), 0) ON CONFLICT DO NOTHING;
  PERFORM 1 FROM payment_account_versions WHERE user_id = auth.uid() FOR UPDATE;
  RETURN my_payment_account();
END;
$$;
REVOKE EXECUTE ON FUNCTION lock_payment_account() FROM public, anon, authenticated, service_role;

DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT oid::regprocedure FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN
    ('save_trip_rate', 'save_trip_currency', 'save_trip_info', 'save_trip_manager', 'save_profile_name',
     'my_payment_account', 'save_payment_account', 'drop_payment_account')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM public, anon', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f);
  END LOOP;
END $$;

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
