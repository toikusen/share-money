#!/usr/bin/env bash
# SHARE-LATE-1: a request that arrives late does not replace what was saved after
# it. First shows on 0034 that it did, then applies 0035; also with two
# connections at once, who may call what, the rollback and applying it again.
# Run through run_local.sh:  supabase/tests/run_local.sh late_requests
# before_0035 = every migration up to 0034. Never points at a remote database.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
UP="$ROOT/supabase/migrations/0035_late_requests.sql"
DOWN="$ROOT/supabase/rollback/0035_late_requests.sql"
export PGDATABASE=before_0035
OUT="$(mktemp -d "${TMPDIR:-/tmp}/sm-late.XXXXXX")"; trap 'rm -rf "$OUT"' EXIT

sql() { psql -Atq -v ON_ERROR_STOP=1 "$@"; }
n=0
is() { if [[ "$2" == "$3" ]]; then n=$((n + 1)); echo "ok    $1"; else echo "FAIL  $1: got [$2], want [$3]"; exit 1; fi; }
# as <user number> <sql>: runs as that signed-in person, prints the result or the error
as() { psql -Atq 2>&1 -c "SET ROLE authenticated" -c "SELECT set_config('request.jwt.claims', json_build_object('sub', id($1))::text, false)" -c "$2" | tail -n +2 | sed 's/^ERROR:  //' | head -1; }
schema() { pg_dump --schema-only --no-comments | grep -vE '^(--|\\(un)?restrict|$)'; }
rows() { sql -c "SELECT md5(coalesce(string_agg(x::text, '' ORDER BY x::text), '')) FROM (SELECT to_jsonb(e) - 'version' x FROM expenses e UNION ALL SELECT to_jsonb(s) FROM expense_splits s UNION ALL SELECT to_jsonb(t) FROM trips t UNION ALL SELECT to_jsonb(l) FROM activity_logs l) d"; }
split() { echo "jsonb_build_array(jsonb_build_object('user_id', id($1), 'amount', $2))"; }
content() { echo "'ramen', $1, 'TWD', id(1), '2026-01-01T00:00Z', $(split "${2:-2}" "$1")"; }
spend() { sql -c "SELECT set_config('request.jwt.claims', json_build_object('sub', id(1))::text, false)" -c "SELECT create_expense_with_splits(id(100), $(content "$1"))" | tail -1; }
repay() { sql -c "SELECT set_config('request.jwt.claims', json_build_object('sub', id(1))::text, false)" -c "SELECT create_settlement(id(100), id(2), $1, 'TWD', '2026-01-01T00:00Z', id(1))" | tail -1; }
change() { echo "SELECT change_expense('$1', $(content "$2")) IS NOT NULL"; }
amount() { sql -c "SELECT trim_scale(amount) FROM expenses WHERE id = '$1'"; }
status() { sql -c "SELECT approval_status FROM expense_splits WHERE expense_id = '$1'"; }
version() { sql -c "SELECT version FROM expenses WHERE id = '$1'"; }
logs() { sql -c "SELECT count(*) FROM activity_logs WHERE action = '$1'"; }
# save <expense> <request> <version> <amount> [earlier request]: prints the status, and whether it was saved before
save() { echo "SELECT (r->>'status') || coalesce(' ' || (r->>'was_saved'), '') || coalesce(' now ' || trim_scale((r #>> '{current,amount}')::numeric), '') || coalesce(' ' || trim_scale((r #>> '{before,amount}')::numeric) || '>' || trim_scale((r #>> '{after,amount}')::numeric), '') FROM save_expense(id($2), $3, ARRAY[${5:+id($5)}]::uuid[], '$1', $(content "$4")) r"; }
drop() { echo "SELECT (r->>'status') || coalesce(' now ' || trim_scale((r #>> '{current,amount}')::numeric), '') || coalesce(' was ' || trim_scale((r #>> '{before,amount}')::numeric), '') FROM drop_expense('$1', $2) r"; }
reply() { echo "SELECT (r->>'status') || ' ' || (r->>'changed') || ' ' || (r ? 'ledger') FROM answer_settlement('$1', $2) r"; }
ledger() { echo "SELECT r->>'status' FROM create_trip_once(id($1), '$2', NULL, NULL, NULL, NULL, 'travel') r"; }
called() { sql -c "SELECT count(*) FROM trips WHERE name = '$1'"; }
# race <sql of user, held open> <end> <user> <sql> [first user]: prints what the second one is told
race() {
  psql -Atq -v ON_ERROR_STOP=1 >"$OUT/first" 2>&1 <<SQL &
SELECT set_config('request.jwt.claims', json_build_object('sub', id(${5:-1}))::text, false);
BEGIN; $1; SELECT pg_sleep(1); $2;
SQL
  sleep 0.4; as "$3" "$4"; wait
}

