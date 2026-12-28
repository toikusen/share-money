#!/usr/bin/env bash
# SHARE-MANAGER-1: 0032 on existing data, stopping halfway, its rollback, and
# supabase/scripts/set_trip_manager.sql. Run through run_local.sh, which provides
# the database:  supabase/tests/run_local.sh manager_migration
# before_0032 = every migration up to 0031. Never points at a remote database.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
UP="$ROOT/supabase/migrations/0032_trip_managers.sql"
DOWN="$ROOT/supabase/rollback/0032_trip_managers.sql"
OP="$ROOT/supabase/scripts/set_trip_manager.sql"
export PGDATABASE=before_0032
OUT="$(mktemp -d "${TMPDIR:-/tmp}/sm-manager.XXXXXX")"; trap 'rm -rf "$OUT"' EXIT

sql() { psql -Atq -v ON_ERROR_STOP=1 "$@"; }
n=0
is() { if [[ "$2" == "$3" ]]; then n=$((n + 1)); echo "ok    $1"; else echo "FAIL  $1: got [$2], want [$3]"; exit 1; fi; }
schema() { pg_dump --schema-only --no-comments | grep -vE '^(--|\\(un)?restrict|$)'; }
# every row the ledger is made of, without the column 0032 adds
data() { sql -c "SELECT 'm', to_jsonb(x) - 'is_manager' FROM trip_members x UNION ALL SELECT 'e', to_jsonb(x) FROM expenses x
  UNION ALL SELECT 's', to_jsonb(x) FROM expense_splits x UNION ALL SELECT 'p', to_jsonb(x) FROM profiles x UNION ALL SELECT 't', to_jsonb(x) FROM trips x
  UNION ALL SELECT 'l', to_jsonb(x) FROM activity_logs x WHERE action NOT LIKE 'member.manager_%' ORDER BY 1, 2"; }
same() { diff "$1" "$2" >/dev/null && echo same || echo different; }

sql >/dev/null <<'SQL'
CREATE FUNCTION id(n int) RETURNS uuid LANGUAGE sql AS $$ SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
CREATE FUNCTION act(n int) RETURNS void LANGUAGE sql AS $$ SELECT set_config('request.jwt.claims', json_build_object('sub', id(n))::text, false) $$;
INSERT INTO auth.users (id, email) SELECT id(n), n || '@smoke.test' FROM generate_series(1, 4) n;
INSERT INTO trips (id, name, created_by) VALUES (id(100), 'trip', id(1));
INSERT INTO trip_members (trip_id, user_id) SELECT id(100), id(n) FROM generate_series(1, 3) n;
SELECT act(1);
SELECT add_offline_member(id(100), 'mom');
SELECT create_expense_with_splits(id(100), 'x', 30, 'TWD', id(1), now(),
  (SELECT jsonb_agg(jsonb_build_object('user_id', user_id, 'amount', 7.5)) FROM trip_members WHERE trip_id = id(100)));
SQL
schema >"$OUT/schema.before"; data >"$OUT/data.before"
MOM="$(sql -c "SELECT id FROM profiles WHERE offline_trip_id = id(100)")"

# ---------- the migration ----------
{ cat "$UP"; echo 'SELECT 1/0;'; } >"$OUT/broken.sql"
is "a run that fails at the end" "$(sql -1 -f "$OUT/broken.sql" >/dev/null 2>&1 && echo ran || echo stopped)" stopped
schema >"$OUT/schema.broken"
is "leaves nothing behind" "$(same "$OUT/schema.before" "$OUT/schema.broken")" same
sql -1 -f "$UP" 2>/dev/null
schema >"$OUT/schema.after"; data >"$OUT/data.after"
is "no row changed" "$(same "$OUT/data.before" "$OUT/data.after")" same
is "nobody is a manager" "$(sql -c 'SELECT count(*) FROM trip_members WHERE is_manager')" 0
sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/schema.again"
is "running it again changes nothing" "$(same "$OUT/schema.after" "$OUT/schema.again")" same

# ---------- the operator script ----------
op() { psql -Atq -v trip_id="$1" -v member_id="$2" -v mode="$3" -f "$OP" 2>&1 || true; }
managers() { sql -c "SELECT coalesce(string_agg(right(user_id::text, 1), ',' ORDER BY user_id), '-') FROM trip_members WHERE is_manager"; }
T="$(sql -c 'SELECT id(100)')"; U2="$(sql -c 'SELECT id(2)')"; U1="$(sql -c 'SELECT id(1)')"; U4="$(sql -c 'SELECT id(4)')"
grep -q 'now a manager' <<<"$(op "$T" "$U2" check)"; is "check saves nothing" "$(managers)$(sql -c "SELECT to_regclass('trip_manager_changes') IS NULL")" "-t"
op "$T" "$U2" apply >/dev/null; is "apply" "$(managers)" 2
grep -q 'already a manager' <<<"$(op "$T" "$U2" apply)"
is "apply again: no second backup" "$(managers) $(sql -c 'SELECT count(*) FROM trip_manager_changes')" "2 1"
is "undo that is only checked is refused" "$(op "$T" "$U2" undoo | grep -c 'mode must be')" 1
op "$T" "$U2" undo >/dev/null; is "undo" "$(managers)" -
is "undo again" "$(op "$T" "$U2" undo | grep -c 'nothing to undo') $(managers)" "1 -"
for who in "$U1:this is the trip creator" "$MOM:no account" "$U4:not a member"; do
  is "refused: ${who#*:}" "$(op "$T" "${who%%:*}" apply | grep -c "${who#*:}") $(managers)" "1 -"
done
is "refused: another trip" "$(op "$U4" "$U2" apply | grep -c 'no such trip')" 1
op "$T" "$U2" apply >/dev/null
sql -c "SELECT act(1)" -c "SELECT set_trip_manager(id(100), id(2), false)" -c "SELECT set_trip_manager(id(100), id(2), true)" >/dev/null
is "undo leaves the creator's later choice alone" "$(op "$T" "$U2" undo | grep -c 'the creator has decided since') $(managers)" "1 2"
sql -c "SELECT act(1)" -c "SELECT set_trip_manager(id(100), id(2), false)" >/dev/null
op "$T" "$U2" apply >/dev/null
sql -c "DELETE FROM trip_members WHERE user_id = id(2)" -c "INSERT INTO trip_members (trip_id, user_id, is_manager) VALUES (id(100), id(2), true)"
is "undo leaves a later membership alone" "$(op "$T" "$U2" undo | grep -c 'no longer the same') $(managers)" "1 2"
is "clients can't read the backup" "$(sql -c "SELECT has_table_privilege('authenticated', 'trip_manager_changes', 'SELECT')")" f

# ---------- the rollback, with a manager and entries about it ----------
sql -c "SELECT act(1)" -c "SELECT set_trip_manager(id(100), id(3), true)" >/dev/null
data >"$OUT/data.managed"
sql -1 -f "$DOWN" 2>/dev/null; schema >"$OUT/schema.back"; data >"$OUT/data.back"
is "rollback: schema and functions are what they were" "$(same "$OUT/schema.before" "$OUT/schema.back")" same
is "rollback: the ledger is untouched" "$(same "$OUT/data.managed" "$OUT/data.back")" same
is "rollback: no entry the old site can't show" "$(sql -c "SELECT count(*) FROM activity_logs WHERE action LIKE 'member.manager_%'")" 0
merge() { sql -c "SELECT act($1)" -c "BEGIN" -c "SELECT merge_offline_member(id(100), '$MOM', id(2), p->>'version', p->'choices') FROM preview_member_merge(id(100), '$MOM', id(2)) p" -c "ROLLBACK" 2>&1 | grep -oE 'NOT_OWNER|"already_done": false' | head -1 || true; }
is "rollback: the creator still merges" "$(merge 1)" '"already_done": false'
is "rollback: the former manager does not" "$(merge 3)" NOT_OWNER
sql -1 -f "$DOWN" 2>/dev/null; schema >"$OUT/schema.back2"
is "rollback again" "$(same "$OUT/schema.before" "$OUT/schema.back2")" same
sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/schema.redo"
is "0032 can be applied again" "$(same "$OUT/schema.after" "$OUT/schema.redo") $(managers)" "same -"
echo "manager_migration: ALL PASS ($n checks)"
