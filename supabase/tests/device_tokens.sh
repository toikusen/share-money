#!/usr/bin/env bash
# SHARE-IOS-2B: whose notices a phone gets, and one provider token for everybody;
# also with two connections at once, who may call what, the rollback and applying it again.
# Run through run_local.sh:  supabase/tests/run_local.sh device_tokens
# GO_ON=1 also runs the checks after a failed one. before_0037 = every migration up to 0036. Never points at a remote database.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
UP="$ROOT/supabase/migrations/0037_device_tokens.sql"
DOWN="$ROOT/supabase/rollback/0037_device_tokens.sql"
export PGDATABASE=before_0037
OUT="$(mktemp -d "${TMPDIR:-/tmp}/sm-devices.XXXXXX")"; trap 'rm -rf "$OUT"' EXIT

sql() { psql -Atq -v ON_ERROR_STOP=1 "$@"; }
is() { if [[ "$2" == "$3" ]]; then echo "ok    $1"; else echo "FAIL  $1: got [$2], want [$3]"; [[ "${GO_ON:-}" == 1 ]] || exit 1; fi; }
claims() { echo "SELECT set_config('request.jwt.claims', json_build_object('sub', id($1), 'session_id', id($2))::text, false)"; }
# as <user> <login> <sql>: runs as that signed-in person, prints the result or the error
as() { psql -Atq 2>&1 -c "SET ROLE authenticated" -c "$(claims "$1" "$2")" -c "$3" | tail -n +2 | sed 's/^ERROR:  //' | head -1; }
server() { psql -Atq 2>&1 -c "SET ROLE service_role" -c "$1" | sed 's/^ERROR:  //' | head -1; }
schema() { pg_dump --schema-only --no-comments | grep -vE '^(--|\\(un)?restrict|$)'; }
phone() { printf "%064d" "$1"; }
save() { echo "SELECT save_device_token('$(phone "$1")', '${2:-production}', '${3:-1.0 (1)}')"; }
forget() { echo "SELECT forget_device_token('$(phone "$1")')"; }
login() { sql -c "INSERT INTO auth.sessions VALUES (id($1), id($2), now() + interval '$1 seconds')"; }
logout() { sql -c "DELETE FROM auth.sessions WHERE id = id($1)"; }
# The phones that a notice for users 1 to 4 goes to, as <user>:<phone>
BOTH='{"production": "k", "sandbox": "s"}'
goes_to() { server "SELECT coalesce(string_agg(right(d->>'user_id', 1) || ':' || ltrim(d->>'token', '0'), ' ' ORDER BY d->>'token'), 'nobody') FROM jsonb_array_elements(apns_outbox(ARRAY(SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid FROM generate_series(1, 4) n), '${1:-$BOTH}')->'devices') d"; }
rows() { sql -c "SELECT count(*) FROM device_tokens"; }

sql >/dev/null <<'SQL'
CREATE FUNCTION id(n int) RETURNS uuid LANGUAGE sql AS $$ SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
INSERT INTO auth.users (id, email, raw_user_meta_data) SELECT id(n), n || '@example.com', jsonb_build_object('full_name', 'u' || n) FROM generate_series(1, 5) n;
SQL
schema >"$OUT/before"
sql -1 -f "$UP"; schema >"$OUT/up"
sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/up1"
is "applied twice" "$(cmp "$OUT/up" "$OUT/up1" && echo same)" same
is "only adds" "$(diff <(sed 's/,$//' "$OUT/before") <(sed 's/,$//' "$OUT/up") | grep -c '^<' || true)" 0

# ---------- whose phone ----------
login 11 1; login 12 2; login 13 1
as 1 11 "$(save 1)"; is "saved" "$(goes_to)" "1:1"
FIRST="$(sql -c 'SELECT id FROM device_tokens')"
as 1 11 "$(save 1 production '1.1 (2)')"
is "saved again: one row, another id, the new version" "$(rows) $(sql -c "SELECT app_version, id <> '$FIRST' FROM device_tokens")" "1 1.1 (2)|t"
is "Apple's 410 for the old id removes nothing" "$(server "WITH d AS (DELETE FROM device_tokens WHERE id = '$FIRST' RETURNING 1) SELECT count(*) FROM d") $(rows)" "0 1"
as 2 12 "$(save 1)"; is "somebody else signs in on it" "$(goes_to)" "2:1"
is "the login before arrives late" "$(as 1 11 "$(save 1)") $(goes_to)" "NEWER_LOGIN 2:1"
as 1 11 "$(forget 1)"; is "and cannot remove it" "$(goes_to)" "2:1"
as 1 13 "$(save 1)"; is "the first one signs in again" "$(goes_to)" "1:1"
as 1 11 "$(forget 1)"; is "their own earlier login does not switch it off" "$(goes_to)" "1:1"
as 1 13 "SELECT forget_device_token(upper('$(phone 1)'))"; is "removed when signing out" "$(rows)" 0
as 1 13 "$(forget 1)"; is "removed twice" "$(rows)" 0