sql >/dev/null <<'SQL'
CREATE FUNCTION id(n int) RETURNS uuid LANGUAGE sql AS $$ SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
INSERT INTO auth.users (id, email) SELECT id(n), n || '@smoke.test' FROM generate_series(1, 4) n;
INSERT INTO trips (id, name, created_by) VALUES (id(100), 'trip', id(1));
INSERT INTO trip_members (trip_id, user_id) SELECT id(100), id(n) FROM generate_series(1, 3) n;
INSERT INTO profiles (id, display_name, offline_trip_id) VALUES (id(50), 'mom', id(100));
INSERT INTO trip_members (trip_id, user_id) VALUES (id(100), id(50));
SQL

# ---------- the problem, on 0034 ----------
E="$(spend 30)"; S="$(repay 5)"
as 1 "$(change "$E" 50)" >/dev/null; as 1 "$(change "$E" 40)" >/dev/null
is "0034: the edit that arrives last wins, however old" "$(amount "$E")" 40
as 2 "SELECT confirm_settlement('$S') IS NOT NULL" >/dev/null
is "0034: a late rejection turns a confirmed one around" "$(as 2 "SELECT reject_expense('$S')") $(status "$S")" "t rejected"
for i in 1 2; do as 1 "SELECT create_trip('twice')" >/dev/null; done
is "0034: a ledger sent twice is two" "$(called twice)" 2

# ---------- applying it ----------
ROWS="$(rows)"; schema >"$OUT/before"
sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/up"
sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/again"
is "applied: no row changed, every version is there" "$(rows) $(sql -c 'SELECT count(*) FROM expenses WHERE version IS NULL')" "$ROWS 0"
is "running it again changes nothing" "$(diff "$OUT/up" "$OUT/again" >/dev/null && echo same)" same

# ---------- edits ----------
E="$(spend 30)"; V="$(version "$E")"
is "saved, with before and after" "$(as 1 "$(save "$E" 1 "$V" 50)") $(amount "$E")" "saved 30>50 50"
V2="$(version "$E")"; ROWS="$(rows)"
is "sent again as it was: done, not blocked" "$(as 1 "$(save "$E" 1 "$V" 50)")" "already_done"
is "an older one arrives: blocked, told what it is now" "$(as 1 "$(save "$E" 2 "$V" 40)")" "conflict false now 50"
is "the same number with other content" "$(as 1 "$(save "$E" 1 "$V2" 45)")" "conflict false now 50"
is "none of them wrote or logged anything" "$(rows)" "$ROWS"
is "a blocked number is not used up" "$(as 1 "$(save "$E" 2 "$V2" 40)") $(amount "$E")" "saved 50>40 40"
is "sent again after somebody changed it: blocked, and it had been saved" "$(as 1 "$(save "$E" 1 "$V" 50)") $(amount "$E")" "conflict true now 40 40"

