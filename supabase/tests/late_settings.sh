#!/usr/bin/env bash
# SHARE-RATE-1: a setting that arrives late does not replace what was saved after
# it. First shows on 0035 that it did, then applies 0036; also with two connections
# at once, direct writes, who may call what, the rollback and applying it again.
# Run through run_local.sh:  supabase/tests/run_local.sh late_settings
# GO_ON=1 also runs the checks after a failed one. before_0036 = every migration up to 0035. Never points at a remote database.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
UP="$ROOT/supabase/migrations/0036_late_settings.sql"
DOWN="$ROOT/supabase/rollback/0036_late_settings.sql"
export PGDATABASE=before_0036
OUT="$(mktemp -d "${TMPDIR:-/tmp}/sm-settings.XXXXXX")"; trap 'rm -rf "$OUT"' EXIT

sql() { psql -Atq -v ON_ERROR_STOP=1 "$@"; }
n=0
is() { if [[ "$2" == "$3" ]]; then n=$((n + 1)); echo "ok    $1"; else echo "FAIL  $1: got [$2], want [$3]"; [[ "${GO_ON:-}" == 1 ]] || exit 1; fi; }
# as <user number> <sql>: runs as that signed-in person, prints the result or the error
as() { psql -Atq 2>&1 -c "SET ROLE authenticated" -c "SELECT set_config('request.jwt.claims', json_build_object('sub', id($1))::text, false)" -c "$2" | tail -n +2 | sed 's/^ERROR:  //' | head -1; }
schema() { pg_dump --schema-only --no-comments | grep -vE '^(--|\\(un)?restrict|$)'; }
rows() { sql -c "SELECT md5(string_agg(x::text, '' ORDER BY x::text)) FROM (
  SELECT to_jsonb(t) - 'setting_versions' x FROM trips t UNION ALL SELECT to_jsonb(m) - 'setting_versions' FROM trip_members m
  UNION ALL SELECT to_jsonb(p) - 'setting_versions' FROM profiles p UNION ALL SELECT to_jsonb(a) - 'updated_at' FROM payment_accounts a
  UNION ALL SELECT to_jsonb(e) FROM expenses e UNION ALL SELECT to_jsonb(l) FROM activity_logs l) d"; }
logs() { sql -c "SELECT count(*) FROM activity_logs WHERE action = '$1'"; }

# Calls: <request> <versions> ... [earlier request]. They print the status, was_saved, and what a blocked one is told.
told() { echo "SELECT concat_ws(' ', r->>'status', r->>'was_saved', r->'fields', $2) FROM $1 r"; }
stamp() { echo "id($1), $2, ARRAY[${3:+id($3)}]::uuid[]"; }
at() { echo "'{\"$1\": $2}'"; }
rate() { told "save_trip_rate($(stamp "$1" "$(at rate "$2")" "${4:-}"), id(100), '${5:-JPY}', $3)" "r #>> '{current,currency}', r #>> '{current,rate}'"; }
currency() { told "save_trip_currency($(stamp "$1" "$(at rate "$2")" "${5:-}"), id(${6:-100}), $3, $4)" "r #>> '{current,currency}', r #>> '{current,rate}', r #>> '{current,has_expenses}'"; }
info() { told "save_trip_info($(stamp "$1" "'$2'" "${4:-}"), id(100), '$3')" "r #>> '{current,name}', r #>> '{current,start}'"; }
manager() { told "save_trip_manager($(stamp "$1" "$(at manager "$2")" "${4:-}"), id(100), id(2), $3)" "r #>> '{current,manager}'"; }
name() { told "save_profile_name($(stamp "$1" "$(at name "$2")" "${5:-}"), id($3), '$4')" "r #>> '{current,name}'"; }
bank() { told "save_payment_account($(stamp "$1" "$(at payment "$2")" "${4:-}"), '{\"bank_code\": \"700\", \"account_number\": \"$3\", \"account_holder\": null}')" "r #>> '{current,account_number}'"; }
nobank() { told "drop_payment_account($(stamp "$1" "$(at payment "$2")" "${3:-}"))" "r #>> '{current,account_number}'"; }

