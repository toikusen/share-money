#!/usr/bin/env bash
# Runs the SQL smoke tests against a throwaway local Postgres, without Docker.
# Starts a temp cluster, adds the small slice of Supabase the migrations use
# (auth.users, auth.sessions, auth.uid(), anon/authenticated roles, the realtime publication),
# applies every migration in order, then runs each smoke file.
#
#   supabase/tests/run_local.sh                 # all *_smoke.sql
#   supabase/tests/run_local.sh guest_rls_smoke # one file (name without .sql)
#   supabase/tests/run_local.sh bind_race       # the two-connection tests
#   supabase/tests/run_local.sh avatar_migration # 0031 on existing data, and its rollback
#   supabase/tests/run_local.sh manager_migration # 0032 on existing data, its rollback, the operator script
#   supabase/tests/run_local.sh write_requests  # 0033: one form, one row, also with two connections
#   supabase/tests/run_local.sh notice_functions # 0034: what the writes answer, two connections, its rollback
#   supabase/tests/run_local.sh late_requests # 0035: late requests, two connections, its rollback
#   supabase/tests/run_local.sh late_settings # 0036: late settings, two connections, its rollback
#   supabase/tests/run_local.sh device_tokens # 0037: whose phone it is, one provider token, two connections, its rollback
#   supabase/tests/run_local.sh apple_sign_in # 0038: names, what is kept for Apple, who may sign up, its rollback
#   supabase/tests/run_local.sh user_content # 0039: refused words, reports, removing and suspending, its rollback
#   supabase/tests/run_local.sh blocking # 0040: blocking, every way in, what is hidden, two connections, its rollback
#   supabase/tests/run_local.sh profile_privacy # 0041: whose profile somebody can read, its rollback
#   KEEP=1 supabase/tests/run_local.sh          # leave the cluster running
#
# Needs initdb/pg_ctl/psql on PATH (e.g. brew install postgresql@17).
# Never points at a remote database.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PORT="${PORT:-$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')}"
DATA="$(mktemp -d "${TMPDIR:-/tmp}/sm-pg.XXXXXX")"
LOG="$DATA/server.log"
export PGHOST=127.0.0.1 PGPORT="$PORT" PGUSER=postgres PGDATABASE=postgres

cleanup() {
  if [[ "${KEEP:-}" == 1 ]]; then echo "cluster kept: $DATA (port $PORT)"; return; fi
  pg_ctl -D "$DATA/db" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$DATA"
}
trap cleanup EXIT

initdb -D "$DATA/db" -U postgres --auth=trust -E UTF8 >/dev/null
# autovacuum off: the smoke tests work in one open transaction, so it would find the
# tables empty and every later query plan would be made for no rows (minutes, not seconds).
pg_ctl -D "$DATA/db" -o "-p $PORT -k $DATA -c fsync=off -c autovacuum=off" -l "$LOG" -w start >/dev/null

psql -q -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE ROLE supabase_auth_admin NOLOGIN;
CREATE SCHEMA auth;
CREATE TABLE auth.users (
  id uuid PRIMARY KEY,
  email text,
  raw_user_meta_data jsonb DEFAULT '{}'::jsonb
);
CREATE TABLE auth.sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at timestamptz
);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid
$$;
GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
CREATE PUBLICATION supabase_realtime;
SQL

