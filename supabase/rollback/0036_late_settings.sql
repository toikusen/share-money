-- Undoes 0036. Put the previous website back first; 0035, 0034 and 0033 only after this.
-- Kept, because the previous website works with them and they must not start over
-- once 0036 is back: setting_versions with its triggers, setting_version_seq,
-- payment_account_versions and setting_requests. No row is touched.
DROP FUNCTION IF EXISTS save_trip_rate(uuid, jsonb, uuid[], uuid, text, numeric);
DROP FUNCTION IF EXISTS save_trip_currency(uuid, jsonb, uuid[], uuid, text, numeric);
DROP FUNCTION IF EXISTS save_trip_info(uuid, jsonb, uuid[], uuid, jsonb);
DROP FUNCTION IF EXISTS save_trip_manager(uuid, jsonb, uuid[], uuid, uuid, boolean);
DROP FUNCTION IF EXISTS save_profile_name(uuid, jsonb, uuid[], uuid, text);
DROP FUNCTION IF EXISTS save_payment_account(uuid, jsonb, uuid[], jsonb);
DROP FUNCTION IF EXISTS drop_payment_account(uuid, jsonb, uuid[]);
DROP FUNCTION IF EXISTS lock_payment_account();
DROP FUNCTION IF EXISTS my_payment_account();
DROP FUNCTION IF EXISTS trip_settings_now(uuid);
DROP FUNCTION IF EXISTS judge_setting(uuid, jsonb, uuid[], text, text[], text[], jsonb);
DROP FUNCTION IF EXISTS setting_saved(uuid, text, text[], jsonb, jsonb);
DROP FUNCTION IF EXISTS pick_settings(jsonb, text[]);
DROP TRIGGER IF EXISTS profiles_drop_payment_account ON profiles;
DROP FUNCTION IF EXISTS drop_payment_of_deleted();
NOTIFY pgrst, 'reload schema';