v() { sql -c "SELECT setting_versions->>'$1' FROM trips WHERE id = id(${2:-100})"; }
vm() { sql -c "SELECT setting_versions->>'manager' FROM trip_members WHERE trip_id = id(100) AND user_id = id(2)"; }
vn() { sql -c "SELECT setting_versions->>'name' FROM profiles WHERE id = id($1)"; }
vp() { as 1 "SELECT my_payment_account() #>> '{versions,payment}'"; }
is_rate() { sql -c "SELECT concat_ws(' ', foreign_currency, trim_scale(exchange_rate)) FROM trips WHERE id = id(${1:-100})"; }
is_info() { sql -c "SELECT concat_ws(' ', name, type, start_date, end_date) FROM trips WHERE id = id(100)"; }
is_manager() { sql -c "SELECT is_manager FROM trip_members WHERE trip_id = id(100) AND user_id = id(2)"; }
is_name() { sql -c "SELECT display_name FROM profiles WHERE id = id($1)"; }
is_bank() { sql -c "SELECT coalesce((SELECT account_number FROM payment_accounts WHERE user_id = id(1)), 'none')"; }
# race <sql of user 1, held open> <end> <user> <sql>: prints what the second one is told
race() {
  psql -Atq -v ON_ERROR_STOP=1 >"$OUT/first" 2>&1 <<SQL &
SET ROLE authenticated;
SELECT set_config('request.jwt.claims', json_build_object('sub', id(1))::text, false);
BEGIN; $1; SELECT pg_sleep(1); $2;
SQL
  sleep 0.4; as "$3" "$4"; wait
}
OLD_RATE() { echo "SELECT update_trip_exchange_rate(id(100), $1)"; }
OLD_BANK() { echo "INSERT INTO payment_accounts (user_id, bank_code, account_number) VALUES (id(1), '700', '$1') ON CONFLICT (user_id) DO UPDATE SET bank_code = EXCLUDED.bank_code, account_number = EXCLUDED.account_number"; }

sql >/dev/null <<'SQL'
CREATE FUNCTION id(n int) RETURNS uuid LANGUAGE sql AS $$ SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
INSERT INTO auth.users (id, email) SELECT id(n), n || '@smoke.test' FROM generate_series(1, 5) n;
INSERT INTO trips (id, name, created_by, foreign_currency, exchange_rate) VALUES (id(100), 'trip', id(1), 'JPY', 0.2), (id(101), 'plain', id(1), NULL, NULL);
INSERT INTO trip_members (trip_id, user_id) SELECT id(t), id(n) FROM generate_series(1, 3) n, generate_series(100, 101) t;
INSERT INTO profiles (id, display_name, offline_trip_id) VALUES (id(50), 'mom', id(100)), (id(51), 'dad', id(100));
INSERT INTO trip_members (trip_id, user_id) VALUES (id(100), id(50)), (id(100), id(51));
SQL

# ---------- the problem, on 0035: whatever arrives last wins ----------
as 1 "$(OLD_RATE 0.3)" >/dev/null; as 1 "$(OLD_RATE 0.25)" >/dev/null
is "0035: rate" "$(is_rate)" "JPY 0.25"
as 1 "SELECT update_trip_currency(id(100), 'KRW', 0.02)" >/dev/null; as 1 "SELECT update_trip_currency(id(100), 'USD', 32)" >/dev/null
is "0035: currency" "$(is_rate)" "USD 32"
as 1 "$(OLD_RATE 0.2)" >/dev/null
is "0035: a rate for the yen lands on the dollar" "$(is_rate)" "USD 0.2"
as 1 "SELECT update_trip_info(id(100), 'name of A', NULL, NULL, 'travel')" >/dev/null; as 1 "SELECT update_trip_info(id(100), 'trip', '2026-01-01', '2026-01-02', 'travel')" >/dev/null
is "0035: new dates take the new name back" "$(is_info)" "trip travel 2026-01-01 2026-01-02"
as 1 "SELECT set_trip_manager(id(100), id(2), false)" >/dev/null; as 1 "SELECT set_trip_manager(id(100), id(2), true)" >/dev/null
is "0035: manager" "$(is_manager)" t
as 1 "UPDATE profiles SET display_name = 'new' WHERE id = id(1)"; as 1 "UPDATE profiles SET display_name = 'old' WHERE id = id(1)"
is "0035: display name" "$(is_name 1)" old
as 1 "$(OLD_BANK 111111)"; as 1 "DELETE FROM payment_accounts WHERE user_id = id(1)"; as 1 "$(OLD_BANK 222222)"
is "0035: a payment account that was deleted is back" "$(is_bank)" 222222
as 1 "SELECT set_trip_manager(id(100), id(2), false)" >/dev/null; as 1 "SELECT update_trip_currency(id(100), 'JPY', 0.2)" >/dev/null

# ---------- applying it ----------
ROWS="$(rows)"; schema >"$OUT/before"
sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/up"
sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/again"
is "applied: no value changed" "$(rows)" "$ROWS"
is "running it again changes nothing" "$(diff "$OUT/up" "$OUT/again" >/dev/null && echo same)" same
is "every row has its versions" "$(v rate) $(v name) $(v type) $(v dates) $(vm) $(vn 1) $(vp)" "0 0 0 0 0 0 0"