for f in "$ROOT"/supabase/migrations/*.sql; do
  # avatar_migration.sh needs a database from just before 0031.
  [[ "$f" == */0031_* ]] && psql -q -d template1 -c "CREATE DATABASE before_0031 TEMPLATE postgres"
  # the same for manager_migration.sh and 0032
  [[ "$f" == */0032_* ]] && psql -q -d template1 -c "CREATE DATABASE before_0032 TEMPLATE postgres"
  # and for notice_functions.sh and 0034
  [[ "$f" == */0034_* ]] && psql -q -d template1 -c "CREATE DATABASE before_0034 TEMPLATE postgres"
  # and for late_requests.sh and 0035
  [[ "$f" == */0035_* ]] && psql -q -d template1 -c "CREATE DATABASE before_0035 TEMPLATE postgres"
  # and for late_settings.sh and 0036
  [[ "$f" == */0036_* ]] && psql -q -d template1 -c "CREATE DATABASE before_0036 TEMPLATE postgres"
  # and for device_tokens.sh and 0037
  [[ "$f" == */0037_* ]] && psql -q -d template1 -c "CREATE DATABASE before_0037 TEMPLATE postgres"
  # and for apple_sign_in.sh and 0038
  [[ "$f" == */0038_* ]] && psql -q -d template1 -c "CREATE DATABASE before_0038 TEMPLATE postgres"
  # and for user_content.sh and 0039
  [[ "$f" == */0039_* ]] && psql -q -d template1 -c "CREATE DATABASE before_0039 TEMPLATE postgres"
  # and for blocking.sh and 0040
  [[ "$f" == */0040_* ]] && psql -q -d template1 -c "CREATE DATABASE before_0040 TEMPLATE postgres"
  # and for profile_privacy.sh and 0041
  [[ "$f" == */0041_* ]] && psql -q -d template1 -c "CREATE DATABASE before_0041 TEMPLATE postgres"
  psql -q -v ON_ERROR_STOP=1 -f "$f" >/dev/null 2>"$DATA/err" || { echo "MIGRATION FAILED: $f"; cat "$DATA/err"; exit 1; }
done
echo "migrations applied: $(ls "$ROOT"/supabase/migrations/*.sql | wc -l | tr -d ' ')"

