-- Undoes 0033. Put the previous website back first.
-- write_requests stays: with the ids gone, a page still open could record the
-- same form twice once 0033 is back.
DROP FUNCTION IF EXISTS create_expense_once(uuid, uuid, text, numeric, text, uuid, timestamptz, jsonb, text);
DROP FUNCTION IF EXISTS create_settlement_once(uuid, uuid, uuid, numeric, text, timestamptz, uuid);
DROP FUNCTION IF EXISTS write_request_recorded(uuid);
DROP FUNCTION IF EXISTS claim_write_request(uuid, uuid, text);
NOTIFY pgrst, 'reload schema';
