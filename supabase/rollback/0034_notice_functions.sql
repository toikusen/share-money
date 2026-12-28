-- Undoes 0034. Put the previous website back first: it calls the functions these
-- wrapped, which are still there. No row is touched.
DROP FUNCTION IF EXISTS record_settlement(uuid, uuid, uuid, numeric, text, timestamptz, uuid);
DROP FUNCTION IF EXISTS confirm_settlement(uuid);
DROP FUNCTION IF EXISTS remove_expense(uuid);
DROP FUNCTION IF EXISTS change_expense(uuid, text, numeric, text, uuid, timestamptz, jsonb, text);
DROP FUNCTION IF EXISTS notice_ledger(uuid);
DROP FUNCTION IF EXISTS notice_record(uuid);
NOTIFY pgrst, 'reload schema';
