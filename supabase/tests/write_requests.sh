#!/usr/bin/env bash
# SHARE-OFFLINE-1: 0033 records a form at most once, also with two connections
# at the same time, and can be rolled back and applied again. Run through
# run_local.sh:  supabase/tests/run_local.sh write_requests
# Never points at a remote database.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
UP="$ROOT/supabase/migrations/0033_write_requests.sql"
DOWN="$ROOT/supabase/rollback/0033_write_requests.sql"
export PGDATABASE=write_requests
OUT="$(mktemp -d "${TMPDIR:-/tmp}/sm-writes.XXXXXX")"; trap 'rm -rf "$OUT"' EXIT

sql() { psql -Atq -v ON_ERROR_STOP=1 "$@"; }
n=0
is() { if [[ "$2" == "$3" ]]; then n=$((n + 1)); echo "ok    $1"; else echo "FAIL  $1: got [$2], want [$3]"; exit 1; fi; }
# as <user number> <sql>: runs as that signed-in person, prints the result or the error
as() { psql -Atq 2>&1 -c "SET ROLE authenticated" -c "SELECT set_config('request.jwt.claims', json_build_object('sub', id($1))::text, false)" -c "$2" | tail -n +2 | sed 's/^ERROR:  //' | head -1; }
spend() { echo "SELECT create_expense_once(id($1), id(100), 'x', $2, 'TWD', id(1), '2026-01-01T00:00Z', jsonb_build_array(jsonb_build_object('user_id', id(1), 'amount', $2)), NULL)"; }
repay() { echo "SELECT create_settlement_once(id($1), id(100), id(2), $2, 'TWD', '2026-01-01T00:00Z')"; }
rows() { sql -c "SELECT count(*) || ':' || trim_scale(coalesce(sum(amount), 0)) FROM expenses"; }

sql >/dev/null <<'SQL'
CREATE FUNCTION id(n int) RETURNS uuid LANGUAGE sql AS $$ SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
INSERT INTO auth.users (id, email) SELECT id(n), n || '@smoke.test' FROM generate_series(1, 3) n;
INSERT INTO trips (id, name, created_by) VALUES (id(100), 'trip', id(1));
INSERT INTO trip_members (trip_id, user_id) SELECT id(100), id(n) FROM generate_series(1, 2) n;
SQL

is "first time" "$(as 1 "$(spend 1 30)") $(rows)" "created 1:30"
is "again" "$(as 1 "$(spend 1 30)") $(rows)" "already_done 1:30"
is "another time zone" "$(PGTZ=Asia/Tokyo as 1 "$(spend 1 30)") $(rows)" "already_done 1:30"
is "changed amount" "$(as 1 "$(spend 1 40)") $(rows)" "changed 1:30"
is "logged once" "$(sql -c "SELECT count(*) FROM activity_logs WHERE action = 'expense.created'")" 1
is "a new form with the same content" "$(as 1 "$(spend 2 30)") $(rows)" "created 2:60"
is "somebody else's id is not mine" "$(as 2 "SELECT write_request_recorded(id(1))") $(as 1 "SELECT write_request_recorded(id(1))")" "f t"
is "a settlement" "$(as 1 "$(repay 3 5)") $(as 1 "$(repay 3 5)") $(as 1 "$(repay 3 6)") $(rows)" "created already_done changed 3:65"
is "an id used for an expense" "$(as 1 "$(repay 1 30)") $(rows)" "changed 3:65"

is "refused" "$(as 1 "$(repay 4 -5)") $(as 1 "SELECT write_request_recorded(id(4))") $(rows)" "INVALID_AMOUNT f 3:65"
is "a refusal gives the id back" "$(as 1 "$(repay 4 5)") $(rows)" "created 4:70"
is "not a member" "$(as 3 "$(spend 5 30)") $(rows)" "NOT_MEMBER 4:70"
is "unknown trip" "$(as 1 "SELECT create_settlement_once(id(6), id(999), id(2), 5, 'TWD', now())")" NOT_MEMBER
is "no id" "$(as 1 "SELECT create_settlement_once(NULL, id(100), id(2), 5, 'TWD', now())")" REQUEST_ID_REQUIRED

EXPENSE="$(sql -c "SELECT expense_id FROM write_requests WHERE request_id = id(2)")"
as 1 "SELECT delete_expense('$EXPENSE')" >/dev/null
is "a late request does not bring a deleted one back" "$(as 1 "$(spend 2 30)") $(rows)" "already_done 3:40"

# Two at once: the first holds its transaction open while the second arrives.
race() { # <end of the first transaction> <id>
  psql -Atq -v ON_ERROR_STOP=1 >/dev/null 2>&1 <<SQL &
SELECT set_config('request.jwt.claims', json_build_object('sub', id(1))::text, false);
BEGIN; $(spend "$2" 7); SELECT pg_sleep(1.5); $1;
SQL
  sleep 0.5; as 1 "$(spend "$2" 7)"; wait
}
is "two at once" "$(race COMMIT 7) $(rows)" "already_done 4:47"
is "two at once, the first fails" "$(race ROLLBACK 8) $(rows)" "created 5:54"

is "the table is closed" "$(as 1 'SELECT count(*) FROM write_requests')" "permission denied for table write_requests"
is "so is the helper" "$(as 1 "SELECT claim_write_request(id(9), id(100), 'x')")" "permission denied for function claim_write_request"
is "old pages keep working" "$(as 1 "SELECT create_settlement(id(100), id(2), 1, 'TWD', now(), id(1)) IS NOT NULL")" t

BEFORE="$(rows)"; schema() { pg_dump --schema-only --no-comments | grep -vE '^(--|\\(un)?restrict|$)'; }
schema >"$OUT/before"
sql -1 -f "$DOWN"
is "rollback touches no expense" "$(rows)" "$BEFORE"
is "rollback removes the functions" "$(sql -c "SELECT count(*) FROM pg_proc WHERE proname IN ('create_expense_once', 'create_settlement_once', 'write_request_recorded', 'claim_write_request')")" 0
sql -1 -f "$UP" 2>/dev/null
schema >"$OUT/after"
is "applied again: same schema" "$(diff "$OUT/before" "$OUT/after" >/dev/null && echo same)" same
is "and the ids are still known" "$(as 1 "$(spend 1 30)") $(rows)" "already_done $BEFORE"
sql -c "SET request.jwt.claims = ''" -c "DELETE FROM trips" >/dev/null
is "deleting the ledger takes them along" "$(sql -c 'SELECT count(*) FROM write_requests')" 0
echo "ALL PASS"
