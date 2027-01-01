#!/usr/bin/env bash
# SHARE-IOS-3B: names that are not email addresses, what is kept for revoking Apple's
# authorization, who may sign up; also with two connections at once, who may call what,
# the rollback and applying it again.
# Run through run_local.sh:  supabase/tests/run_local.sh apple_sign_in
# GO_ON=1 also runs the checks after a failed one. before_0038 = every migration up to 0037. Never points at a remote database.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
UP="$ROOT/supabase/migrations/0038_apple_sign_in.sql"
DOWN="$ROOT/supabase/rollback/0038_apple_sign_in.sql"
COUNT="$ROOT/supabase/scripts/count_email_names.sql"
export PGDATABASE=before_0038
OUT="$(mktemp -d "${TMPDIR:-/tmp}/sm-apple.XXXXXX")"; trap 'rm -rf "$OUT"' EXIT

sql() { psql -Atq -v ON_ERROR_STOP=1 "$@"; }
is() { if [[ "$2" == "$3" ]]; then echo "ok    $1"; else echo "FAIL  $1: got [$2], want [$3]"; [[ "${GO_ON:-}" == 1 ]] || exit 1; fi; }
# as <role> <sql>: the first line of the answer, or the error
as() { psql -Atq 2>&1 -c "SET ROLE $1" -c "$2" | sed 's/^ERROR:  //' | head -1; }
server() { as service_role "$1"; }
schema() { pg_dump --schema-only --no-comments | grep -vE '^(--|\\(un)?restrict|$)'; }
join() { sql -c "INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES (id($1), 'u$1@example.com', $2)"; }
name() { sql -c "SELECT display_name FROM profiles WHERE id = id($1)"; }
named() { join "$1" "jsonb_build_object('name', $2)"; name "$1"; }
SEALED="v1.$(printf 'n%.0s' {1..16}).$(printf 'c%.0s' {1..40})"
save() { echo "SELECT save_apple_grant(id($1), '$2', 'app', '${3-$SEALED}')"; }
grants() { server "SELECT coalesce(string_agg(ltrim(right(user_id::text, 12), '0') || ':' || sub, ' ' ORDER BY sub), 'none') FROM apple_grants"; }

sql -c "CREATE FUNCTION id(n int) RETURNS uuid LANGUAGE sql AS \$\$ SELECT (lpad(n::text, 4, '0') || '0000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid \$\$"
join 1 "'{\"name\": \"小明\"}'"; join 2 "'{}'"
is "before: the address is the name" "$(name 1) $(name 2)" "小明 u2@example.com"
is "the count before" "$(sql -f "$COUNT")" "1|1"
schema >"$OUT/before"
sql -1 -f "$UP"; schema >"$OUT/up"
sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/up1"
is "applied twice" "$(cmp "$OUT/up" "$OUT/up1" && echo same)" same
is "only the sign-up function is another one" "$(diff <(sed 's/,$//' "$OUT/before") <(sed 's/,$//' "$OUT/up") | grep '^<')" "<   VALUES (new.id, COALESCE(new.raw_user_meta_data->>'name', new.email))"
is "names that were there stay" "$(name 1) $(name 2)" "小明 u2@example.com"

# ---------- names ----------
is "a name" "$(named 10 "'王 小明'")" "王 小明"
is "no name" "$(join 11 "'{}'"; name 11)" "新成員 0011"
is "nothing known at all" "$(join 12 NULL; name 12)" "新成員 0012"
is "null" "$(named 13 NULL)" "新成員 0013"
is "only spaces" "$(named 14 "E' \\t\\n '")" "新成員 0014"
is "an address" "$(named 15 "'u15@example.com'")" "新成員 0015"
is "somebody else's address, with more around it" "$(named 16 "'Ann <ann@privaterelay.appleid.com>'")" "新成員 0016"
is "an @ that is no address" "$(named 17 "'@ann 小安'") $(named 18 "'Amy@台北'")" "@ann 小安 Amy@台北"
is "spaces around it" "$(named 19 "'  小安 '")" "小安"
is "too long: cut to what the settings accept" "$(named 20 "repeat('長', 80)" | tr -d '\n' | wc -m | tr -d ' ')" 50
is "cut at a space" "$(named 21 "repeat('a', 49) || ' b'")" "$(printf 'a%.0s' {1..49})"
is "the photo is still saved" "$(join 22 "'{\"avatar_url\": \"https://lh3.googleusercontent.com/a/X\"}'"; sql -c "SELECT original_url FROM member_avatars WHERE user_id = id(22)")" "https://lh3.googleusercontent.com/a/X"
is "the count afterwards: nobody new" "$(sql -f "$COUNT")" "1|1"

