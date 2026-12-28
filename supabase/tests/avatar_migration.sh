#!/usr/bin/env bash
# SHARE-AVATAR-1: 0031 moves profiles.avatar_url out and its rollback puts every
# value back. Also two-connection cases: a photo saved while its owner is being
# bound or deleted. Run through run_local.sh, which provides the databases:
#   supabase/tests/run_local.sh avatar_migration
# before_0031 = every migration up to 0030. Never points at a remote database.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
UP="$ROOT/supabase/migrations/0031_member_avatars.sql"
DOWN="$ROOT/supabase/rollback/0031_member_avatars.sql"
export PGDATABASE=before_0031
OUT="$(mktemp -d "${TMPDIR:-/tmp}/sm-avatar.XXXXXX")"; trap 'rm -rf "$OUT"' EXIT

sql() { psql -Atq -v ON_ERROR_STOP=1 "$@"; }
n=0
is() { if [[ "$2" == "$3" ]]; then n=$((n + 1)); echo "ok    $1"; else echo "FAIL  $1: got [$2], want [$3]"; exit 1; fi; }
urls() { sql -c "SELECT id, coalesce(to_json(avatar_url)::text, 'NULL') FROM profiles $1 ORDER BY id"; }
up() { sql -f "$UP" 2>/dev/null; }
schema() { pg_dump --schema-only --no-comments | grep -vE '^(--|\\(un)?restrict|$)'; }

# ---------- what production can hold ----------
sql <<'SQL'
CREATE FUNCTION id(n int) RETURNS uuid LANGUAGE sql AS $$ SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
INSERT INTO auth.users (id, email, raw_user_meta_data)
SELECT id(n), n || '@smoke.test', jsonb_build_object('name', 'U' || n, 'avatar_url', u) FROM (VALUES
  (1, 'https://lh3.googleusercontent.com/a/ONE=s96-c'), (2, 'https://evil.example/x.png?a=1&b=''2'''), (3, NULL), (4, ''),
  (5, 'http://lh3.googleusercontent.com/a/FIVE'), (6, 'https://lh3.googleusercontent.com/a/SIX=s96-c'),
  (7, 'https://lh3.googleusercontent.com/' || repeat('long', 2000)), (8, E' 中文\n '), (9, 'https://lh3.googleusercontent.com/a/NINE')) v(n, u);
UPDATE profiles SET deleted_at = now() WHERE id = id(9);  -- should not exist, but must not break or show
INSERT INTO trips (id, name, created_by) VALUES (id(100), 'trip', id(1)), (id(101), 'race', id(1)), (id(102), 'race', id(1));
INSERT INTO trip_members (trip_id, user_id) SELECT id(100), id(n) FROM generate_series(1, 9) n;
INSERT INTO trip_members (trip_id, user_id) VALUES (id(101), id(1)), (id(102), id(1));
INSERT INTO profiles (id, display_name, offline_trip_id) VALUES (id(50), '媽媽', id(101)), (id(51), '爸爸', id(102));
INSERT INTO trip_members (trip_id, user_id) VALUES (id(101), id(50)), (id(102), id(51));
SQL
urls "" >"$OUT/before"; schema >"$OUT/schema.before"

# ---------- a failed move changes nothing ----------
sql -c "ALTER TABLE profiles ADD CONSTRAINT block CHECK (avatar_url IS NOT NULL OR id NOT IN (id(1), id(2)))"
is "0031 stops when it cannot clear the column" "$(up && echo ran || echo stopped)" stopped
is "  and no URL was lost" "$(urls "")" "$(cat "$OUT/before")"
is "  and none was copied" "$(sql -c 'SELECT count(*) FROM member_avatars')" 0
sql -c "ALTER TABLE profiles DROP CONSTRAINT block"

# ---------- the move ----------
up
is "avatar_url is empty for everyone" "$(sql -c 'SELECT count(*) FROM profiles WHERE avatar_url IS NOT NULL')" 0
is "every value is kept" "$(sql -c 'SELECT count(*) FROM member_avatars')" "$(grep -vc '|NULL$' "$OUT/before")"
is "only Google photos show" "$(sql -c "SELECT set_config('request.jwt.claims', format('{\"sub\":\"%s\"}', id(3)), false)" \
  -c 'SELECT string_agg(right(user_id::text, 1), $$,$$ ORDER BY user_id) FROM get_trip_avatars(id(100))' | tail -1)" "1,6"