# ---------- rate ----------
V="$(v rate)"; L="$(logs trip.rate_updated)"
is "rate: saved" "$(as 2 "$(rate 1 "$V" 0.21)") $(is_rate)" "saved JPY 0.21"
V2="$(v rate)"; ROWS="$(rows)"
is "rate: sent again as it was" "$(as 2 "$(rate 1 "$V" 0.21)") $(v rate) $(logs trip.rate_updated)" "already_done $V2 $((L + 1))"
is "rate: an older one arrives" "$(as 2 "$(rate 2 "$V" 0.3)")" 'conflict false ["rate"] JPY 0.2100'
is "rate: of somebody else, from the same start" "$(as 3 "$(rate 2 "$V" 0.3)")" 'conflict false ["rate"] JPY 0.2100'
is "rate: the same number with another rate" "$(as 2 "$(rate 1 "$V2" 0.3)")" 'conflict true ["rate"] JPY 0.2100'
is "rate: none of them wrote or logged anything" "$(rows) $(v rate)" "$ROWS $V2"
is "rate: a blocked number is not used up" "$(as 2 "$(rate 2 "$V2" 0.22)") $(is_rate)" "saved JPY 0.22"
is "rate: sent again after somebody changed it: it had been saved" "$(as 2 "$(rate 1 "$V" 0.21)")" 'conflict true ["rate"] JPY 0.2200'
V="$(v rate)"; as 1 "$(rate 3 "$V" 0.23)" >/dev/null
is "rate: my first try got through, then the second" "$(as 1 "$(rate 4 "$V" 0.24 3)") $(is_rate)" "saved JPY 0.24"
is "rate: and the first again, late" "$(as 1 "$(rate 3 "$V" 0.23)") $(is_rate)" 'conflict true ["rate"] JPY 0.2400 JPY 0.24'
V="$(v rate)"
is "rate: back to what it was, saved without a change" "$(as 1 "$(rate 6 "$V" 0.24 5)") $([[ "$(v rate)" != "$V" ]] && echo moved)" "saved moved"
is "rate: then the change that was taken back" "$(as 1 "$(rate 5 "$V" 0.3)") $(is_rate)" 'conflict false ["rate"] JPY 0.2400 JPY 0.24'
V="$(v rate)"; as 1 "$(rate 7 "$V" 0.25)" >/dev/null; V2="$(v rate)"
is "rate: what it already is, from an old page: saved, and an older one no longer fits" "$(as 2 "$(rate 8 "$V" 0.25)") $(as 1 "$(rate 9 "$V2" 0.3)") $(is_rate)" 'saved conflict false ["rate"] JPY 0.2500 JPY 0.25'
is "rate: more decimals than are kept, sent twice" "$(V="$(v rate)"; as 1 "$(rate 10 "$V" 0.215649)"; as 1 "$(rate 10 "$V" 0.215649)")" "$(printf 'saved\nalready_done')"
V="$(v rate)"; as 1 "$(OLD_RATE 0.26)" >/dev/null
is "rate: the previous website's counts as well" "$(as 1 "$(rate 11 "$V" 0.3)")" 'conflict false ["rate"] JPY 0.2600'
is "rate: an earlier number for another ledger does not help" "$(as 1 "$(currency 12 "$(v rate 101)" "'JPY'" 0.5 "" 101)" >/dev/null; sql -c "UPDATE setting_requests SET versions = jsonb_build_object('rate', $(v rate)) WHERE request_id = id(12)"; as 1 "$(rate 13 0 0.3 12)")" 'conflict false ["rate"] JPY 0.2600'

is "rate: two at once, the second is blocked" "$(V="$(v rate)"; race "$(rate 20 "$V" 0.31)" COMMIT 2 "$(rate 21 "$V" 0.32)") $(is_rate)" 'conflict false ["rate"] JPY 0.3100 JPY 0.31'
is "rate: two at once, the first fails" "$(V="$(v rate)"; race "$(rate 22 "$V" 0.33)" ROLLBACK 2 "$(rate 23 "$V" 0.34)") $(is_rate)" "saved JPY 0.34"
is "rate: a failed one is not remembered" "$(sql -c 'SELECT count(*) FROM setting_requests WHERE request_id = id(22)')" 0
is "rate: the same one twice at once" "$(V="$(v rate)"; race "$(rate 24 "$V" 0.35)" COMMIT 1 "$(rate 24 "$V" 0.35)") $(is_rate)" "already_done JPY 0.35"
is "rate: the previous website at the same time" "$(V="$(v rate)"; race "$(OLD_RATE 0.36)" COMMIT 2 "$(rate 25 "$V" 0.37)") $(is_rate)" 'conflict false ["rate"] JPY 0.3600 JPY 0.36'

