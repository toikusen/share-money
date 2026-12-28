#!/usr/bin/env bash
# SHARE-NOTIFY-1: 0034 on top of 0033 alone: what the four writes answer, also
# with two connections at once, who may call them, and the rollback. Run through
# run_local.sh:  supabase/tests/run_local.sh notice_functions
# before_0034 = every migration up to 0033. Never points at a remote database.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
UP="$ROOT/supabase/migrations/0034_notice_functions.sql"
DOWN="$ROOT/supabase/rollback/0034_notice_functions.sql"
export PGDATABASE=before_0034
OUT="$(mktemp -d "${TMPDIR:-/tmp}/sm-notice.XXXXXX")"; trap 'rm -rf "$OUT"' EXIT

sql() { psql -Atq -v ON_ERROR_STOP=1 "$@"; }
n=0
is() { if [[ "$2" == "$3" ]]; then n=$((n + 1)); echo "ok    $1"; else echo "FAIL  $1: got [$2], want [$3]"; exit 1; fi; }
# as <user number> <sql>: runs as that signed-in person, prints the result or the error
as() { psql -Atq 2>&1 -c "SET ROLE authenticated" -c "SELECT set_config('request.jwt.claims', json_build_object('sub', id($1))::text, false)" -c "$2" | tail -n +2 | sed 's/^ERROR:  //' | head -1; }
schema() { pg_dump --schema-only --no-comments | grep -vE '^(--|\\(un)?restrict|$)'; }
rows() { sql -c "SELECT md5(coalesce(string_agg(x::text, '' ORDER BY x::text), '')) FROM (SELECT to_jsonb(e) x FROM expenses e UNION ALL SELECT to_jsonb(s) FROM expense_splits s UNION ALL SELECT to_jsonb(l) FROM activity_logs l) d"; }
split() { echo "jsonb_build_array(jsonb_build_object('user_id', id($1), 'amount', $2))"; }
spend() { sql -c "SELECT set_config('request.jwt.claims', json_build_object('sub', id(1))::text, false)" -c "SELECT create_expense_with_splits(id(100), 'ramen', $1, 'TWD', id(1), '2026-01-01T00:00Z', $(split 2 "$1"))" | tail -1; }
change() { echo "SELECT (r #>> '{before,amount}') || '>' || (r #>> '{after,amount}') || ' ' || (r #>> '{after,expense_splits,0,user_id}' = id($3)::text) || ' ' || (r->>'actor' = id(1)::text) FROM change_expense('$1', 'ramen', $2, 'TWD', id(1), '2026-01-01T00:00Z', $(split "$3" "$2")) r"; }
remove() { echo "SELECT coalesce((r #>> '{before,amount}') || ' ' || (r #>> '{before,expense_splits,0,approval_status}'), 'nothing') FROM remove_expense('$1') r"; }
# <request> <to> <amount> [from]
repay() { echo "SELECT (r->>'status') || ' ' || coalesce(jsonb_array_length(r #> '{ledger,records}')::text, '-') FROM record_settlement(id($1), id(100), id($2), $3, 'TWD', '2026-01-01T00:00Z', id(${4:-1})) r"; }
expense_of() { sql -c "SELECT expense_id FROM write_requests WHERE request_id = id($1)"; }
# How many repayments still wait in the ledger this confirmation saw
confirm() { echo "SELECT CASE WHEN r IS NULL THEN 'nothing' ELSE (SELECT count(*) FROM jsonb_array_elements(r #> '{ledger,records}') e WHERE e #>> '{expense_splits,0,approval_status}' = 'pending')::text END FROM confirm_settlement('$1') r"; }

sql >/dev/null <<'SQL'
CREATE FUNCTION id(n int) RETURNS uuid LANGUAGE sql AS $$ SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
INSERT INTO auth.users (id, email) SELECT id(n), n || '@smoke.test' FROM generate_series(1, 4) n;
INSERT INTO trips (id, name, created_by) VALUES (id(100), 'trip', id(1));
INSERT INTO trip_members (trip_id, user_id) SELECT id(100), id(n) FROM generate_series(1, 3) n;
INSERT INTO profiles (id, display_name, offline_trip_id) VALUES (id(50), 'mom', id(100));
INSERT INTO trip_members (trip_id, user_id) VALUES (id(100), id(50));
SQL
E="$(spend 30)"; schema >"$OUT/before"; ROWS="$(rows)"
sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/up"
sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/again"
is "applied after 0033 alone: no row changed" "$(rows)" "$ROWS"
is "running it again changes nothing" "$(diff "$OUT/up" "$OUT/again" >/dev/null && echo same)" same
is "only adds" "$(diff "$OUT/before" "$OUT/up" | grep -c '^<' || true)" 0