as 1 13 "$(save 1 sandbox)"
is "an environment without a key is left out" "$(goes_to '{"production": "k"}') $(goes_to '{}') $(goes_to '{"sandbox": "s"}')" "nobody nobody 1:1"
as 1 13 "$(forget 1)"

# ---------- the login ends without removing it ----------
as 1 11 "$(save 2)"; as 1 13 "$(save 3)"; logout 11
is "signed out: silent, the other phone is not" "$(goes_to)" "1:3"
is "a save that arrives after signing out" "$(as 1 11 "$(save 2)") $(goes_to)" "SIGNED_OUT 1:3"
is "a login of somebody else" "$(as 1 12 "$(save 4)")" SIGNED_OUT
is "no login in the token" "$(psql -Atq 2>&1 -c "SET ROLE authenticated" -c "SELECT set_config('request.jwt.claims', json_build_object('sub', id(1))::text, false)" -c "$(save 4)" | grep -oE 'ERROR:  .*')" "ERROR:  SIGNED_OUT"
as 1 13 "$(save 3)"; is "what it left goes with the next save" "$(rows)" 1
login 14 2; as 2 14 "$(save 2)"; logout 12; logout 14; login 15 2; as 2 15 "$(save 1)"
is "a phone left behind can be taken over" "$(goes_to)" "2:1 1:3"

# ---------- odd input, closed doors ----------
R="$(rows)"
for bad in "'xyz', 'production', '1'" "'', 'production', '1'" "NULL, 'production', '1'" "'$(phone 5)', 'test', '1'" "'$(phone 5)', NULL, '1'" "'$(phone 5)', 'sandbox', ''" "'$(phone 5)', 'sandbox', NULL" "'$(phone 5)0', 'sandbox', '1'"; do
  is "refused: ${bad//0000/}" "$(as 1 13 "SELECT save_device_token($bad)" | grep -cE 'violates (check|not-null)')" 1
done
is "nothing was saved" "$(rows)" "$R"
is "one sees only one's own" "$(as 1 13 "SELECT count(*) FROM device_tokens") $(as 3 13 "SELECT count(*) FROM device_tokens")" "1 0"
is "no writing around the function" "$(as 1 13 "INSERT INTO device_tokens (user_id, session_id, token, environment, app_version) VALUES (id(1), id(13), '$(phone 6)', 'sandbox', '1')"); $(as 1 13 "UPDATE device_tokens SET session_id = id(13)")" "permission denied for table device_tokens; permission denied for table device_tokens"
is "the provider token is closed" "$(as 1 13 "SELECT count(*) FROM apns_provider_tokens"); $(server "SELECT count(*) FROM apns_provider_tokens")" "permission denied for table apns_provider_tokens; permission denied for table apns_provider_tokens"
may() { sql -c "SELECT string_agg(proname, ' ' ORDER BY proname) FROM pg_proc WHERE proname IN ('save_device_token', 'forget_device_token', 'drop_devices_of_deleted', 'apns_outbox', 'share_provider_token') AND has_function_privilege('$1', oid, 'EXECUTE')"; }
is "who may call what" "$(may anon)|$(may authenticated)|$(may service_role)" "|forget_device_token save_device_token|apns_outbox share_provider_token"
is "signed out: not even the table" "$(psql -Atq 2>&1 -c 'SET ROLE anon' -c 'SELECT count(*) FROM device_tokens')" "ERROR:  permission denied for table device_tokens"