# ---------- currency ----------
V="$(v rate)"
is "currency: switched" "$(as 1 "$(currency 30 "$V" "'KRW'" 0.02)") $(is_rate)" "saved KRW 0.02"
is "currency: an older switch" "$(as 1 "$(currency 31 "$V" "'USD'" 32)")" 'conflict false ["rate"] KRW 0.0200 false'
is "currency: a rate for the currency before" "$(as 1 "$(rate 32 "$V" 0.02)") $(is_rate)" 'conflict false ["rate"] KRW 0.0200 KRW 0.02'
is "currency: a rate for another one than there is, whatever the version" "$(as 1 "$(rate 32 "$(v rate)" 0.3)") $(is_rate)" "CURRENCY_CHANGED KRW 0.02"
as 1 "$(currency 33 "$(v rate)" "'JPY'" 0.2)" >/dev/null
sql -c "SELECT set_config('request.jwt.claims', json_build_object('sub', id(1))::text, false)" -c "SELECT create_expense_with_splits(id(100), 'ramen', 1000, 'JPY', id(1), now(), jsonb_build_array(jsonb_build_object('user_id', id(2), 'amount', 1000)))" >/dev/null
is "currency: fixed once there are expenses" "$(as 1 "$(currency 34 "$(v rate)" "'USD'" 32)") $(is_rate)" "HAS_EXPENSES JPY 0.2"
is "currency: the same one, then only the rate" "$(as 1 "$(currency 35 "$(v rate)" "'JPY'" 0.21)") $(is_rate)" "saved JPY 0.21"
is "currency: an old one, with expenses, is told both" "$(as 1 "$(currency 36 "$V" "'USD'" 32)")" 'conflict false ["rate"] JPY 0.2100 true'

# ---------- name, type and dates ----------
OPEN="$(sql -c "SELECT setting_versions FROM trips WHERE id = id(100)")"; L="$(logs trip.info_updated)"
is "info: one device the name, the other the dates" "$(as 1 "$(info 40 "$OPEN" '{"name": "tokyo"}')") $(as 1 "$(info 41 "$OPEN" '{"dates": {"start": "2026-03-01", "end": "2026-03-05"}}')") $(is_info)" "saved saved tokyo travel 2026-03-01 2026-03-05"
is "info: both are in the log" "$(logs trip.info_updated)" $((L + 2))
is "info: and the rate is not in the way" "$(as 2 "$(rate 42 "$(sql -c "SELECT '$OPEN'::jsonb->>'rate'")" 0.22)")" saved
is "info: an older name, with a type nobody touched: nothing is written" "$(as 1 "$(info 43 "$OPEN" '{"name": "osaka", "type": "dining"}')") $(is_info)" 'conflict false ["name"] tokyo 2026-03-01 tokyo travel 2026-03-01 2026-03-05'
is "info: older, but what it already is" "$(as 1 "$(info 44 "$OPEN" '{"name": "tokyo", "type": "dining"}')") $(is_info)" "saved tokyo dining 2026-03-01 2026-03-05"
is "info: sent again" "$(as 1 "$(info 44 "$OPEN" '{"name": "tokyo", "type": "dining"}')")" already_done
is "info: an earlier number only covers what it wrote" "$(as 1 "$(info 45 "$OPEN" '{"type": "travel", "dates": {"start": null, "end": null}}' 44)")" 'conflict false ["dates"] tokyo 2026-03-01'
is "info: without dates" "$(as 1 "$(info 46 "$(sql -c "SELECT setting_versions FROM trips WHERE id = id(100)")" '{"dates": {"start": null, "end": null}}')") $(is_info)" "saved tokyo dining"
as 1 "SELECT update_trip_info(id(100), 'kyoto', NULL, NULL, 'travel')" >/dev/null
is "info: the previous website's counts as well" "$(as 1 "$(info 47 "$OPEN" '{"name": "osaka"}')")" 'conflict false ["name"] kyoto'
NOW="$(sql -c "SELECT setting_versions FROM trips WHERE id = id(100)")"; ROWS="$(rows)"
for bad in '{}' '{"rate": 3}' '{"dates": {"start": "2026-01-01"}}' '{"type": null}' '[]' 'null'; do
  is "info: refuses $bad" "$(as 1 "$(info 48 "$NOW" "$bad")" | grep -cE 'INVALID_CHANGES|VERSION_REQUIRED|cannot call')" 1
done
is "info: refuses an empty name" "$(as 1 "$(info 48 "$NOW" '{"name": " "}')") $(as 1 "$(info 48 "$NOW" '{"name": null}')")" "EMPTY_NAME EMPTY_NAME"
is "info: nothing happened" "$(rows)" "$ROWS"