version() { sql -c "SELECT setting_versions->>'name' FROM profiles WHERE id = id($1)"; }
V="$(version 11)"
is "the name from Apple" "$(server "SELECT name_new_member(id(11), ' 小華 ')") $(name 11)" "t 小華"
is "and a settings page from before notices" "$([[ "$(version 11)" != "$V" ]] && echo newer)" newer
is "not over a name" "$(server "SELECT name_new_member(id(11), '小美')") $(name 11)" "f 小華"
is "not over an old address either" "$(server "SELECT name_new_member(id(2), '小美')") $(name 2)" "f u2@example.com"
is "nor an address, or nothing" "$(server "SELECT name_new_member(id(12), 'a@b.c')")$(server "SELECT name_new_member(id(12), ' ')")$(server "SELECT name_new_member(id(12), NULL)") $(name 12)" "fff 新成員 0012"
is "nor the placeholder of somebody else" "$(sql -c "UPDATE profiles SET display_name = '新成員 0011' WHERE id = id(13)"; server "SELECT name_new_member(id(13), '小美')")" f
sql -c "UPDATE profiles SET deleted_at = now() WHERE id = id(14)"
is "nor a deleted account" "$(server "SELECT name_new_member(id(14), '小美')") $(name 14)" "f 新成員 0014"

# ---------- what is kept for Apple ----------
server "$(save 1 s1)"; is "saved" "$(grants)" "1:s1"
server "$(save 1 s1 "${SEALED}d")"; is "signed in again: one row, the newest" "$(grants) $(server "SELECT sealed = '${SEALED}d' FROM apple_grants")" "1:s1 t"
server "$(save 2 s2)"; server "$(save 10 s2)"; is "the Apple account now belongs to somebody else" "$(grants)" "1:s1 10:s2"
for bad in r1234.0.plain.token '' v1.short.x "v1.$(printf 'n%.0s' {1..16}).a b"; do is "refused: '${bad:0:12}'" "$(server "$(save 1 s3 "$bad")" | grep -c 'violates check')" 1; done
is "no such account, a deleted one" "$(server "$(save 99 s3)") $(server "$(save 14 s3)") $(grants)" "SIGNED_OUT SIGNED_OUT 1:s1 10:s2"
no="permission denied for table apple_grants"
is "nobody who is signed in reads it" "$(as anon 'SELECT * FROM apple_grants'); $(as authenticated 'SELECT * FROM apple_grants')" "$no; $no"
is "the website only through the function" "$(server "UPDATE apple_grants SET user_id = id(2)"); $(server 'DELETE FROM apple_grants'); $(server "INSERT INTO apple_grants VALUES ('s', 'app', id(1), '$SEALED')")" "$no; $no; $no"
is "RLS is on, without a policy, not in realtime" "$(sql -c "SELECT relrowsecurity, (SELECT count(*) FROM pg_policies WHERE tablename = 'apple_grants'), (SELECT count(*) FROM pg_publication_tables WHERE tablename = 'apple_grants') FROM pg_class WHERE relname = 'apple_grants'")" "t|0|0"
may() { sql -c "SELECT string_agg(proname, ' ' ORDER BY proname) FROM pg_proc WHERE proname IN ('new_member_name', 'usable_name', 'name_new_member', 'save_apple_grant', 'apple_grants_of', 'note_apple_sign_in', 'only_google_or_apple') AND has_function_privilege('$1', oid, 'EXECUTE')"; }
is "who may call what" "$(may anon)|$(may authenticated)|$(may service_role)|$(may supabase_auth_admin)" "||apple_grants_of name_new_member save_apple_grant|only_google_or_apple"

# ---------- whether that is from the last sign-in ----------
auth() { as supabase_auth_admin "$1"; }
apple() { auth "INSERT INTO auth.identities (provider_id, user_id, provider) VALUES ('$2', id($1), '${3:-apple}') ON CONFLICT (provider_id, provider) DO UPDATE SET identity_data = EXCLUDED.identity_data"; }
of() { server "SELECT coalesce(string_agg(sub || ':' || coalesce(client_id, '-') || ':' || latest, ' ' ORDER BY sub), 'none') FROM apple_grants_of(id($1))"; }
is "nobody knows when the last sign-in was: not the latest" "$(of 1)" "s1:app:false"
join 40 "'{}'"; apple 40 a40; is "signed up, nothing kept" "$(of 40)" "a40:-:false"
server "$(save 40 a40)"; is "kept after it" "$(of 40)" "a40:app:true"
apple 40 a40; is "signed in again, and the app never asked to keep it" "$(of 40)" "a40:app:false"
server "$(save 40 a40)"; is "kept this time" "$(of 40)" "a40:app:true"
apple 40 g40 google; apple 40 g40 google; is "Google has nothing to do with it" "$(of 40)" "a40:app:true"
apple 40 b40; is "a second Apple account" "$(of 40)" "a40:app:true b40:-:false"
is "only their own" "$(of 12)" none
no="permission denied for table apple_sign_ins"
is "read by nobody, also not by the website" "$(as anon 'SELECT * FROM apple_sign_ins'); $(as authenticated 'SELECT * FROM apple_sign_ins'); $(server 'SELECT * FROM apple_sign_ins')" "$no; $no; $no"
is "RLS is on there too, without a policy" "$(sql -c "SELECT relrowsecurity, (SELECT count(*) FROM pg_policies WHERE tablename = 'apple_sign_ins') FROM pg_class WHERE relname = 'apple_sign_ins'")" "t|0"
sql -c "DELETE FROM auth.users WHERE id = id(40)"; is "goes with the login" "$(sql -c "SELECT count(*) FROM apple_sign_ins") $(grants)" "0 1:s1 10:s2"

