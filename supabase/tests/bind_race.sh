#!/usr/bin/env bash
# SHARE-MERGE-2: two real connections, binding vs everything that writes the
# same trip, in both orders. Run through run_local.sh (it commits fixtures and
# adds a test trigger; never point it at a shared database).
#
# Each case has its own trip and runs in parallel with the others. The first
# session takes its locks and then sleeps: either inside the RPC (a trigger
# pauses it at a given table, `@table`) or just before COMMIT. The second starts
# meanwhile. Afterwards nothing may reference a non-member, every expense must
# still equal its splits, and nobody may have hit a deadlock.
set -euo pipefail
OUT="$(mktemp -d "${TMPDIR:-/tmp}/sm-race.XXXXXX")"
trap 'rm -rf "$OUT"' EXIT

psql -q -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
CREATE FUNCTION test_pause() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('test.pause', true) = TG_TABLE_NAME THEN
    PERFORM set_config('test.pause', '', false);
    PERFORM pg_sleep(1.5);
  END IF;
  RETURN coalesce(NEW, OLD);
END $$;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['trip_members', 'expenses', 'expense_splits', 'activity_logs', 'member_claims'] LOOP
    EXECUTE format('CREATE TRIGGER test_pause BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION test_pause()', t);
  END LOOP;