# ---------- managers ----------
V="$(vm)"
is "manager: made one" "$(as 1 "$(manager 50 "$V" true)") $(is_manager)" "saved t"
is "manager: sent again" "$(as 1 "$(manager 50 "$V" true)")" already_done
is "manager: taken back, then the older one arrives" "$(as 1 "$(manager 52 "$(vm)" false)") $(as 1 "$(manager 51 "$V" true)") $(is_manager)" 'saved conflict false ["manager"] false f'
V="$(vm)"; as 1 "$(manager 53 "$V" false)" >/dev/null
is "manager: saved without a change, then an older one" "$(as 1 "$(manager 54 "$V" true)") $(is_manager)" 'conflict false ["manager"] false f'
V="$(vm)"
sql -c "DELETE FROM trip_members WHERE trip_id = id(100) AND user_id = id(2)"; 
is "manager: gone" "$(as 1 "$(manager 55 "$V" true)")" TARGET_UNAVAILABLE
sql -c "INSERT INTO trip_members (trip_id, user_id) VALUES (id(100), id(2))"
is "manager: left and came back, then the older one" "$(as 1 "$(manager 55 "$V" true)") $(as 1 "$(manager 55 0 true)") $(is_manager)" 'conflict false ["manager"] false conflict false ["manager"] false f'
is "manager: two at once" "$(V="$(vm)"; race "$(manager 56 "$V" true)" COMMIT 1 "$(manager 57 "$V" false)") $(is_manager)" 'conflict false ["manager"] true t'
V="$(vm)"; sql -c "UPDATE trip_members SET is_manager = false WHERE user_id = id(2)"
is "manager: ended some other way, then an older one" "$(as 1 "$(manager 58 "$V" true)")" 'conflict false ["manager"] false'
is "manager: a manager cannot make managers, nor hears anything" "$(as 2 "$(manager 59 0 true)") $(as 4 "$(manager 59 0 true)")" "NOT_OWNER NOT_MEMBER"

# ---------- names ----------
V="$(vn 50)"
is "guest: renamed by any member, then an older one" "$(as 3 "$(name 60 "$V" 50 mama)") $(as 1 "$(name 61 "$V" 50 mother)") $(is_name 50)" 'saved conflict false ["name"] mama mama'
is "guest: sent again" "$(as 3 "$(name 60 "$V" 50 mama)")" already_done
is "guest: the rules of before still hold" "$(as 1 "$(name 62 "$(vn 50)" 50 dad)") $(as 4 "$(name 62 "$(vn 50)" 50 x)")" "DUPLICATE_NAME NOT_MEMBER"
V="$(vn 1)"
is "me: renamed, then an older one" "$(as 1 "$(name 63 "$V" 1 sei)") $(as 1 "$(name 64 "$V" 1 old)") $(is_name 1)" 'saved conflict false ["name"] sei sei'
V="$(vn 1)"; as 1 "UPDATE profiles SET display_name = display_name WHERE id = id(1)"
is "me: directly in the table counts as well" "$(as 1 "$(name 65 "$V" 1 old)")" 'conflict false ["name"] sei'
V="$(vn 1)"; as 1 "UPDATE profiles SET setting_versions = '{\"name\": 0}' WHERE id = id(1)"
is "me: nobody picks a version" "$(as 1 "$(name 65 0 1 old)") $(as 1 "$(name 65 "$V" 1 old)")" 'conflict false ["name"] sei conflict false ["name"] sei'
is "somebody else's: no" "$(as 2 "$(name 66 0 1 x)")" NOT_MEMBER

