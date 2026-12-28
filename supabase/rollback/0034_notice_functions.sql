-- Undoes 0034. No row is touched. Order: website, then 0034, then 0033 (only if
-- that goes as well). The previous website calls the functions these wrapped,
-- which are still there; record_settlement needs 0033 for as long as it exists.
DROP FUNCTION IF EXISTS record_settlement(uuid, uuid, uuid, numeric, text, timestamptz, uuid);
DROP FUNCTION IF EXISTS confirm_settlement(uuid);
DROP FUNCTION IF EXISTS remove_expense(uuid);
DROP FUNCTION IF EXISTS change_expense(uuid, text, numeric, text, uuid, timestamptz, jsonb, text);
DROP FUNCTION IF EXISTS notice_ledger(uuid);
DROP FUNCTION IF EXISTS notice_record(uuid);
NOTIFY pgrst, 'reload schema';