END $$;
CREATE TABLE race (name text PRIMARY KEY, trip uuid, inv uuid, mom uuid, tok uuid, mom_exp uuid, me_exp uuid, shared uuid);
-- a = creator, b = member, c / d = not members yet
CREATE FUNCTION who(p_case text, p text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  -- merge-*: b sorts after mom, so a delete reaches her split before b's
  SELECT CASE WHEN p_case LIKE 'merge-%' AND p = 'b' THEN 'ffffffff-ffff-4fff-8fff-ffffffffffff' ELSE md5(p_case || p)::uuid END $$;
CREATE FUNCTION act(p_case text, p text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', who(p_case, p))::text, false) $$;
CREATE FUNCTION sp(VARIADIC p uuid[]) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_agg(jsonb_build_object('user_id', u, 'amount', 10)) FROM unnest(p) u $$;
CREATE FUNCTION fixture(p_case text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE r race; a uuid := who(p_case, 'a'); b uuid := who(p_case, 'b');
BEGIN
  INSERT INTO auth.users (id, email) SELECT who(p_case, x), p_case || x || '@race.test' FROM unnest(ARRAY['a','b','c','d']) x;
  r.name := p_case;
  INSERT INTO trips (name, created_by) VALUES (p_case, a) RETURNING id, invite_token INTO r.trip, r.inv;
  INSERT INTO trip_members (trip_id, user_id) VALUES (r.trip, a), (r.trip, b);
  PERFORM act(p_case, 'a');
  r.mom := add_offline_member(r.trip, 'mom');
  r.tok := create_member_claim(r.mom);
  r.me_exp  := create_expense_with_splits(r.trip, 'mine', 20, 'TWD', a, now(), sp(a, b));
  r.mom_exp := create_expense_with_splits(r.trip, 'hers', 30, 'TWD', r.mom, now(), sp(a, b, r.mom));
  r.shared  := create_expense_with_splits(r.trip, 'ours', 30, 'TWD', a, now(), sp(a, r.mom, b));
  -- merge-*: only the shared expense, so the pause is on the row being deleted;
  -- remove-*: a member with records can't be removed
  IF p_case LIKE 'merge-%' OR p_case LIKE 'remove-%' THEN DELETE FROM expenses WHERE id = r.mom_exp; END IF;
  IF p_case LIKE 'remove-%' THEN DELETE FROM expenses WHERE id = r.shared; END IF;
  INSERT INTO race SELECT r.*;
END $$;
SQL

# name, who1, sql1, pause, who2, sql2, expected error of 1, expected error of 2  ("-" = must succeed)
CASES=()
add() { CASES+=("$1~$2~$3~$4~$5~$6~$7~$8"); }
CLAIM='SELECT claim_offline_member(tok) FROM race WHERE name = :c'
PICK='SELECT join_trip_as(inv, mom) FROM race WHERE name = :c'
OWNSPLIT='SELECT create_expense_with_splits(trip, $$x$$, 20, $$TWD$$, who(name,$$a$$), now(), sp(who(name,$$a$$), mom)) FROM race WHERE name = :c'
PAIDBY='SELECT create_expense_with_splits(trip, $$x$$, 10, $$TWD$$, mom, now(), sp(who(name,$$a$$))) FROM race WHERE name = :c'
UPD='SELECT update_expense_with_splits(me_exp, $$x$$, 20, $$TWD$$, who(name,$$a$$), now(), sp(who(name,$$a$$), mom)) FROM race WHERE name = :c'
PAYMOM='SELECT create_settlement(trip, mom, 7, $$TWD$$, now()) FROM race WHERE name = :c'
MOMPAYS='SELECT create_settlement(trip, who(name,$$a$$), 7, $$TWD$$, now(), mom) FROM race WHERE name = :c'
# bind first: later writers naming the vanished member are refused
for b in claim:"$CLAIM" pick:"$PICK"; do
  k=${b%%:*}; q=${b#*:}
  add "$k-then-create"     c "$q" activity_logs a "$OWNSPLIT" - SPLIT_USER_NOT_MEMBER
  add "$k-then-paidby"     c "$q" activity_logs a "$PAIDBY"   - PAID_BY_NOT_MEMBER
  add "$k-then-update"     c "$q" activity_logs a "$UPD"      - SPLIT_USER_NOT_MEMBER
  add "$k-then-settle-to"  c "$q" activity_logs a "$PAYMOM"   - SPLIT_USER_NOT_MEMBER
  add "$k-then-settle-by"  c "$q" activity_logs a "$MOMPAYS"  - PAID_BY_NOT_MEMBER
  add "$k-then-delete"     c "$q" trip_members  a 'SELECT delete_expense(mom_exp) FROM race WHERE name = :c' - -
  add "$k-then-rawdelete"  c "$q" trip_members  a 'DELETE FROM expenses WHERE id = (SELECT mom_exp FROM race WHERE name = :c)' - -
  add "$k-then-remove"     c "$q" trip_members  a 'SELECT remove_offline_member(mom) FROM race WHERE name = :c' - NOT_MEMBER
  add "$k-then-rename"     c "$q" trip_members  a 'SELECT rename_offline_member(mom, $$zz$$) FROM race WHERE name = :c' - NOT_MEMBER
  add "$k-then-link"       c "$q" trip_members  a 'SELECT create_member_claim(mom) FROM race WHERE name = :c' - NOT_MEMBER
  add "$k-then-join-self"  c "$q" trip_members  c 'SELECT join_trip(inv) FROM race WHERE name = :c' - -
  # writer first: the bind waits, then moves the new rows too
  add "create-then-$k"     a "$OWNSPLIT" expense_splits c "$q" - -
  add "paidby-then-$k"     a "$PAIDBY"   activity_logs  c "$q" - -
  add "update-then-$k"     a "$UPD"      activity_logs  c "$q" - -
  add "settle-to-then-$k"  a "$PAYMOM"   activity_logs  c "$q" - -
  add "settle-by-then-$k"  a "$MOMPAYS"  expense_splits c "$q" - -
  add "delete-then-$k"     a 'SELECT delete_expense(mom_exp) FROM race WHERE name = :c' activity_logs c "$q" - -
  add "link-then-$k"       a 'SELECT create_member_claim(mom) FROM race WHERE name = :c' member_claims c "$q" - "$([[ $k == claim ]] && echo INVALID_CLAIM || echo -)"
done
add "join-self-then-claim" c 'SELECT join_trip(inv) FROM race WHERE name = :c' activity_logs c "$CLAIM" - -
add "join-self-then-pick"  c 'SELECT join_trip(inv) FROM race WHERE name = :c' activity_logs c "$PICK"  - ALREADY_MEMBER
add "two-pick"        c "$PICK"  trip_members d "$PICK"  - MEMBER_UNAVAILABLE
add "two-claim"       c "$CLAIM" trip_members d "$CLAIM" - INVALID_CLAIM
add "claim-then-pick" c "$CLAIM" trip_members d "$PICK"  - MEMBER_UNAVAILABLE
add "pick-then-claim" c "$PICK"  trip_members d "$CLAIM" - INVALID_CLAIM
add "double-click"    c "$PICK"  trip_members c "$PICK"  - -
add "remove-then-claim" a 'SELECT remove_offline_member(mom) FROM race WHERE name = :c' activity_logs c "$CLAIM" - INVALID_CLAIM
add "remove-then-pick"  a 'SELECT remove_offline_member(mom) FROM race WHERE name = :c' activity_logs c "$PICK"  - MEMBER_UNAVAILABLE
# merge (b is already a member) vs a direct delete of a shared expense
add "merge-then-rawdelete" b "$CLAIM" expense_splits a 'DELETE FROM expenses WHERE id = (SELECT shared FROM race WHERE name = :c)' - -
# unbind: the account must not keep writing after it was removed
UNBIND='SELECT unbind_member(trip, who(name,$$c$$)) FROM race WHERE name = :c'
CMINE='SELECT create_expense_with_splits(trip, $$x$$, 20, $$TWD$$, who(name,$$c$$), now(), sp(who(name,$$a$$), who(name,$$c$$))) FROM race WHERE name = :c'
CEDIT='SELECT update_expense_with_splits((SELECT id FROM expenses WHERE trip_id = trip AND title = $$by-c$$ || name), $$y$$, 10, $$TWD$$, who(name,$$a$$), now(), sp(who(name,$$a$$))) FROM race WHERE name = :c'
CDEL='SELECT delete_expense((SELECT id FROM expenses WHERE title = $$by-c$$ || name)) FROM race WHERE name = :c'
CCONF='SELECT approve_expense((SELECT id FROM expenses WHERE trip_id = trip AND kind = $$settlement$$ AND id IN (SELECT expense_id FROM expense_splits WHERE user_id = who(name,$$c$$)))) FROM race WHERE name = :c'
add "bound-unbind-then-create"  a "$UNBIND" activity_logs c "$CMINE" - NOT_MEMBER
add "bound-unbind-then-edit"    a "$UNBIND" activity_logs c "$CEDIT" - NOT_OWNER
add "bound-unbind-then-delete"  a "$UNBIND" activity_logs c "$CDEL"  - NOT_OWNER
add "bound-create-then-unbind"  c "$CMINE"  activity_logs a "$UNBIND" - -
add "bound-confirm-then-unbind" c "$CCONF"  activity_logs a "$UNBIND" - -
add "bound-confirmall-then-unbind" c 'SELECT approve_all_pending()' activity_logs a "$UNBIND" - -

run() { # file, case, who, pause, sql
  { echo "SELECT act('$2', '$3');"; [[ -n "$4" ]] && echo "SELECT set_config('test.pause', '$4', false);"
    local quoted="'$2'"; echo "${5//:c/$quoted};"; } | psql -Atq >"$1" 2>&1 || true
}
one() {
  IFS='~' read -r name w1 q1 pause w2 q2 e1 e2 <<<"$1"
  psql -q -v ON_ERROR_STOP=1 -c "SELECT fixture('$name')" >/dev/null
  if [[ $name == bound-* ]]; then
    psql -q -v ON_ERROR_STOP=1 >/dev/null <<SQL
SELECT act('$name', 'c'); SELECT claim_offline_member(tok) FROM race WHERE name = '$name';
SELECT create_expense_with_splits(trip, 'by-c' || name, 10, 'TWD', who(name, 'c'), now(), sp(who(name, 'a'))) FROM race WHERE name = '$name';
SELECT act('$name', 'a'); SELECT create_settlement(trip, who(name, 'c'), 3, 'TWD', now()) FROM race WHERE name = '$name';
SQL
  fi
  run "$OUT/$name.1" "$name" "$w1" "$pause" "$q1" & local p=$!
  # start the second one once the first is really asleep inside its RPC
  for _ in $(seq 40); do
    [[ "$(psql -Atc "SELECT count(*) FROM pg_stat_activity WHERE wait_event = 'PgSleep' AND query LIKE '%''$name''%'")" == 1 ]] && break
    [[ $name == bound-confirmall* ]] && { sleep 0.5; break; }
    sleep 0.1
  done
  run "$OUT/$name.2" "$name" "$w2" "" "$q2"; wait "$p"
  local bad=""
  for i in 1 2; do
    local want=$e1; [[ $i == 2 ]] && want=$e2
    if [[ $want == - ]]; then grep -q ERROR "$OUT/$name.$i" && bad+=" session$i: $(grep ERROR "$OUT/$name.$i")"
    else grep -q "ERROR:  $want" "$OUT/$name.$i" || bad+=" session$i: expected $want, got: $(tr '\n' ' ' <"$OUT/$name.$i")"; fi
  done
  local left; left="$(psql -Atc "
    WITH t AS (SELECT trip FROM race WHERE name = '$name'), m AS (SELECT user_id FROM trip_members, t WHERE trip_id = trip)
    SELECT concat_ws(', ',
      (SELECT 'payer not a member' FROM expenses, t WHERE trip_id = trip AND paid_by NOT IN (SELECT * FROM m) LIMIT 1),
      (SELECT 'orphan split' FROM expense_splits s JOIN expenses e ON e.id = s.expense_id, t WHERE e.trip_id = trip AND s.user_id NOT IN (SELECT * FROM m) LIMIT 1),
      (SELECT 'splits do not add up' FROM expenses e, t WHERE e.trip_id = trip AND amount <> (SELECT sum(amount) FROM expense_splits WHERE expense_id = e.id) LIMIT 1),
      (SELECT 'log names a vanished member' FROM activity_logs a, t, race r WHERE r.name = '$name' AND r.name NOT LIKE 'remove-%' AND a.trip_id = t.trip
         AND a.details::text LIKE '%' || r.mom || '%' AND a.action <> 'member.unbound' AND r.mom NOT IN (SELECT * FROM m) LIMIT 1),
      (SELECT 'member count ' || count(*) FROM m HAVING count(*) <> 3))")"
  [[ "$name" == *join-self-then-pick && "$left" == "member count 4" ]] && left=""   # plain join won: nobody bound
  [[ ( "$name" == merge-* || "$name" == remove-* ) && "$left" == "member count 2" ]] && left=""                 # one person fewer, as asked
  [[ -n "$left" ]] && bad+=" data: $left"
  if [[ -n "$bad" ]]; then echo "FAIL  $name:$bad"; else echo "ok    $name"; fi
}

n=0
for c in "${CASES[@]}"; do
  one "$c" >"$OUT/result.$n" 2>&1 &
  n=$((n + 1)); (( n % 12 == 0 )) && wait
done
wait
cat "$OUT"/result.*
[[ "$(cat "$OUT"/result.* | grep -c '^ok')" == "$n" ]] || { echo "bind_race: FAILED"; exit 1; }
echo "bind_race: ALL PASS ($n cases)"
