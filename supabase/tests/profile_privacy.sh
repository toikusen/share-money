#!/usr/bin/env bash
# SHARE-1329: whose profile somebody can read: their own, and that of people in or named by one of their
# ledgers. By id, in an embed, in a count; signed out; when a list fails; what the screens need; the rollback.
# Run through run_local.sh:  supabase/tests/run_local.sh profile_privacy
# GO_ON=1 also runs the checks after a failed one. before_0041 = every migration up to 0040. Never points at a remote database.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
UP="$ROOT/supabase/migrations/0041_profile_privacy.sql"
DOWN="$ROOT/supabase/rollback/0041_profile_privacy.sql"
export PGDATABASE=before_0041
OUT="$(mktemp -d "${TMPDIR:-/tmp}/sm-privacy.XXXXXX")"; trap 'rm -rf "$OUT"' EXIT

sql() { psql -Atq -v ON_ERROR_STOP=1 "$@"; }
is() { if [[ "$2" == "$3" ]]; then echo "ok    $1"; else echo "FAIL  $1: got [$2], want [$3]"; [[ "${GO_ON:-}" == 1 ]] || exit 1; fi; }
schema() { pg_dump --schema-only --no-comments | grep -vE '^(--|\\(un)?restrict|$)'; }
as() { printf "SET ROLE authenticated;\nSELECT set_config('request.jwt.claims', json_build_object('sub', id(%s))::text, false) \\\\g /dev/null\n" "$1"; }
# by <n> <sql>: as that person, over the API's role; the first line of the answer, or the error
by() { { as "$1"; printf '%s;\n' "$2"; } | psql -Atq 2>&1 | sed -E 's/^(psql:[^ ]* )?ERROR:  //' | head -1; }
NAMES="SELECT coalesce(string_agg(display_name, ' ' ORDER BY display_name COLLATE \"C\"), 'nobody') FROM profiles"
A="(SELECT id FROM trips WHERE invite_token = id(900))"
B="(SELECT id FROM trips WHERE invite_token = id(901))"
# spend <who> <ledger> <title>: paid by them, for them
spend() { by "$1" "SELECT create_expense_with_splits($2, '$3', 100, 'TWD', id($1), now(), jsonb_build_array(jsonb_build_object('user_id', id($1), 'amount', 100)))"; }

# The names sort as written here
sql -c "CREATE FUNCTION id(n int) RETURNS uuid LANGUAGE sql AS \$\$ SELECT (lpad(n::text, 4, '0') || '0000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid \$\$; GRANT EXECUTE ON FUNCTION id(int) TO public"
for n in 1 2 3 4 5 6 7 8; do sql -c "INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES (id($n), 'u$n@example.com', '{\"name\": \"P$n\"}')"; done
# Ledger A: 1 made it; 2; 5 took over a guest and was released again; 6 deletes the account; 7 took over a guest.
# Ledger B: 3 made it, with a guest. 4 is in none. 8 is in both.
by 1 "SELECT create_trip('A', NULL, NULL, NULL, NULL, 'travel')" >/dev/null
sql -c "UPDATE trips SET invite_token = id(900)"
by 3 "SELECT create_trip('B', NULL, NULL, NULL, NULL, 'travel')" >/dev/null
sql -c "UPDATE trips SET invite_token = id(901) WHERE invite_token <> id(900)"
for n in 2 6 8; do by $n "SELECT join_trip(id(900))" >/dev/null; done
by 8 "SELECT join_trip(id(901))" >/dev/null
guest_a="$(by 1 "SELECT add_offline_member($A, 'guestA')")"; guest_b="$(by 3 "SELECT add_offline_member($B, 'guestB')")"
for n in 5 7; do g="$(by 1 "SELECT add_offline_member($A, 'taken$n')")"; by $n "SELECT join_trip_as(id(900), '$g')" >/dev/null; done
for n in 2 5 6; do spend $n "$A" "by$n" >/dev/null; done
spend 3 "$B" by3 >/dev/null
by 1 "SELECT unbind_member($A, id(5))" >/dev/null
sql -c "UPDATE profiles SET display_name = 'deleted', deleted_at = now() WHERE id = id(6)"
# A ledger that was deleted leaves the profile of its guest behind
by 4 "SELECT create_trip('C', NULL, NULL, NULL, NULL, 'travel')" >/dev/null
by 4 "SELECT add_offline_member((SELECT id FROM trips WHERE name = 'C'), 'orphan')" >/dev/null
by 4 "DELETE FROM trips WHERE name = 'C'" >/dev/null
is "what there is to test with" "$(sql -c "$NAMES") | $(sql -c "SELECT string_agg(t.name || ':' || n, ' ' ORDER BY t.name) FROM trips t, LATERAL (SELECT count(*) n FROM trip_members m WHERE m.trip_id = t.id) c")" \
  "P1 P2 P3 P4 P5 P7 P8 deleted guestA guestB orphan taken5 taken7 | A:7 B:3"