# ---------- who may ----------
for call in "$(change "$E" 40 2)" "$(remove "$E")"; do
  is "not a member" "$(as 4 "$call")" NOT_OWNER
  is "a member who did not record it" "$(as 2 "$call")" NOT_OWNER
done
is "a repayment by somebody outside" "$(as 4 "$(repay 1 2 5 4)")" NOT_MEMBER
is "a confirmation of an expense" "$(as 4 "$(confirm "$E")")" nothing
is "nothing happened" "$(rows)" "$ROWS"
is "signed out: none of them" "$(sql -c "SELECT count(*) FROM pg_proc WHERE proname IN ('change_expense', 'remove_expense', 'confirm_settlement', 'record_settlement') AND NOT has_function_privilege('anon', oid, 'EXECUTE') AND has_function_privilege('authenticated', oid, 'EXECUTE') AND prosecdef")" 4
for f in "notice_record('$E')" "notice_ledger(id(100))"; do
  is "a member cannot call ${f%%(*}" "$(as 1 "SELECT $f")" "permission denied for function ${f%%(*}"
done

# ---------- change and delete ----------
is "changed: before and after" "$(as 1 "$(change "$E" 40 3)")" "30.00>40.00 true true"
is "sent again: no difference left" "$(as 1 "$(change "$E" 40 3)")" "40.00>40.00 true true"
# race <sql of user 1, held open> <user> <sql>: prints what the second one is told
race() {
  psql -Atq -v ON_ERROR_STOP=1 >"$OUT/first" 2>&1 <<SQL &
SELECT set_config('request.jwt.claims', json_build_object('sub', id(${4:-1}))::text, false);
BEGIN; $1; SELECT pg_sleep(1); COMMIT;
SQL
  sleep 0.4; as "$2" "$3"; wait
}
is "two changes at once: the second starts from the first" "$(race "$(change "$E" 50 2)" 1 "$(change "$E" 60 2)")" "50.00>60.00 true true"
is "deleted twice at once: only one did it" "$(race "$(remove "$E")" 1 "$(remove "$E")") / $(sed -n 2p "$OUT/first")" "nothing / 60.00 approved"
is "and logged once" "$(sql -c "SELECT count(*) FROM activity_logs WHERE action = 'expense.deleted'")" 1

# ---------- repayments ----------
is "to an account: waits, no ledger" "$(as 1 "$(repay 10 2 5)")" "created -"
is "sent again" "$(as 1 "$(repay 10 2 5)")" "already_done -"
is "sent again to the function of 0033" "$(as 1 "SELECT create_settlement_once(id(10), id(100), id(2), 5, 'TWD', '2026-01-01T00:00Z', id(1))")" already_done
is "with a 臨時成員: counts at once" "$(as 1 "$(repay 11 50 7)")" "created 2"
is "that one sent again" "$(as 1 "$(repay 11 50 7)")" "already_done -"
as 1 "$(repay 12 3 6)" >/dev/null
A="$(expense_of 10)"; B="$(expense_of 12)"
is "somebody else's repayment" "$(as 3 "$(confirm "$A")")" nothing
is "the last two confirmed at once: only the second sees none waiting" "$(race "$(confirm "$A")" 3 "$(confirm "$B")" 2) / $(sed -n 2p "$OUT/first")" "0 / 1"
is "confirmed again" "$(as 3 "$(confirm "$B")")" nothing
is "a confirmed one stays" "$(as 1 "$(remove "$B")")" SETTLEMENT_CONFIRMED
as 1 "$(repay 13 2 8)" >/dev/null; C="$(expense_of 13)"; as 2 "SELECT reject_expense('$C')" >/dev/null
is "a refused one: says so" "$(as 1 "$(remove "$C")")" "8.00 rejected"

# ---------- rollback ----------
ROWS="$(rows)"
sql -1 -f "$DOWN"; schema >"$OUT/down"
is "rollback: back to 0033, no row touched" "$(diff "$OUT/before" "$OUT/down" >/dev/null && echo same) $(rows)" "same $ROWS"
sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/up2"
is "applied once more" "$(diff "$OUT/up" "$OUT/up2" >/dev/null && echo same)" same
echo "ALL PASS"