E="$(spend 30)"; V="$(version "$E")"
as 1 "$(save "$E" 11 "$V" 40)" >/dev/null
is "my form's first try got through, then the second: saved" "$(as 1 "$(save "$E" 12 "$V" 50 11)") $(amount "$E")" "saved 40>50 50"
is "and the first one again, late" "$(as 1 "$(save "$E" 11 "$V" 40)") $(amount "$E")" "conflict true now 50 50"
E="$(spend 30)"; V="$(version "$E")"
is "the second try alone" "$(as 1 "$(save "$E" 14 "$V" 50 13)")" "saved 30>50"
is "then the first one" "$(as 1 "$(save "$E" 13 "$V" 40)") $(amount "$E")" "conflict false now 50 50"
E="$(spend 30)"; V="$(version "$E")"
is "back to what it was, saved" "$(as 1 "$(save "$E" 16 "$V" 30 15)")" "saved 30>30"
is "then the change that was taken back" "$(as 1 "$(save "$E" 15 "$V" 40)") $(amount "$E")" "conflict false now 30 30"
OTHER="$(spend 30)"; as 1 "$(save "$OTHER" 17 1 60)" >/dev/null
is "an earlier number of another expense does not help" "$(sql -c "SELECT expense_version FROM write_requests WHERE request_id = id(17)" -c "SELECT version FROM expenses WHERE id = '$E'" | uniq | wc -l | tr -d ' ') $(as 1 "$(save "$E" 18 0 70 17)")" "1 conflict false now 30"
as 1 "$(change "$E" 80)" >/dev/null
is "the previous website's edit counts as well" "$(as 1 "$(save "$E" 19 "$V" 70 16)")" "conflict false now 80"

is "two at once: the second is blocked" "$(V="$(version "$E")"; race "$(save "$E" 20 "$V" 31)" COMMIT 1 "$(save "$E" 21 "$V" 32)") $(amount "$E")" "conflict false now 31 31"
is "two at once, the first fails" "$(V="$(version "$E")"; race "$(save "$E" 22 "$V" 33)" ROLLBACK 1 "$(save "$E" 23 "$V" 34)") $(amount "$E")" "saved 31>34 34"
is "the same one twice at once" "$(V="$(version "$E")"; race "$(save "$E" 24 "$V" 35)" COMMIT 1 "$(save "$E" 24 "$V" 35)") $(amount "$E")" "already_done 35"

# ---------- what must not loosen anything ----------
V="$(version "$E")"; ROWS="$(rows)"
is "no version" "$(as 1 "$(save "$E" 30 NULL 90)")" VERSION_REQUIRED
is "no number" "$(as 1 "$(save "$E" NULL "$V" 90)")" VERSION_REQUIRED
is "no list of earlier ones" "$(as 1 "SELECT save_expense(id(30), 1, NULL, '$E', $(content 90))->>'status'")" conflict
is "delete without a version" "$(as 1 "$(drop "$E" NULL)")" VERSION_REQUIRED
for v in "$V" 1; do
  is "somebody else, version $v: told nothing" "$(as 2 "$(save "$E" 30 "$v" 90)") $(as 4 "$(drop "$E" "$v")")" "NOT_OWNER NOT_OWNER"
done
is "a refusal gives the number back" "$(as 1 "SELECT save_expense(id(31), $V, NULL, '$E', 'x', 9, 'TWD', id(1), now(), $(split 2 8))") $(sql -c 'SELECT count(*) FROM write_requests WHERE request_id = id(31)')" "SPLIT_SUM_MISMATCH 0"
is "a settlement is not edited" "$(as 1 "$(save "$S" 32 1 9)")" SETTLEMENT_NOT_EDITABLE
is "nothing happened" "$(rows)" "$ROWS"
FUNCTIONS="'save_expense', 'drop_expense', 'answer_settlement', 'create_trip_once'"
is "signed out: none of them" "$(sql -c "SELECT count(*) FROM pg_proc WHERE proname IN ($FUNCTIONS) AND NOT has_function_privilege('anon', oid, 'EXECUTE') AND has_function_privilege('authenticated', oid, 'EXECUTE') AND prosecdef")" 4
is "the inner ones: nobody" "$(sql -c "SELECT count(*) FROM pg_proc WHERE proname IN ('expense_now', 'bump_expense_version', 'bump_version_of_splits') AND NOT has_function_privilege('anon', oid, 'EXECUTE') AND NOT has_function_privilege('authenticated', oid, 'EXECUTE')")" 3
is "the table is closed" "$(as 1 'SELECT count(*) FROM trip_requests')" "permission denied for table trip_requests"