race=0 avatars=0 managers=0 writes=0 notices=0 late=0 settings=0 devices=0 apple=0 content=0 blocking=0 privacy=0
if [[ $# -gt 0 ]]; then
  files=()
  for a in "$@"; do if [[ "$a" == bind_race ]]; then race=1; elif [[ "$a" == avatar_migration ]]; then avatars=1; elif [[ "$a" == manager_migration ]]; then managers=1; elif [[ "$a" == write_requests ]]; then writes=1; elif [[ "$a" == notice_functions ]]; then notices=1; elif [[ "$a" == late_requests ]]; then late=1; elif [[ "$a" == late_settings ]]; then settings=1; elif [[ "$a" == device_tokens ]]; then devices=1; elif [[ "$a" == apple_sign_in ]]; then apple=1; elif [[ "$a" == user_content ]]; then content=1; elif [[ "$a" == blocking ]]; then blocking=1; elif [[ "$a" == profile_privacy ]]; then privacy=1; else files+=("$ROOT/supabase/tests/$a.sql"); fi; done
else files=("$ROOT"/supabase/tests/*_smoke.sql); race=1 avatars=1 managers=1 writes=1 notices=1 late=1 settings=1 devices=1 apple=1 content=1 blocking=1 privacy=1; fi

fail=0
for f in ${files[@]+"${files[@]}"}; do
  name="$(basename "$f" .sql)"
  if out="$(psql -q -v ON_ERROR_STOP=1 -f "$f" 2>&1)" && grep -q "ALL PASS" <<<"$out"; then
    echo "PASS  $name"
  else
    echo "FAIL  $name"; echo "$out" | grep -vE "^(BEGIN|ROLLBACK|SET|INSERT|UPDATE|DELETE|CREATE|GRANT)" | tail -15
    fail=1
  fi
done

# Commits its fixtures, so it gets a copy of the database.
if [[ $race == 1 ]]; then
  psql -q -d template1 -c "CREATE DATABASE bind_race TEMPLATE postgres"
  if out="$(PGDATABASE=bind_race "$ROOT/supabase/tests/bind_race.sh" 2>&1)" && grep -q "ALL PASS" <<<"$out"; then
    echo "PASS  bind_race ($(grep -c '^ok' <<<"$out") cases)"
  else echo "FAIL  bind_race"; echo "$out"; fail=1; fi
fi
if [[ $avatars == 1 ]]; then
  if out="$("$ROOT/supabase/tests/avatar_migration.sh" 2>&1)" && grep -q "ALL PASS" <<<"$out"; then
    echo "PASS  avatar_migration ($(grep -c '^ok' <<<"$out") checks)"
  else echo "FAIL  avatar_migration"; echo "$out"; fail=1; fi
fi
if [[ $managers == 1 ]]; then
  if out="$("$ROOT/supabase/tests/manager_migration.sh" 2>&1)" && grep -q "ALL PASS" <<<"$out"; then
    echo "PASS  manager_migration ($(grep -c '^ok' <<<"$out") checks)"
  else echo "FAIL  manager_migration"; echo "$out"; fail=1; fi
fi
if [[ $writes == 1 ]]; then
  psql -q -d template1 -c "CREATE DATABASE write_requests TEMPLATE postgres"
  if out="$("$ROOT/supabase/tests/write_requests.sh" 2>&1)" && grep -q "ALL PASS" <<<"$out"; then
    echo "PASS  write_requests ($(grep -c '^ok' <<<"$out") checks)"
  else echo "FAIL  write_requests"; echo "$out"; fail=1; fi
fi
if [[ $notices == 1 ]]; then
  if out="$("$ROOT/supabase/tests/notice_functions.sh" 2>&1)" && grep -q "ALL PASS" <<<"$out"; then
    echo "PASS  notice_functions ($(grep -c '^ok' <<<"$out") checks)"
  else echo "FAIL  notice_functions"; echo "$out"; fail=1; fi
fi
if [[ $late == 1 ]]; then
  if out="$("$ROOT/supabase/tests/late_requests.sh" 2>&1)" && grep -q "ALL PASS" <<<"$out"; then
    echo "PASS  late_requests ($(grep -c '^ok' <<<"$out") checks)"
  else echo "FAIL  late_requests"; echo "$out"; fail=1; fi
fi
if [[ $settings == 1 ]]; then
  if out="$("$ROOT/supabase/tests/late_settings.sh" 2>&1)" && grep -q "ALL PASS" <<<"$out"; then
    echo "PASS  late_settings ($(grep -c '^ok' <<<"$out") checks)"
  else echo "FAIL  late_settings"; echo "$out"; fail=1; fi
fi
if [[ $devices == 1 ]]; then
  if out="$("$ROOT/supabase/tests/device_tokens.sh" 2>&1)" && grep -q "ALL PASS" <<<"$out"; then
    echo "PASS  device_tokens ($(grep -c '^ok' <<<"$out") checks)"
  else echo "FAIL  device_tokens"; echo "$out"; fail=1; fi
fi
if [[ $apple == 1 ]]; then
  if out="$("$ROOT/supabase/tests/apple_sign_in.sh" 2>&1)" && grep -q "ALL PASS" <<<"$out"; then
    echo "PASS  apple_sign_in ($(grep -c '^ok' <<<"$out") checks)"
  else echo "FAIL  apple_sign_in"; echo "$out"; fail=1; fi
fi
if [[ $content == 1 ]]; then
  if out="$("$ROOT/supabase/tests/user_content.sh" 2>&1)" && grep -q "ALL PASS" <<<"$out"; then
    echo "PASS  user_content ($(grep -c '^ok' <<<"$out") checks)"
  else echo "FAIL  user_content"; echo "$out"; fail=1; fi
fi
if [[ $blocking == 1 ]]; then
  if out="$("$ROOT/supabase/tests/blocking.sh" 2>&1)" && grep -q "ALL PASS" <<<"$out"; then
    echo "PASS  blocking ($(grep -c '^ok' <<<"$out") checks)"
  else echo "FAIL  blocking"; echo "$out"; fail=1; fi
fi
if [[ $privacy == 1 ]]; then
  if out="$("$ROOT/supabase/tests/profile_privacy.sh" 2>&1)" && grep -q "ALL PASS" <<<"$out"; then
    echo "PASS  profile_privacy ($(grep -c '^ok' <<<"$out") checks)"
  else echo "FAIL  profile_privacy"; echo "$out"; fail=1; fi
fi
exit $fail