# ---------- payment account ----------
V="$(vp)"
is "bank: saved, then an older one" "$(as 1 "$(bank 70 "$V" 333333)") $(as 1 "$(bank 71 "$V" 444444)") $(is_bank)" 'saved conflict false ["payment"] 333333 333333'
is "bank: sent again" "$(as 1 "$(bank 70 "$V" 333333)")" already_done
is "bank: a deletion older than that" "$(as 1 "$(nobank 72 "$V")") $(is_bank)" 'conflict false ["payment"] 333333 333333'
V="$(vp)"
is "bank: deleted, again, and an older one does not bring it back" "$(as 1 "$(nobank 73 "$V")") $(as 1 "$(nobank 73 "$V")") $(as 1 "$(bank 74 "$V" 333333)") $(is_bank)" 'saved already_done conflict false ["payment"] none'
V="$(vp)"
is "bank: saved, deleted, and an older one from when there was none" "$(as 1 "$(bank 75 "$V" 555555)") $(as 1 "$(nobank 76 "$(vp)")") $(as 1 "$(bank 77 "$V" 666666)") $(is_bank)" 'saved saved conflict false ["payment"] none'
V="$(vp)"; as 1 "$(nobank 78 "$V")" >/dev/null
is "bank: deleted when there was none, then an older one" "$(as 1 "$(bank 79 "$V" 666666)") $(is_bank)" 'conflict false ["payment"] none'
V="$(vp)"; as 1 "$(OLD_BANK 777777)"
is "bank: the previous website's counts as well" "$(as 1 "$(bank 80 "$V" 888888)") $(is_bank)" 'conflict false ["payment"] 777777 777777'
V="$(vp)"; as 1 "DELETE FROM payment_accounts WHERE user_id = id(1)"
is "bank: its deletion too" "$(as 1 "$(bank 81 "$V" 888888)") $(is_bank)" 'conflict false ["payment"] none'
is "bank: two first ones at once" "$(V="$(vp)"; race "$(bank 82 "$V" 121212)" COMMIT 1 "$(bank 83 "$V" 343434)") $(is_bank)" 'conflict false ["payment"] 121212 121212'
is "bank: a direct write at the same time" "$(V="$(vp)"; race "$(OLD_BANK 565656)" COMMIT 1 "$(bank 84 "$V" 787878)") $(is_bank)" 'conflict false ["payment"] 565656 565656'
is "bank: a direct first write at the same time" "$(V="$(as 5 "SELECT my_payment_account() #>> '{versions,payment}'")"; as 1 "DELETE FROM payment_accounts WHERE user_id = id(1)"; V="$(vp)"; race "$(OLD_BANK 565656)" COMMIT 1 "$(bank 85 "$V" 787878)") $(is_bank)" 'conflict false ["payment"] 565656 565656'
is "bank: refuses half an account" "$(as 1 "SELECT save_payment_account($(stamp 86 "$(at payment "$(vp)")"), '{\"bank_code\": \"700\"}')" | grep -c 'null value') $(as 1 "SELECT save_payment_account($(stamp 86 "$(at payment "$(vp)")"), NULL)") $(is_bank)" "1 INVALID_ACCOUNT 565656"
is "bank: everybody sees only their own" "$(as 2 "SELECT my_payment_account()->>'account' IS NULL") $(as 2 "SELECT count(*) FROM payment_account_versions")" "t permission denied for table payment_account_versions"
is "bank: nothing about its content is kept" "$(sql -c "SELECT count(*) FROM setting_requests r WHERE r::text ~ '333333|555555|121212'")" 0

# ---------- one form sends A, B and A again; the last one is saved, then A and B arrive ----------
# A already is what it says, so it goes through; it must not vouch for B, which names it as an earlier one.
V="$(v rate)"
is "A B A, rate" "$(as 1 "$(rate 903 "$V" 0.53)"; as 1 "$(rate 901 "$V" 0.53)"; as 1 "$(rate 902 "$V" 0.55 901)"; is_rate)" "$(printf 'saved\nsaved\nconflict false ["rate"] JPY 0.5300\nJPY 0.53')"
is "A B A, rate: A once more is done" "$(as 1 "$(rate 901 "$V" 0.53)")" already_done
V="$(v rate)"; as 2 "$(rate 911 "$V" 0.63)" >/dev/null
is "somebody else saved A, then my A and B arrive" "$(as 1 "$(rate 912 "$V" 0.63)"; as 1 "$(rate 913 "$V" 0.65 912)"; is_rate)" "$(printf 'saved\nconflict false ["rate"] JPY 0.6300\nJPY 0.63')"
V="$(v rate)"; as 2 "$(rate 914 "$V" 0.64)" >/dev/null
is "with the versions of the answer the next change is saved" "$(as 1 "SELECT save_trip_rate($(stamp 916 "$(as 1 "SELECT quote_literal(save_trip_rate($(stamp 915 "$(at rate "$V")"), id(100), 'JPY', 0.64)->>'versions')")" 915), id(100), 'JPY', 0.66)->>'status'") $(is_rate)" "saved JPY 0.66"
sql -c "INSERT INTO trips (id, name, created_by, foreign_currency, exchange_rate) VALUES (id(102), 'free', id(1), 'JPY', 0.2)" -c "INSERT INTO trip_members (trip_id, user_id) VALUES (id(102), id(1))"
V="$(v rate 102)"
is "A B A, currency" "$(as 1 "$(currency 923 "$V" "'KRW'" 0.02 "" 102)"; as 1 "$(currency 921 "$V" "'KRW'" 0.02 "" 102)"; as 1 "$(currency 922 "$V" "'USD'" 32 921 102)"; is_rate 102)" "$(printf 'saved\nsaved\nconflict false ["rate"] KRW 0.0200 false\nKRW 0.02')"
V="$(vm)"; as 1 "$(manager 930 "$V" false)" >/dev/null; V="$(vm)"
is "A B A, manager" "$(as 1 "$(manager 933 "$V" false)"; as 1 "$(manager 931 "$V" false)"; as 1 "$(manager 932 "$V" true 931)"; is_manager)" "$(printf 'saved\nsaved\nconflict false ["manager"] false\nf')"
V="$(vn 50)"
is "A B A, guest" "$(as 1 "$(name 943 "$V" 50 aba)"; as 1 "$(name 941 "$V" 50 aba)"; as 1 "$(name 942 "$V" 50 bab 941)"; is_name 50)" "$(printf 'saved\nsaved\nconflict false ["name"] aba\naba')"
V="$(vn 1)"
is "A B A, me" "$(as 1 "$(name 953 "$V" 1 aba)"; as 1 "$(name 951 "$V" 1 aba)"; as 1 "$(name 952 "$V" 1 bab 951)"; is_name 1)" "$(printf 'saved\nsaved\nconflict false ["name"] aba\naba')"
V="$(vp)"
is "A B A, bank" "$(as 1 "$(bank 963 "$V" 131313)"; as 1 "$(bank 961 "$V" 131313)"; as 1 "$(bank 962 "$V" 242424 961)"; is_bank)" "$(printf 'saved\nsaved\nconflict false ["payment"] 131313\n131313')"
V="$(vp)"
is "A B A, bank: deleted, saved, deleted" "$(as 1 "$(nobank 966 "$V")"; as 1 "$(nobank 964 "$V")"; as 1 "$(bank 965 "$V" 242424 964)"; is_bank)" "$(printf 'saved\nsaved\nconflict false ["payment"]\nnone')"
as 1 "$(OLD_BANK 565656)"