# ---------- a merge in between ----------
E="$(sql -c "SELECT set_config('request.jwt.claims', json_build_object('sub', id(1))::text, false)" -c "SELECT create_expense_with_splits(id(100), 'mom''s', 30, 'TWD', id(1), now(), $(split 50 30))" | tail -1)"
V="$(version "$E")"
sql -c "UPDATE expense_splits SET user_id = id(3) WHERE expense_id = '$E'"
is "only the shares changed: an edit from before is blocked" "$(as 1 "$(save "$E" 40 "$V" 90)")" "conflict false now 30"

# ---------- deleting ----------
E="$(spend 30)"; V="$(version "$E")"; as 1 "$(save "$E" 41 "$V" 40)" >/dev/null
is "a deletion older than the edit: blocked" "$(as 1 "$(drop "$E" "$V")") $(amount "$E")" "conflict now 40 40"
is "deleted from what is there now" "$(as 1 "$(drop "$E" "$(version "$E")")")" "deleted was 40"
is "again" "$(as 1 "$(drop "$E" "$V")")" gone
is "a late edit does not bring it back" "$(as 1 "$(save "$E" 42 "$V" 50)") $(sql -c "SELECT count(*) FROM expenses WHERE id = '$E'")" "gone false 0"
is "one that had been saved says so" "$(as 1 "$(save "$E" 41 "$V" 40)")" "gone true"
E="$(spend 30)"; V="$(version "$E")"
is "deleted and edited at once" "$(race "$(drop "$E" "$V")" COMMIT 1 "$(save "$E" 43 "$V" 50)") $(sql -c "SELECT count(*) FROM expenses WHERE id = '$E'")" "gone false 0"

# ---------- settlements ----------
S="$(repay 5)"; V="$(version "$S")"; C="$(logs settlement.rejected)"
is "confirmed" "$(as 2 "$(reply "$S" true)")" "approved true true"
is "again" "$(as 2 "$(reply "$S" true)")" "approved false false"
is "a late rejection" "$(as 2 "$(reply "$S" false)") $(status "$S")" "approved false false approved"
is "a late one through the previous website" "$(as 2 "SELECT reject_expense('$S')") $(status "$S") $(logs settlement.rejected)" "SETTLEMENT_CONFIRMED approved $C"
is "somebody else hears nothing" "$(as 3 "$(reply "$S" false)") $(as 3 "SELECT reject_expense('$S')")" "gone false false f"
is "confirming does not touch the version" "$(version "$S")" "$V"
is "a confirmed one is not deleted" "$(as 1 "$(drop "$S" "$V")")" SETTLEMENT_CONFIRMED
S="$(repay 6)"
is "rejected" "$(as 2 "$(reply "$S" false)")" "rejected true false"
is "a late confirmation" "$(as 2 "$(reply "$S" true)") $(status "$S")" "rejected false false rejected"
is "a late one through the previous website" "$(as 2 "SELECT confirm_settlement('$S')") $(status "$S")" "EXPENSE_REJECTED rejected"
as 1 "$(drop "$S" "$(version "$S")")" >/dev/null
is "deleted meanwhile: not a confirmation" "$(as 2 "$(reply "$S" true)")" "gone false false"
is "no answer given" "$(as 2 "$(reply "$S" NULL)")" ANSWER_REQUIRED
S="$(repay 7)"
is "both at once: confirmed first" "$(race "$(reply "$S" true)" COMMIT 2 "$(reply "$S" false)" 2) $(status "$S")" "approved false false approved"
S="$(repay 8)"
is "both at once: rejected first" "$(race "$(reply "$S" false)" COMMIT 2 "$(reply "$S" true)" 2) $(status "$S")" "rejected false false rejected"
S="$(repay 9)"
is "both at once, the old functions" "$(race "SELECT approve_expense('$S')" COMMIT 2 "SELECT reject_expense('$S')" 2) $(status "$S")" "SETTLEMENT_CONFIRMED approved"
S="$(repay 9)"
is "and the other way round" "$(race "SELECT reject_expense('$S')" COMMIT 2 "SELECT approve_expense('$S')" 2) $(status "$S")" "EXPENSE_REJECTED rejected"