up
is "running it again changes nothing" "$(sql -c 'SELECT count(*) FROM member_avatars WHERE original_url IS NOT NULL')" "$(grep -vc '|NULL$' "$OUT/before")"

# ---------- life goes on: 6 deletes the account, 1 picks letters, 10 signs up ----------
sql -c "UPDATE profiles SET avatar_url = NULL, deleted_at = now() WHERE id = id(6)" \
    -c "INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES (id(10), 'x@smoke.test', '{\"avatar_url\":\"https://lh3.googleusercontent.com/a/TEN\"}')" \
    -c "SELECT set_config('request.jwt.claims', format('{\"sub\":\"%s\"}', id(1)), false)" -c "SELECT set_avatar(id(1), 'text')" >/dev/null
is "nothing is kept of a deleted account" "$(sql -c 'SELECT count(*) FROM member_avatars WHERE user_id = id(6)')" 0

# ---------- two connections ----------
# first <sql> holds its locks for a second; second <sql> starts meanwhile
img="$( { cat "$ROOT/supabase/tests/avatar_images.sql"; echo "SELECT b64 FROM img WHERE name = 'webp lossless';"; } | sql | tail -1)"
as() { echo "SELECT set_config('request.jwt.claims', format('{\"sub\":\"%s\"}', id($1)), false);"; }
race() { # first, second, wait until the second is blocked
  { echo "BEGIN;"; echo "$1"; echo "SELECT pg_sleep(1.5); COMMIT;"; } | sql >"$OUT/1" 2>&1 & local p=$!
  for _ in $(seq 100); do [[ "$(sql -c "SELECT count(*) FROM pg_stat_activity WHERE wait_event = 'PgSleep'")" == 1 ]] && break; sleep 0.05; done
  echo "$2" | sql >"$OUT/2" 2>&1 || true
  wait "$p" || { cat "$OUT/1"; exit 1; }
}
put() { echo "$(as "$1") SELECT set_avatar(id($2), 'upload', '$img');"; }
err() { grep -o 'NOT_ALLOWED\|deadlock' "$OUT/2" || echo none; }
rows() { sql -c "SELECT count(*) FROM member_avatars WHERE user_id = id($1)"; }
bind() { echo "$(as "$1") SELECT claim_offline_member('$(sql -c "$(as 1)" -c "SELECT create_member_claim(id($2))" | tail -1)');"; }
delete() { echo "UPDATE profiles SET avatar_url = NULL, deleted_at = now() WHERE id = id($1);"; }

race "$(bind 3 50)" "$(put 1 50)"
is "photo while a bind finishes: refused" "$(err) $(rows 50)" "NOT_ALLOWED 0"
race "$(put 1 51)" "$(bind 3 51)"
is "bind while a photo is saved: photo dropped" "$(err) $(rows 51)" "none 0"
race "$(delete 4)" "$(put 4 4)"
is "photo while the account is deleted: refused" "$(err) $(rows 4)" "NOT_ALLOWED 0"
race "$(put 5 5)" "$(delete 5)"
is "account deleted while a photo is saved: photo dropped" "$(err) $(rows 5)" "none 0"

# ---------- rollback ----------
sql -1 -f "$DOWN"
is "every other URL is back, word for word" "$(urls "WHERE id NOT IN (id(4), id(5), id(6), id(10))")" \
   "$(grep -vE '^[^|]*0000(4|5|6)\|' "$OUT/before")"
is "accounts deleted since stay empty" "$(sql -c 'SELECT count(*) FROM profiles WHERE id IN (id(4), id(5), id(6)) AND avatar_url IS NOT NULL')" 0
is "a sign-up since then has its URL" "$(sql -c 'SELECT avatar_url FROM profiles WHERE id = id(10)')" "https://lh3.googleusercontent.com/a/TEN"
is "schema is what it was" "$(schema | diff "$OUT/schema.before" - && echo same)" same
up
is "0031 can be applied again" "$(sql -c 'SELECT count(*) FROM profiles WHERE avatar_url IS NOT NULL')" 0

echo "avatar_migration: ALL PASS ($n checks)"
