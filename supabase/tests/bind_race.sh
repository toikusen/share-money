#!/usr/bin/env bash
# SHARE-MERGE-2 / 3, SHARE-MANAGER-1: two real connections, binding, merging and undoing vs
# everything that writes the same trip, in both orders. Run through run_local.sh (it commits fixtures and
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
-- Returns once another connection waits for a lock this one holds. After 60 s it
-- returns anyway: nobody came, and the case then fails on what it expects.
-- Reads pg_locks, not pg_stat_activity, which stays the same within a transaction.
-- p_case is only there to be seen in the query text, by which one() finds it.
CREATE FUNCTION wait_until_blocking(p_case text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE give_up timestamptz := clock_timestamp() + interval '60 s';
BEGIN
  WHILE clock_timestamp() < give_up AND NOT EXISTS (
    SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))
  ) LOOP
    PERFORM pg_sleep(0.1);
  END LOOP;
END $$;
CREATE TABLE race (name text PRIMARY KEY, trip uuid, inv uuid, mom uuid, tok uuid, mom_exp uuid, me_exp uuid, shared uuid, prev jsonb);
-- a = creator, b = member, c / d = not members yet
CREATE FUNCTION who(p_case text, p text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  -- merge-*: b sorts after mom, so a delete reaches her split before b's
  SELECT CASE WHEN p_case LIKE 'merge-%' AND p = 'b' THEN overlay(md5(p_case || p) PLACING 'ffffffff' FROM 1)::uuid ELSE md5(p_case || p)::uuid END $$;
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
  r.prev := preview_member_merge(r.trip, r.mom, b);
  INSERT INTO race SELECT r.*;
END $$;
SQL

# name, who1, sql1, pause, who2, sql2, expected error of 1, expected error of 2
# ("-" = must succeed, "=text" = must succeed and print text)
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
add "join-self-then-claim" c 'SELECT join_trip(inv) FROM race WHERE name = :c' activity_logs c "$CLAIM" - MERGE_NOT_OWNER
add "join-self-then-pick"  c 'SELECT join_trip(inv) FROM race WHERE name = :c' activity_logs c "$PICK"  - ALREADY_MEMBER
add "two-pick"        c "$PICK"  trip_members d "$PICK"  - MEMBER_UNAVAILABLE
add "two-claim"       c "$CLAIM" trip_members d "$CLAIM" - INVALID_CLAIM
add "claim-then-pick" c "$CLAIM" trip_members d "$PICK"  - MEMBER_UNAVAILABLE
add "pick-then-claim" c "$PICK"  trip_members d "$CLAIM" - INVALID_CLAIM
add "double-click"    c "$PICK"  trip_members c "$PICK"  - -
add "remove-then-claim" a 'SELECT remove_offline_member(mom) FROM race WHERE name = :c' activity_logs c "$CLAIM" - INVALID_CLAIM
add "remove-then-pick"  a 'SELECT remove_offline_member(mom) FROM race WHERE name = :c' activity_logs c "$PICK"  - MEMBER_UNAVAILABLE
# the creator merges mom into b, who is already a member. Merge first: writers
# naming mom are refused. Writer first: the preview is outdated.
MERGE='SELECT merge_offline_member(trip, mom, who(name,$$b$$), prev->>$$version$$, prev->$$choices$$) FROM race WHERE name = :c'
RAWDEL='DELETE FROM expenses WHERE id = (SELECT shared FROM race WHERE name = :c)'
add "merge-then-rawdelete" a "$MERGE" expense_splits a "$RAWDEL" - -
add "merge-then-delete"    a "$MERGE" expense_splits a 'SELECT delete_expense(shared) FROM race WHERE name = :c' - -
add "merge-then-create"    a "$MERGE" expense_splits a "$OWNSPLIT" - SPLIT_USER_NOT_MEMBER
add "merge-then-paidby"    a "$MERGE" activity_logs  a "$PAIDBY"   - PAID_BY_NOT_MEMBER
add "merge-then-update"    a "$MERGE" activity_logs  a "$UPD"      - SPLIT_USER_NOT_MEMBER
add "merge-then-settle-to" a "$MERGE" activity_logs  a "$PAYMOM"   - SPLIT_USER_NOT_MEMBER
add "merge-then-settle-by" a "$MERGE" activity_logs  a "$MOMPAYS"  - PAID_BY_NOT_MEMBER
add "merge-then-claim"     a "$MERGE" trip_members   c "$CLAIM"    - INVALID_CLAIM
add "merge-then-pick"      a "$MERGE" trip_members   c "$PICK"     - MEMBER_UNAVAILABLE
add "merge-then-same"      a "$MERGE" trip_members   a "$MERGE"    - '="already_done": true'
add "merge-then-other"     a "$MERGE" trip_members   a 'SELECT merge_offline_member(trip, mom, who(name,$$a$$), $$x$$, $${}$$) FROM race WHERE name = :c' - MEMBER_UNAVAILABLE
add "create-then-merge"    a "$OWNSPLIT" expense_splits a "$MERGE" - PREVIEW_OUTDATED
add "update-then-merge"    a "$UPD"      activity_logs  a "$MERGE" - PREVIEW_OUTDATED
add "settle-then-merge"    a "$PAYMOM"   activity_logs  a "$MERGE" - PREVIEW_OUTDATED
add "delete-then-merge"    a 'SELECT delete_expense(shared) FROM race WHERE name = :c' activity_logs a "$MERGE" - PREVIEW_OUTDATED
add "rawdelete-then-merge" a "$RAWDEL"   expense_splits a "$MERGE" - PREVIEW_OUTDATED
add "claim-then-merge"     c "$CLAIM"    trip_members   a "$MERGE" - MEMBER_UNAVAILABLE
# undo-*: mom is merged into b first
UNMERGE='SELECT unbind_member(trip, who(name,$$b$$)) FROM race WHERE name = :c'
EDIT='SELECT update_expense_with_splits(shared, $$x$$, 20, $$TWD$$, who(name,$$a$$), now(), sp(who(name,$$a$$), who(name,$$b$$))) FROM race WHERE name = :c'
add "undo-then-update"     a "$UNMERGE" activity_logs  a "$EDIT"    - -
add "undo-then-rawdelete"  a "$UNMERGE" expense_splits a "$RAWDEL"  - -
add "undo-then-undo"       a "$UNMERGE" activity_logs  a "$UNMERGE" - NOT_BOUND
add "undo-after-update"    a "$EDIT"    activity_logs  a "$UNMERGE" - '="changed": [{'
add "undo-after-rawdelete" a "$RAWDEL"  expense_splits a "$UNMERGE" - '="deleted": 1'
# deadlock-*: one direct DELETE of many rows, highest id first, against our
# lowest first. It holds the trip's last expense when we start, and wants the
# first once we wait for that one. We give up (timeouts below), unchanged, with
# a code that says to retry.
MANYDEL='BEGIN; DELETE FROM expenses WHERE id = (SELECT greatest(me_exp, mom_exp, shared) FROM race WHERE name = :c); SELECT wait_until_blocking(:c); DELETE FROM expenses WHERE trip_id = (SELECT trip FROM race WHERE name = :c); COMMIT'
add "deadlock-merge"      a "$MANYDEL" "" a "$MERGE"   - TRY_AGAIN
add "deadlock-undo"       a "$MANYDEL" "" a "$UNMERGE" - TRY_AGAIN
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
# managers (0032). mgr-*: c is a member and a manager; mom is being merged into b.
DEMOTE='SELECT set_trip_manager(trip, who(name,$$c$$), false) FROM race WHERE name = :c'
PROMOTEB='SELECT set_trip_manager(trip, who(name,$$b$$), true) FROM race WHERE name = :c'
MLINK='SELECT create_member_claim(mom) FROM race WHERE name = :c'
add "mgr-merge-then-demote"  c "$MERGE"  trip_members  a "$DEMOTE" - -
add "mgr-demote-then-merge"  a "$DEMOTE" activity_logs c "$MERGE"  - NOT_OWNER
add "mgr-merge-two-same"     c "$MERGE"  trip_members  a "$MERGE"  - '="already_done": true'
add "mgr-merge-two-other"    c "$MERGE"  trip_members  a 'SELECT merge_offline_member(trip, mom, who(name,$$c$$), $$x$$, $${}$$) FROM race WHERE name = :c' - MEMBER_UNAVAILABLE
add "mgr-link-then-demote"   c "$MLINK"  member_claims a "$DEMOTE" - -
add "mgr-demote-then-link"   a "$DEMOTE" activity_logs c "$MLINK"  - NOT_OWNER
# an account being deleted (one UPDATE from the service role) and made a manager
gone() { echo 'UPDATE profiles SET deleted_at = now() WHERE id = who(:c, $$'"$1"'$$)'; }
slowgone() { echo "BEGIN; $(gone "$1"); SELECT pg_sleep(1.5), :c; COMMIT"; }
add "mgr-promote-then-gone"  a "$PROMOTEB" activity_logs b "$(gone b)" - -
add "mgr-gone-then-promote"  b "$(slowgone b)" "" a "$PROMOTEB" - TARGET_UNAVAILABLE
add "mgr-link-then-gone"     c "$MLINK"  member_claims c "$(gone c)" - -
add "mgr-gone-then-link"     c "$(slowgone c)" "" c "$MLINK" - NOT_OWNER
# boundm-*: c took over mom with a link and has nothing to confirm; b, a manager, releases c
PAYC='SELECT create_settlement(trip, who(name,$$c$$), 5, $$TWD$$, now()) FROM race WHERE name = :c'
PROMOTEC='SELECT set_trip_manager(trip, who(name,$$c$$), true) FROM race WHERE name = :c'
add "boundm-pay-then-release"     a "$PAYC"     activity_logs b "$UNBIND"   - TARGET_HAS_PENDING
add "boundm-release-then-pay"     b "$UNBIND"   activity_logs a "$PAYC"     - SPLIT_USER_NOT_MEMBER
add "boundm-promote-then-release" a "$PROMOTEC" activity_logs b "$UNBIND"   - TARGET_IS_MANAGER
add "boundm-release-then-promote" b "$UNBIND"   activity_logs a "$PROMOTEC" - TARGET_UNAVAILABLE
add "boundm-gone-then-release"    a "$(slowgone a)" ""        b "$UNBIND"   - OWNER_GONE
add "boundm-release-then-gone"    b "$UNBIND"   activity_logs a "$(gone a)" - -

run() { # file, case, who, pause, sql
  { echo "SELECT act('$2', '$3');"; [[ -n "$4" ]] && echo "SELECT set_config('test.pause', '$4', false);"
    # Each looks for a deadlock once, this long after it starts to wait. The first
    # starts just after the second, so the second looks late enough to find it
    # there, and the first much later, so that it is not the one to give up.
    [[ $2 == deadlock-* ]] && echo "SET deadlock_timeout = '$([[ $1 == *.1 ]] && echo 45s || echo 15s)';"
    local quoted="'$2'"; echo "${5//:c/$quoted};"; } | psql -Atq >"$1" 2>&1 || true
}
one() {
  IFS='~' read -r name w1 q1 pause w2 q2 e1 e2 <<<"$1"
  psql -q -v ON_ERROR_STOP=1 -c "SELECT fixture('$name')" >/dev/null
  if [[ $name == bound-* || $name == boundm-* ]]; then
    psql -q -v ON_ERROR_STOP=1 >/dev/null <<SQL
SELECT act('$name', 'c'); SELECT claim_offline_member(tok) FROM race WHERE name = '$name';
SELECT create_expense_with_splits(trip, 'by-c' || name, 10, 'TWD', who(name, 'c'), now(), sp(who(name, 'a'))) FROM race WHERE name = '$name';
SELECT act('$name', 'a'); SELECT create_settlement(trip, who(name, 'c'), 3, 'TWD', now()) FROM race WHERE name = '$name';
SQL
  fi
  if [[ $name == mgr-* ]]; then
    psql -q -v ON_ERROR_STOP=1 -c "INSERT INTO trip_members (trip_id, user_id, is_manager) SELECT trip, who(name, 'c'), true FROM race WHERE name = '$name'" >/dev/null
  fi
  if [[ $name == boundm-* ]]; then
    psql -q -v ON_ERROR_STOP=1 -c "UPDATE trip_members SET is_manager = true WHERE user_id = who('$name', 'b')" \
      -c "SELECT act('$name', 'c')" -c "${CCONF//:c/'$name'}" >/dev/null
  fi
  if [[ $name == undo-* || $name == deadlock-undo ]]; then
    psql -q -v ON_ERROR_STOP=1 -c "SELECT act('$name', 'a')" -c "${MERGE//:c/'$name'}" >/dev/null
  fi
  run "$OUT/$name.1" "$name" "$w1" "$pause" "$q1" & local p=$!
  # start the second one once the first is really asleep inside its RPC; after
  # the last try it starts anyway. deadlock-*: keep looking while the first runs,
  # as the second proves nothing if it gets to the rows before the first
  local tries=40; [[ $name == deadlock-* ]] && tries=400
  for _ in $(seq "$tries"); do
    [[ $name == deadlock-* ]] && ! kill -0 "$p" 2>/dev/null && break
    [[ "$(psql -Atc "SELECT count(*) FROM pg_stat_activity WHERE wait_event = 'PgSleep' AND query LIKE '%''$name''%'")" == 1 ]] && break
    [[ $name == bound-confirmall* ]] && { sleep 0.5; break; }
    sleep 0.1
  done
  run "$OUT/$name.2" "$name" "$w2" "" "$q2"; wait "$p"
  local bad=""
  for i in 1 2; do
    local want=$e1; [[ $i == 2 ]] && want=$e2
    if [[ $want == =* ]]; then grep -qF -- "${want#=}" "$OUT/$name.$i" || bad+=" session$i: expected ${want#=}, got: $(tr '\n' ' ' <"$OUT/$name.$i")"
    elif [[ $want == - ]]; then grep -q ERROR "$OUT/$name.$i" && bad+=" session$i: $(grep ERROR "$OUT/$name.$i")"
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
      (SELECT 'manager without an account' FROM trip_members tm JOIN profiles p ON p.id = tm.user_id, t WHERE trip_id = trip AND is_manager AND deleted_at IS NOT NULL LIMIT 1),
      (SELECT 'link of someone who may not' FROM member_claims c, race r, trip_members tm WHERE r.name = '$name' AND c.offline_id = r.mom
         AND tm.trip_id = r.trip AND tm.user_id = c.created_by AND NOT tm.is_manager AND c.created_by <> who(r.name, 'a') LIMIT 1),
      (SELECT 'member count ' || count(*) FROM m HAVING count(*) <> 3))")"
  [[ "$name" == join-self-then-* && "$left" == "member count 4" ]] && left=""   # plain join won: nobody bound
  [[ ( "$name" == merge-* || "$name" == remove-* || "$name" == deadlock-undo ) && "$left" == "member count 2" ]] && left=""                 # one person fewer, as asked
  # c is an extra member there, and mom is still one unless the merge went through
  [[ "$name" == mgr-* && "$name" != mgr-merge-* && "$left" == "member count 4" ]] && left=""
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