# ---------- ledgers ----------
is "created, sent again" "$(as 1 "$(ledger 50 tokyo)") $(as 1 "$(ledger 50 tokyo)") $(called tokyo)" "created already_done 1"
is "and back to that one" "$(as 1 "SELECT count(*) FROM trips WHERE id = (create_trip_once(id(50), 'tokyo', NULL, NULL, NULL, NULL, 'travel')->>'trip_id')::uuid AND name = 'tokyo'")" 1
is "with another name" "$(as 1 "$(ledger 50 osaka)") $(called osaka)" "changed 0"
is "another form with the same name: two" "$(as 1 "$(ledger 51 tokyo)") $(called tokyo)" "created 2"
is "the same number of somebody else" "$(as 2 "$(ledger 50 tokyo)") $(called tokyo)" "created 3"
is "two at once" "$(race "$(ledger 52 kyoto)" COMMIT 1 "$(ledger 52 kyoto)") $(called kyoto)" "already_done 1"
is "two at once, the first fails" "$(race "$(ledger 53 nara)" ROLLBACK 1 "$(ledger 53 nara)") $(called nara)" "created 1"
as 1 "DELETE FROM trips WHERE name = 'kyoto'" >/dev/null
is "deleted: a late one does not make it again" "$(as 1 "$(ledger 52 kyoto)") $(called kyoto)" "gone 0"
is "no number" "$(as 1 "$(ledger NULL rome)") $(called rome)" "REQUEST_ID_REQUIRED 0"

# ---------- rollback ----------
E="$(spend 30)"; V="$(version "$E")"; as 1 "$(save "$E" 60 "$V" 40)" >/dev/null
ROWS="$(rows)"
sql -1 -f "$DOWN"; schema >"$OUT/down"
is "rollback: no row touched, the functions are gone" "$(rows) $(sql -c "SELECT count(*) FROM pg_proc WHERE proname IN ($FUNCTIONS, 'expense_now')")" "$ROWS 0"
is "only what is kept on purpose is left" "$(diff "$OUT/before" "$OUT/down" | grep '^>' | grep -oE 'CREATE (TABLE|FUNCTION|TRIGGER) [a-z_.]+' | sort | tr '\n' ' ')$(diff <(sed 's/,$//' "$OUT/before") <(sed 's/,$//' "$OUT/down") | grep -c '^<' || true)" \
  "CREATE FUNCTION public.bump_expense_version CREATE FUNCTION public.bump_version_of_splits CREATE TABLE public.trip_requests CREATE TRIGGER expense_splits_version_delete CREATE TRIGGER expense_splits_version_update CREATE TRIGGER expenses_version 0"
as 1 "$(change "$E" 50)" >/dev/null
sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/up2"
is "applied once more" "$(diff "$OUT/up" "$OUT/up2" >/dev/null && echo same)" same
is "the versions went on, the numbers are known" "$(as 1 "$(save "$E" 60 "$V" 40)") $(as 1 "$(ledger 50 tokyo)")" "conflict true now 50 already_done"
sql -c "SET request.jwt.claims = ''" -c "DELETE FROM trips" >/dev/null
is "deleting ledgers still works" "$(sql -c 'SELECT count(*) FROM expenses')" 0
echo "ALL PASS"
