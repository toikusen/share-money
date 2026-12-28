#!/usr/bin/env bash
# Runs the SQL smoke tests against a throwaway local Postgres, without Docker.
# Starts a temp cluster, adds the small slice of Supabase the migrations use
# (auth.users, auth.uid(), anon/authenticated roles, the realtime publication),
# applies every migration in order, then runs each smoke file.
#
#   supabase/tests/run_local.sh                 # all *_smoke.sql
#   supabase/tests/run_local.sh guest_rls_smoke # one file (name without .sql)
#   supabase/tests/run_local.sh bind_race       # the two-connection tests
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
pg_ctl -D "$DATA/db" -o "-p $PORT -k $DATA" -l "$LOG" -w start >/dev/null

psql -q -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (
  id uuid PRIMARY KEY,
  email text,
  raw_user_meta_data jsonb DEFAULT '{}'::jsonb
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
  psql -q -v ON_ERROR_STOP=1 -f "$f" >/dev/null 2>"$DATA/err" || { echo "MIGRATION FAILED: $f"; cat "$DATA/err"; exit 1; }
done
echo "migrations applied: $(ls "$ROOT"/supabase/migrations/*.sql | wc -l | tr -d ' ')"

race=0
if [[ $# -gt 0 ]]; then
  files=()
  for a in "$@"; do if [[ "$a" == bind_race ]]; then race=1; else files+=("$ROOT/supabase/tests/$a.sql"); fi; done
else files=("$ROOT"/supabase/tests/*_smoke.sql); race=1; fi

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
exit $fail
