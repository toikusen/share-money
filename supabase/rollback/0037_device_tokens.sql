-- Undoes 0037. Put the previous website back first; 0036 and older only after this.
-- Removes the saved phones: the app saves its own again at the next start.
-- apns_provider_tokens stays: Apple refuses a new token within 20 minutes, also once
-- 0037 is back. What is in it is worthless after an hour.
-- Dropping the trigger needs profiles for a moment: rather fail than queue up everybody.
SET lock_timeout = '5s';
DROP TRIGGER IF EXISTS profiles_drop_devices ON profiles;
DROP FUNCTION IF EXISTS drop_devices_of_deleted();
DROP FUNCTION IF EXISTS save_device_token(text, text, text);
DROP FUNCTION IF EXISTS forget_device_token(text);
DROP FUNCTION IF EXISTS apns_outbox(uuid[], jsonb);
DROP FUNCTION IF EXISTS share_provider_token(text, text, timestamptz);
DROP TABLE IF EXISTS device_tokens;
RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