# ---------- one provider token ----------
offer() { echo "SELECT share_provider_token('${2:-k}', '$1', now() ${3:-})"; }
held() { server "SELECT coalesce(apns_outbox('{}', jsonb_build_object('production', '${1:-k}'))#>>'{provider_tokens,production}', 'none')"; }
aged() { sql -c "UPDATE apns_provider_tokens SET issued_at = now() - interval '$1' WHERE signer = 'k'"; }
is "none yet" "$(held)" none
is "the first offer is taken, the second gets the first" "$(server "$(offer a)") $(server "$(offer b)") $(held)" "a a a"
aged '49 minutes'; is "49 minutes old: kept" "$(held) $(server "$(offer b)")" "a a"
aged '51 minutes'; is "51 minutes old: another one" "$(held) $(server "$(offer b)") $(held)" "none b b"
is "another key has its own" "$(server "$(offer c other)") $(held) $(held other)" "c b c"
aged '51 minutes'
is "a clock that is off" "$(server "$(offer d k "- interval '2 minutes'")")$(server "$(offer d k "+ interval '2 minutes'")")$(server "SELECT share_provider_token('k', 'd', NULL)") $(held)" " none"
# Two instances at the same moment: the first holds the row for a second.
psql -Atq >"$OUT/one" -c "SET ROLE service_role" -c "BEGIN" -c "$(offer one)" -c "SELECT pg_sleep(1)" -c "COMMIT" & sleep 0.4
TWO="$(server "$(offer two)")"; wait
is "two at once: one token, for both" "$(head -1 "$OUT/one") $TWO $(held)" "one one one"
sql -c "DELETE FROM apns_provider_tokens"
psql -Atq >"$OUT/one" -c "SET ROLE service_role" -c "BEGIN" -c "$(offer one)" -c "SELECT pg_sleep(1)" -c "COMMIT" & sleep 0.4
TWO="$(server "$(offer two)")"; wait
is "the same with none before" "$(head -1 "$OUT/one") $TWO $(held)" "one one one"
login 16 4; as 4 16 "$(save 7)"; logout 16; sql -c "UPDATE device_tokens SET saved_at = now() - interval '2 days'"; server "$(offer x)" >/dev/null
is "renewing sweeps up phones of ended logins, no others" "$(sql -c "SELECT count(*) FROM device_tokens WHERE token = '$(phone 7)'") $(goes_to)" "0 2:1 1:3"

# ---------- accounts that go ----------
psql -Atq >/dev/null -c "SET ROLE authenticated" -c "$(claims 1 13)" -c "BEGIN" -c "$(save 8)" -c "SELECT pg_sleep(1)" -c "COMMIT" & sleep 0.4
sql -c "UPDATE profiles SET deleted_at = now() WHERE id = id(1)"; wait
is "deleted while a phone is being saved: none is left" "$(sql -c "SELECT count(*) FROM device_tokens WHERE user_id = id(1)") $(as 1 13 "$(save 8)")" "0 SIGNED_OUT"
psql -Atq >/dev/null -c "BEGIN" -c "UPDATE profiles SET deleted_at = now() WHERE id = id(2)" -c "SELECT pg_sleep(1)" -c "COMMIT" & sleep 0.4
is "saved while the account is being deleted" "$(as 2 15 "$(save 9)") $(wait; rows)" "SIGNED_OUT 0"

# ---------- auth.sessions that cannot be read ----------
sql -c "CREATE ROLE limited LOGIN" -c "GRANT USAGE ON SCHEMA auth TO limited"
is "does not go live without auth.sessions" "$(PGUSER=limited psql -Atq -1 -v ON_ERROR_STOP=1 -f "$UP" 2>&1 | grep -c 'auth.sessions cannot be read as limited')" 1
sql -c "GRANT SELECT ON auth.sessions TO limited" -c "ALTER TABLE auth.sessions ENABLE ROW LEVEL SECURITY"
is "nor when it would look empty" "$(PGUSER=limited psql -Atq -1 -v ON_ERROR_STOP=1 -f "$UP" 2>&1 | grep -c 'auth.sessions cannot be read as limited')" 1
sql -c "ALTER TABLE auth.sessions DISABLE ROW LEVEL SECURITY" -c "DROP OWNED BY limited" -c "DROP ROLE limited"

# ---------- rollback ----------
sql -1 -f "$DOWN"; schema >"$OUT/down"
is "rollback: only the provider token is kept" "$(diff "$OUT/before" "$OUT/down" | grep '^>' | grep -oE 'CREATE (TABLE|FUNCTION|TRIGGER|INDEX|POLICY) [a-z_.]+' | tr '\n' ' ')$(diff <(sed 's/,$//' "$OUT/before") <(sed 's/,$//' "$OUT/down") | grep -c '^<' || true) $(sql -c 'SELECT count(*) FROM apns_provider_tokens')" "CREATE TABLE public.apns_provider_tokens 0 1"
sql -c "UPDATE profiles SET deleted_at = now() WHERE id = id(3)"
sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/up2"
is "applied once more" "$(cmp "$OUT/up" "$OUT/up2" && echo same)" same
[[ "${GO_ON:-}" == 1 ]] || echo "ALL PASS"