# ---------- accounts that go ----------
sql -c "UPDATE profiles SET deleted_at = now() WHERE id = id(10)"; is "stopped halfway: still there" "$(grants)" "1:s1 10:s2"
sql -c "DELETE FROM auth.users WHERE id = id(10)"; is "gone with the login, the profile stays" "$(grants) $(sql -c "SELECT count(*) FROM profiles WHERE id = id(10)")" "1:s1 1"
sql -c "DELETE FROM auth.users WHERE id = id(11)"; is "somebody without Apple" "$(grants)" "1:s1"
waiting() { for _ in $(seq 100); do [[ "$(sql -c "SELECT count(*) FROM pg_stat_activity WHERE wait_event = 'PgSleep'")" == 1 ]] && return; sleep 0.05; done; }
psql -Atq >/dev/null -c "BEGIN" -c "UPDATE profiles SET deleted_at = now() WHERE id = id(15)" -c "SELECT pg_sleep(1)" -c "COMMIT" & waiting
is "saved while the account is being deleted" "$(server "$(save 15 s5)") $(wait; grants)" "SIGNED_OUT 1:s1"
psql -Atq >/dev/null -c "SET ROLE service_role" -c "BEGIN" -c "$(save 16 s6)" -c "SELECT pg_sleep(1)" -c "COMMIT" & waiting
is "deleted while it is being saved: the deletion sees it" "$(sql -c "UPDATE profiles SET deleted_at = now() WHERE id = id(16)"; grants)" "1:s1 16:s6"; wait

# ---------- who may sign up ----------
hook() { as supabase_auth_admin "SELECT coalesce(only_google_or_apple($1)#>>'{error,http_code}', only_google_or_apple($1)::text)"; }
by() { hook "'{\"user\": {\"email\": \"a@b.c\", \"app_metadata\": {\"provider\": $1, \"providers\": [\"google\"]}}}'"; }
is "Google, Apple" "$(by '"google"') $(by '"apple"')" "{} {}"
is "everything else" "$(by '"email"') $(by '"phone"') $(by '"Google"') $(by '""') $(by null) $(by '["google"]')" "403 403 403 403 403 403"
is "nothing to go by" "$(hook "'{}'") $(hook NULL) $(hook "'{\"user\": {\"user_metadata\": {\"provider\": \"google\"}}}'") $(hook "'[]'")" "403 403 403 403"
is "says what to do instead" "$(as supabase_auth_admin "SELECT only_google_or_apple('{}')#>>'{error,message}'")" "這裡不能用信箱註冊，請用 Google 或 Apple 登入。"

# ---------- rollback ----------
sql -1 -f "$DOWN"; schema >"$OUT/down"
is "rollback: everything is back" "$(diff <(sed 's/,$//' "$OUT/before") <(sed 's/,$//' "$OUT/down") | grep -c '^<' || true)" 0
is "what stays" "$(diff "$OUT/before" "$OUT/down" | grep '^>' | grep -oE 'CREATE (TABLE|FUNCTION|TRIGGER|INDEX|POLICY) [a-z_.]+' | tr '\n' ' ')$(grants)" "CREATE FUNCTION public.note_apple_sign_in CREATE FUNCTION public.only_google_or_apple CREATE TABLE public.apple_grants CREATE TABLE public.apple_sign_ins CREATE INDEX apple_grants_user_idx CREATE INDEX apple_sign_ins_user_idx CREATE TRIGGER on_apple_sign_in 1:s1 16:s6"
is "signing in with Apple is still noted" "$(join 31 "'{}'"; apple 31 a31; sql -c "SELECT count(*) FROM apple_sign_ins")" 1
is "signing up and deleting work" "$(join 30 "'{}'"; name 30) $(by '"google"') $(sql -c "DELETE FROM auth.users WHERE id = id(16)"; grants)" "u30@example.com {} 1:s1"
sql -1 -f "$DOWN" 2>/dev/null; sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/up2"
is "rolled back twice, applied once more" "$(cmp "$OUT/up" "$OUT/up2" && echo same) $(grants)" "same 1:s1"
[[ "${GO_ON:-}" == 1 ]] || echo "ALL PASS"