is "before 0041: people in different ledgers read each other" "$(by 3 "SELECT display_name FROM profiles WHERE id = id(1)") $(by 1 "SELECT display_name FROM profiles WHERE id = id(3)") $(by 4 "SELECT count(*) > 7 FROM profiles")" "P1 P3 t"

# What the pages ask for, as PostgREST writes it: the members, who paid, who did it
page() { by "$1" "SELECT concat_ws(' | ',
  (SELECT string_agg(coalesce(p.display_name, '?'), ' ' ORDER BY p.display_name COLLATE \"C\") FROM trip_members m LEFT JOIN LATERAL (SELECT * FROM profiles p WHERE p.id = m.user_id) p ON true WHERE m.trip_id = $2),
  (SELECT string_agg(e.title || '=' || coalesce(p.display_name, '?'), ' ' ORDER BY e.title) FROM expenses e LEFT JOIN LATERAL (SELECT * FROM profiles p WHERE p.id = e.paid_by) p ON true WHERE e.trip_id = $2),
  (SELECT string_agg(DISTINCT coalesce(p.display_name, '?'), ' ') FROM activity_logs a LEFT JOIN LATERAL (SELECT * FROM profiles p WHERE p.id = a.actor_id) p ON true WHERE a.trip_id = $2))"; }
for n in 1 2 8; do page $n "$A"; done >"$OUT/pages"; page 3 "$B" >>"$OUT/pages"

schema >"$OUT/before"; sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/up"; sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/up1"
is "applied twice" "$(cmp "$OUT/up" "$OUT/up1" && echo same)" same

# ---------- nobody else ----------
is "another ledger: not by id, not in a count, not by the name" "$(by 3 "$NAMES WHERE id = id(1)") $(by 3 "SELECT count(*) FROM profiles WHERE id IN (id(1), id(2), id(4), id(5), id(6), id(7), '$guest_a')") $(by 3 "$NAMES WHERE display_name LIKE 'P%'")" "nobody 0 P3 P8"
is "and the other way round" "$(by 1 "$NAMES WHERE id IN (id(3), id(4), '$guest_b')") $(by 2 "SELECT count(*) FROM profiles WHERE id = id(3)")" "nobody 0"
is "all that the creator of A reads: no orphan, no guest that was taken over" "$(by 1 "$NAMES")" "P1 P2 P5 P7 P8 deleted guestA taken5"
is "all that the creator of B reads" "$(by 3 "$NAMES")" "P3 P8 guestB"
is "in both ledgers: both" "$(by 8 "$NAMES")" "P1 P2 P3 P5 P7 P8 deleted guestA guestB taken5"
is "in no ledger: only themselves" "$(by 4 "$NAMES")" P4
is "released from the ledger: only themselves" "$(by 5 "$NAMES")" P5
is "the lists themselves say no more than that" "$(by 4 "SELECT count(*) FROM (SELECT ledger_people() UNION ALL SELECT ledger_names()) x") $(by 3 "SELECT count(*) FROM profiles p WHERE p.id IN (SELECT ledger_people() UNION SELECT ledger_names())") $(by 3 "SELECT count(DISTINCT x) FROM (SELECT ledger_people() UNION ALL SELECT ledger_names()) y(x)")" "0 3 3"
is "nobody else's name can be written" "$(by 3 "WITH w AS (UPDATE profiles SET display_name = 'x' WHERE id = id(1) RETURNING 1) SELECT count(*) FROM w") $(sql -c "SELECT display_name FROM profiles WHERE id = id(1)")" "0 P1"

# ---------- signed out, and when it cannot be told ----------
is "signed out" "$(sql -c "SET ROLE anon; SELECT count(*) FROM profiles") $(psql -Atq -c "SET ROLE anon; SELECT ledger_people()" 2>&1 | head -1) $(psql -Atq -c "SET ROLE anon; SELECT ledger_names()" 2>&1 | head -1)" \
  "0 ERROR:  permission denied for function ledger_people ERROR:  permission denied for function ledger_names"
is "a token without a person" "$(sql -c "SET ROLE authenticated; SELECT count(*) FROM profiles") $(sql -c "SET request.jwt.claims = '{}'; SET ROLE authenticated; SELECT count(*) FROM profiles")" "0 0"
# broken <body of ledger_people>: what 1 then reads
broken() { { printf 'BEGIN;\nCREATE OR REPLACE FUNCTION ledger_people() RETURNS SETOF uuid LANGUAGE plpgsql STABLE SECURITY DEFINER AS $$ BEGIN %s END $$;\n' "$1"; as 1; printf '%s;\nROLLBACK;\n' "$2"; } | psql -Atq 2>&1 | sed -E 's/^(psql:[^ ]* )?ERROR:  //' | head -1; }
is "a list that fails: an error, and no rows" "$(broken "RAISE EXCEPTION 'broken';" "$NAMES")" broken
is "a list of nothing but null: whoever is not named by the ledger is gone, nobody is added" "$(broken 'RETURN NEXT NULL;' "$NAMES")" "P1 P2 P5 P7 P8 deleted taken5"

# ---------- everything that has to go on ----------
for n in 1 2 8; do page $n "$A"; done >"$OUT/pages1"; page 3 "$B" >>"$OUT/pages1"
is "the pages show the very same names" "$(diff "$OUT/pages" "$OUT/pages1" && echo same)" same
is "and none is missing, also of who left or is deleted" "$(grep -c '?' "$OUT/pages1" || true) $(by 2 "SELECT string_agg(DISTINCT p.display_name, ' ') FROM activity_logs a JOIN profiles p ON p.id = a.actor_id WHERE a.trip_id = $A AND a.actor_id IN (id(5), id(6))")" "0 P5 deleted"
sql -c "DELETE FROM trip_members WHERE trip_id = $A AND user_id = id(2); DELETE FROM activity_logs WHERE actor_id = id(2)"
is "a payer who was taken out by hand, without an entry: still has a name" "$(by 1 "SELECT p.display_name FROM expenses e JOIN profiles p ON p.id = e.paid_by WHERE e.title = 'by2'")" P2
is "and reads none of the others any more" "$(by 2 "$NAMES")" P2
sql -c "INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES (id(9), 'u9@example.com', '{\"name\": \"P9\"}')"
is "signing up: reads and renames themselves" "$(by 9 "$NAMES") $(by 9 "UPDATE profiles SET display_name = 'Q9' WHERE id = id(9) RETURNING display_name")" "P9 Q9"
is "the invite link, before joining: the guests, and no profile" "$(by 9 "SELECT string_agg(member_name, ' ' ORDER BY member_name) FROM peek_trip_invite(id(900))") $(by 9 "$NAMES")" "guestA taken5 Q9"
claim="$(by 1 "SELECT create_member_claim('$guest_a')")"
is "the claim link, before taking over" "$(by 9 "SELECT trip_name || ' ' || member_name FROM peek_member_claim('$claim')")" "A guestA"
by 9 "SELECT claim_offline_member('$claim')" >/dev/null
is "taken over: reads the ledger and is read" "$(by 9 "$NAMES") | $(by 1 "$NAMES WHERE id = id(9)")" "P1 P2 P5 P7 P8 Q9 deleted taken5 | Q9"
is "block: reported, hidden, and the name in the settings also without a ledger" "$(by 1 "SELECT block_member(id(50), $A, id(8))->>'status'") $(sql -c "DELETE FROM trip_members WHERE trip_id = $A AND user_id = id(8)"; by 1 "SELECT original_text('member', NULL, id(8))->>'name'")" "received P8"

# ---------- what it costs ----------
plan="$({ as 1; echo "EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) SELECT count(*) FROM profiles;"; } | psql -Atq)"
is "each list is made once, not for every profile" "$(grep -o 'hashed SubPlan [0-9]*' <<<"$plan" | sort -u | wc -l | tr -d ' ') $(grep -cE 'ProjectSet \(actual rows=[0-9.]+ loops=1\)' <<<"$plan") $(grep -c ProjectSet <<<"$plan")" "2 2 2"

# ---------- rollback ----------
sql -1 -f "$DOWN" 2>/dev/null; schema >"$OUT/down"
is "rollback: everything is back" "$(diff "$OUT/before" "$OUT/down" | grep -c '^[<>]' || true) $(by 3 "$NAMES WHERE id = id(1)")" "0 P1"
sql -1 -f "$DOWN" 2>/dev/null; sql -1 -f "$UP" 2>/dev/null
is "applied once more" "$(by 3 "$NAMES WHERE id = id(1)")" nobody
[[ "${GO_ON:-}" == 1 ]] || echo "ALL PASS"