OPEN="$(sql -c "SELECT setting_versions FROM trips WHERE id = id(100)")"
is "A B A, info" "$(as 1 "$(info 973 "$OPEN" '{"name": "aba"}')"; as 1 "$(info 971 "$OPEN" '{"name": "aba"}')"; as 1 "$(info 972 "$OPEN" '{"name": "bab"}' 971)"; is_info)" "$(printf 'saved\nsaved\nconflict false ["name"] aba\naba travel')"
# The name goes through because it already is that, the dates because nobody touched them: it vouches for the dates only.
OPEN="$(sql -c "SELECT setting_versions FROM trips WHERE id = id(100)")"; as 1 "$(info 980 "$OPEN" '{"name": "mix"}')" >/dev/null
is "mixed: one field already is that, one is new" "$(as 1 "$(info 981 "$OPEN" '{"name": "mix", "dates": {"start": "2026-05-01", "end": null}}')") $(is_info)" "saved mix travel 2026-05-01"
is "mixed: the next one may not change the name" "$(as 1 "$(info 982 "$OPEN" '{"name": "late", "dates": {"start": "2026-05-02", "end": null}}' 981)") $(is_info)" 'conflict false ["name"] mix 2026-05-01 mix travel 2026-05-01'
is "mixed: but the dates, and a name that is the same" "$(as 1 "$(info 983 "$OPEN" '{"name": "mix", "dates": {"start": "2026-05-03", "end": null}}' 981)") $(is_info)" "saved mix travel 2026-05-03"
is "mixed: sent again as it was" "$(as 1 "$(info 983 "$OPEN" '{"name": "mix", "dates": {"start": "2026-05-03", "end": null}}' 981)")" already_done
is "mixed: the answer has the versions of both" "$(OPEN="$(sql -c "SELECT setting_versions FROM trips WHERE id = id(100)")"; as 1 "$(info 984 "$OPEN" '{"name": "mix2"}')" >/dev/null; R="$(as 1 "SELECT save_trip_info($(stamp 985 "'$OPEN'"), id(100), '{\"name\": \"mix2\", \"type\": \"dining\"}')->>'versions'")"; as 1 "$(info 986 "$R" '{"name": "mix3", "type": "travel"}' 985)") $(is_info)" "saved mix3 travel 2026-05-03"
as 1 "SELECT update_trip_info(id(100), 'kyoto', NULL, NULL, 'travel')" >/dev/null

# ---------- what must not loosen anything ----------
ROWS="$(rows)"
for versions in NULL "'{}'" "'{\"rate\": null}'" "'{\"rate\": \"$(v rate)\"}'" "'[]'" "'{\"name\": $(v rate)}'"; do
  is "rate: versions $versions" "$(as 1 "SELECT save_trip_rate(id(90), $versions, NULL, id(100), 'JPY', 9)")" VERSION_REQUIRED
done
is "no number" "$(as 1 "SELECT save_trip_rate(NULL, $(at rate "$(v rate)"), NULL, id(100), 'JPY', 9)")" VERSION_REQUIRED
is "no list of earlier ones" "$(as 1 "SELECT save_trip_rate(id(90), $(at rate 1), NULL, id(100), 'JPY', 9)->>'status'")" conflict
for bad in NULL 0 -1 0.00001 "'NaN'"; do is "rate: $bad" "$(as 1 "$(rate 90 "$(v rate)" "$bad")")" INVALID_RATE; done
is "currency: none given" "$(as 1 "$(currency 90 "$(v rate 101)" NULL 1 "" 101)") $(as 1 "$(currency 90 "$(v rate)" "'XXX'" 1)")" "INVALID_CURRENCY HAS_EXPENSES"
is "outsiders hear nothing" "$(as 4 "$(rate 90 0 9)") $(as 4 "$(currency 90 0 "'JPY'" 9)") $(as 2 "$(info 90 '{"name": 0}' '{"name": "x"}')")" "NOT_MEMBER NOT_MEMBER NOT_OWNER"
is "nothing happened" "$(rows) $(sql -c 'SELECT count(*) FROM setting_requests WHERE request_id = id(90)')" "$ROWS 0"
FUNCTIONS="'save_trip_rate', 'save_trip_currency', 'save_trip_info', 'save_trip_manager', 'save_profile_name', 'my_payment_account', 'save_payment_account', 'drop_payment_account'"
INNER="'judge_setting', 'pick_settings', 'setting_saved', 'trip_settings_now', 'lock_payment_account'"
is "signed out: none of them" "$(sql -c "SELECT count(*) FROM pg_proc WHERE proname IN ($FUNCTIONS) AND NOT has_function_privilege('anon', oid, 'EXECUTE') AND has_function_privilege('authenticated', oid, 'EXECUTE') AND prosecdef")" 8
is "the inner ones: nobody" "$(sql -c "SELECT count(*) FROM pg_proc WHERE proname IN ($INNER, 'bump_setting_version', 'bump_payment_version', 'drop_payment_of_deleted') AND NOT has_function_privilege('anon', oid, 'EXECUTE') AND NOT has_function_privilege('authenticated', oid, 'EXECUTE')")" 8
is "the numbers are closed" "$(as 1 'SELECT count(*) FROM setting_requests') $(as 1 "SELECT nextval('setting_version_seq')")" "permission denied for table setting_requests permission denied for sequence setting_version_seq"

# ---------- accounts and ledgers that go ----------
as 5 "$(told "save_payment_account($(stamp 91 "$(at payment 0)"), '{\"bank_code\": \"700\", \"account_number\": \"999999\", \"account_holder\": null}')" "''")" >/dev/null
sql -c "UPDATE profiles SET deleted_at = now() WHERE id = id(5)"
is "account deleted: its payment account goes, and a late one is refused" "$(sql -c 'SELECT count(*) FROM payment_accounts WHERE user_id = id(5)') $(as 5 "$(bank 92 0 999999)") $(as 5 "$(name 93 0 5 x)")" "0 NOT_ALLOWED NOT_MEMBER"
V="$(v rate 101)"; sql -c "DELETE FROM trips WHERE id = id(101)"
is "ledger deleted: a late rate" "$(as 1 "$(currency 94 "$V" "'JPY'" 1 "" 101)")" NOT_MEMBER

# ---------- rollback ----------
V="$(v rate)"; as 1 "$(rate 95 "$V" 0.4)" >/dev/null; ROWS="$(rows)"
sql -1 -f "$DOWN"; schema >"$OUT/down"
is "rollback: no value touched, the functions are gone" "$(rows) $(sql -c "SELECT count(*) FROM pg_proc WHERE proname IN ($FUNCTIONS, $INNER)")" "$ROWS 0"
is "only what is kept on purpose is left" "$(diff "$OUT/before" "$OUT/down" | grep '^>' | grep -oE 'CREATE (TABLE|FUNCTION|TRIGGER|SEQUENCE) [a-z_.]+' | sort | tr '\n' ' ')$(diff <(sed 's/,$//' "$OUT/before") <(sed 's/,$//' "$OUT/down") | grep -c '^<' || true)" \
  "CREATE FUNCTION public.bump_payment_version CREATE FUNCTION public.bump_setting_version CREATE SEQUENCE public.setting_version_seq CREATE TABLE public.payment_account_versions CREATE TABLE public.setting_requests CREATE TRIGGER payment_accounts_version CREATE TRIGGER profiles_name_version CREATE TRIGGER trip_members_manager_version CREATE TRIGGER trips_dates_version CREATE TRIGGER trips_name_version CREATE TRIGGER trips_rate_version CREATE TRIGGER trips_type_version 0"
as 1 "$(OLD_RATE 0.41)" >/dev/null; as 1 "$(OLD_BANK 101010)"; as 1 "UPDATE profiles SET display_name = 'x' WHERE id = id(1)"
is "the previous website still works" "$(is_rate) $(is_bank) $(is_name 1)" "JPY 0.41 101010 x"
sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/up2"
is "applied once more" "$(diff "$OUT/up" "$OUT/up2" >/dev/null && echo same)" same
is "the versions went on, the numbers are known" "$(as 1 "$(rate 95 "$V" 0.4)")" 'conflict true ["rate"] JPY 0.4100'
[[ "${GO_ON:-}" == 1 ]] || echo "ALL PASS"
