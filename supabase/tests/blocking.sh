#!/usr/bin/env bash
# SHARE-IOS-3C: blocking, every way into a ledger, what is hidden from whom; also with two
# connections, who may call what, the rollback and applying it again.
# Run through run_local.sh:  supabase/tests/run_local.sh blocking
# GO_ON=1 also runs the checks after a failed one. before_0040 = every migration up to 0039. Never points at a remote database.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
UP="$ROOT/supabase/migrations/0040_blocking.sql"
DOWN="$ROOT/supabase/rollback/0040_blocking.sql"
export PGDATABASE=before_0040
OUT="$(mktemp -d "${TMPDIR:-/tmp}/sm-blocking.XXXXXX")"; trap 'rm -rf "$OUT"' EXIT

sql() { psql -Atq -v ON_ERROR_STOP=1 "$@"; }
is() { if [[ "$2" == "$3" ]]; then echo "ok    $1"; else echo "FAIL  $1: got [$2], want [$3]"; [[ "${GO_ON:-}" == 1 ]] || exit 1; fi; }
schema() { pg_dump --schema-only --no-comments | grep -vE '^(--|\\(un)?restrict|$)'; }
as() { printf "SET ROLE authenticated;\nSELECT set_config('request.jwt.claims', json_build_object('sub', id(%s))::text, false) \\\\g /dev/null\n" "$1"; }
# by <n> <sql>: as that person, over the API's role; the first line of the answer, or the error
by() { { as "$1"; printf '%s;\n' "$2"; } | psql -Atq 2>&1 | sed -E 's/^(psql:[^ ]* )?ERROR:  //' | head -1; }
T="(SELECT id FROM trips WHERE invite_token = id(900))"
in_it() { sql -c "SELECT count(*) FROM trip_members WHERE trip_id = $T AND user_id = id($1)"; }
out() { sql -c "DELETE FROM trip_members WHERE trip_id = $T AND user_id = id($1)"; }
# block <who> <whom> <request>
block() { by "$1" "SELECT block_member(id($3), $T, id($2))->>'status'"; }
unblock() { by "$1" "SELECT unblock_member(id($2))" >/dev/null; }
money() { sql -c "SELECT md5(string_agg(concat_ws('|', e.id, e.title, e.note, e.amount, e.currency, e.paid_by, e.created_by, (SELECT string_agg(concat_ws(':', s.user_id, s.amount, s.approval_status), ',' ORDER BY s.user_id) FROM expense_splits s WHERE s.expense_id = e.id)), ';' ORDER BY e.id)) FROM expenses e WHERE e.trip_id = $T"; }
reported() { by "$1" "SELECT my_hidden()->'reported'"; }
# Whether the notices of this person get the fixed text
fixed() { sql -c "SET ROLE service_role; SELECT count(*) FROM who_hides(ARRAY[id($1)])"; }
# What person 3 can read of the ledger, as the API gives it
third() { { as 3; echo "SELECT md5(jsonb_build_object('m', (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.user_id) FROM trip_members m), 'p', (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM profiles p), 'e', (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM expenses e), 'a', (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM activity_logs a), 'h', my_hidden(), 'n', get_pending_review_count())::text);"; } | psql -Atq; }
spend() { by "$1" "SELECT create_expense_with_splits($T, '$2', 300, 'TWD', id($1), now(), jsonb_build_array(jsonb_build_object('user_id', id(1), 'amount', 100), jsonb_build_object('user_id', id(2), 'amount', 100), jsonb_build_object('user_id', id(3), 'amount', 100)), '備註')"; }

sql -c "CREATE FUNCTION id(n int) RETURNS uuid LANGUAGE sql AS \$\$ SELECT (lpad(n::text, 4, '0') || '0000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid \$\$; GRANT EXECUTE ON FUNCTION id(int) TO public"
for n in 1 2 3 4 5; do sql -c "INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES (id($n), 'u$n@example.com', '{\"name\": \"人$n\"}')"; done
by 1 "SELECT create_trip('花蓮', NULL, NULL, NULL, NULL, 'travel')" >/dev/null
sql -c "UPDATE trips SET invite_token = id(900)"
[[ "$(sql -c "SELECT count(*) FROM trips WHERE invite_token = id(900)")" == 1 ]] || { echo "FAIL  there is no ledger to test with"; exit 1; }
# Who is just joining cannot read the ledger in that same statement yet
trip="$(sql -c "SELECT $T")"
for n in 2 3; do by $n "SELECT join_trip(id(900))" >/dev/null; done
by 3 "SELECT send_report(id(40), 'member', $T, id(2))" >/dev/null
schema >"$OUT/before"; sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/up"; sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/up1"
is "applied twice" "$(cmp "$OUT/up" "$OUT/up1" && echo same)" same
is "reported before there was hiding: kept, and hides nothing" "$(sql -c "SELECT count(*) FROM reports WHERE reporter_id = id(3)") $(reported 3) $(fixed 3)" "1 0 0"
is "one that is written from now on hides, also without its request" "$(sql -c "SELECT column_default FROM information_schema.columns WHERE table_name = 'reports' AND column_name = 'hides'")" true

# ---------- blocking ----------
first="$(spend 1 '早餐')"; theirs="$(spend 2 '難聽的標題')"; spend 3 '午餐' >/dev/null
by 2 "SELECT create_settlement($T, id(1), 50, 'TWD', now())" >/dev/null
before="$(money)"; saw="$(third)"
is "blocked, and reported with it" "$(block 1 2 50) $(sql -c "SELECT count(*) FROM reports WHERE reporter_id = id(1) AND kind = 'member' AND target_id = id(2)")" "received 1"
is "sent again, and again with another number" "$(block 1 2 50) $(block 1 2 51) $(sql -c "SELECT count(*) FROM member_blocks")" "already already 1"
is "not one amount, title, share or state moved" "$(money)" "$before"
is "the third person reads the very same" "$(third)" "$saw"
is "myself, no member, an outsider asks" "$(block 1 1 52) $(block 1 4 53) $(block 4 2 54)" "TARGET_UNAVAILABLE TARGET_UNAVAILABLE NOT_MEMBER"
mom="$(by 1 "SELECT add_offline_member($T, '媽媽')")"
is "an offline member cannot be blocked" "$(by 1 "SELECT block_member(id(55), $T, '$mom')")" TARGET_UNAVAILABLE
is "only I learn about it" "$(by 1 "SELECT my_hidden()->'blocked'->0->>'id' = id(2)::text") $(by 2 "SELECT my_hidden()->'blocked'") $(by 2 "SELECT count(*) FROM member_blocks")" "t [] permission denied for table member_blocks"
is "who hides anything: for the server only" "$(by 2 "SELECT who_hides(ARRAY[id(1)])") | $(sql -c "SET ROLE service_role; SELECT string_agg(x::text, ',') = id(1)::text FROM who_hides(ARRAY[id(1), id(2), id(3)]) x")" "permission denied for function who_hides | t"

# ---------- every way in ----------
token="$(by 1 "SELECT create_member_claim('$mom')")"
is "already in it: the invitation works as before" "$(by 2 "SELECT join_trip(id(900)) = '$trip'") $(by 2 "SELECT count(*) FROM peek_trip_invite(id(900))")" "t 0"
is "the blocker is told before joining, the blocked is not" "$(by 1 "SELECT blocked_in_link(id(900))") $(by 1 "SELECT blocked_in_link('$token')") $(by 2 "SELECT blocked_in_link(id(900))") $(by 1 "SELECT blocked_in_link(id(901))")" "t t f f"
block 1 3 56 >/dev/null; out 3
is "blocked by the creator: join, join as, claim" "$(by 3 "SELECT join_trip(id(900))") $(by 3 "SELECT join_trip_as(id(900), '$mom')") $(by 3 "SELECT claim_offline_member('$token')") $(in_it 3)" "INVALID_TOKEN INVALID_TOKEN INVALID_CLAIM 0"
is "the same words as for a link that never was" "$(by 3 "SELECT join_trip(id(901))") $(by 3 "SELECT claim_offline_member(id(901))")" "INVALID_TOKEN INVALID_CLAIM"
is "both previews" "$(by 3 "SELECT * FROM peek_trip_invite(id(900))") $(by 3 "SELECT * FROM peek_member_claim('$token')")" "INVALID_TOKEN INVALID_CLAIM"
is "others can still join" "$(by 4 "SELECT join_trip(id(900)) = '$trip'")" t
unblock 1 3
is "unblocked: back in, and the name is shown" "$(by 3 "SELECT join_trip(id(900)) = '$trip'") $(in_it 3) $(by 1 "SELECT my_hidden()->'members' ? id(3)::text")" "t 1 f"
sql -c "INSERT INTO member_blocks VALUES (id(2), id(5))"
is "blocked by somebody else: does not decide for the ledger" "$(by 5 "SELECT join_trip(id(900)) = '$trip'")" t
is "merging into a blocked member still works" "$(by 1 "SELECT merge_offline_member($T, '$mom', id(2), (preview_member_merge($T, '$mom', id(2), '{}')->>'version'), '{}')->>'offline_name'")" 媽媽

# ---------- what is hidden ----------
K() { by "$1" "SELECT known_texts($T, ARRAY['早餐', '難聽的標題', '午餐', '沒有人寫過'])->'$2'"; }
is "titles: only what somebody else certainly wrote" "$(K 1 titles)" '["午餐", "早餐"]'
is "what a blocked person was called before" "$(K 1 names) $(K 3 names)" '["媽媽"] []'
is "not in the ledger" "$(out 4; K 4 titles)" NOT_MEMBER
lunch="$(sql -c "SELECT id FROM expenses WHERE title = '午餐'")"
by 1 "SELECT send_report(id(60), 'expense', $T, '$lunch')" >/dev/null
is "reported: hidden from me, and its title in the activity" "$(by 1 "SELECT my_hidden()->'expenses' ? '$lunch'") $(K 1 titles) $(K 3 titles)" 't ["早餐"] ["午餐", "早餐", "難聽的標題"]'
sql -c "UPDATE expenses SET created_by = id(1) WHERE id = '$lunch'"
is "reported, and mine by now: not hidden" "$(by 1 "SELECT my_hidden()->'expenses'")" "[]"
sql -c "UPDATE expenses SET created_by = id(3) WHERE id = '$lunch'"
is "the original, for its members" "$(by 1 "SELECT original_text('expense', $T, '$theirs')") $(by 4 "SELECT coalesce(original_text('expense', $T, '$theirs')::text, 'nothing')")" '{"note": "備註", "title": "難聽的標題"} nothing'
is "the name of whom I blocked, without a ledger" "$(by 1 "SELECT original_text('member', NULL, id(2))") $(by 4 "SELECT coalesce(original_text('member', NULL, id(2))::text, 'nothing')")" '{"name": "人2"} nothing'
unblock 1 2
is "unblocked and reported once more: hidden again, not blocked" "$(by 1 "SELECT my_hidden()->'members' ? id(2)::text") $(by 1 "SELECT send_report(id(61), 'member', $T, id(2))->>'status'") $(by 1 "SELECT my_hidden()->'members' ? id(2)::text") $(by 1 "SELECT my_hidden()->'blocked'")" "f already t []"

# ---------- no longer hidden ----------
by 3 "SELECT send_report(id(62), 'expense', $T, '$first')" >/dev/null
is "how many: the person and the lunch, each has their own" "$(reported 1) $(reported 3) $(reported 2)" "2 1 0"
sql -c "UPDATE expenses SET created_by = id(1) WHERE id = '$lunch'"
is "mine by now: in no list, but it counts" "$(by 1 "SELECT my_hidden()->'expenses'") $(reported 1)" "[] 2"
gone="$(spend 3 '刪掉的')"; by 1 "SELECT send_report(id(63), 'expense', $T, '$gone')" >/dev/null; by 3 "SELECT drop_expense('$gone', (SELECT version FROM expenses WHERE id = '$gone'))" >/dev/null
is "deleted: it counts" "$(sql -c "SELECT count(*) FROM expenses WHERE id = '$gone'") $(reported 1)" "0 3"
block 1 2 64 >/dev/null
is "blocked: no longer counted as reported" "$(reported 1)" 2
kept="$(sql -c "SELECT count(*), count(*) FILTER (WHERE closed_at IS NULL), (SELECT count(*) FROM report_snapshots) FROM reports")"; before="$(money)"
is "signed out: nothing" "$(psql -Atq -c "SET ROLE anon; SELECT show_reported()" 2>&1 | sed -E 's/^ERROR:  //' | head -1)" "permission denied for function show_reported"
by 1 "SELECT show_reported()" >/dev/null
is "all of it shown; whom I blocked stays hidden, the notices fixed" "$(reported 1) $(by 1 "SELECT (my_hidden() - 'blocked')::text") $(by 1 "SELECT jsonb_array_length(my_hidden()->'blocked')") $(fixed 1)" '0 {"trips": [], "entries": [], "members": [], "expenses": [], "reported": 0} 1 1'
is "nothing of anybody else" "$(reported 3) $(by 3 "SELECT my_hidden()->'expenses' ? '$first'") $(fixed 3)" "1 t 1"
is "the reports are all kept, and no amount moved" "$(sql -c "SELECT count(*), count(*) FILTER (WHERE closed_at IS NULL), (SELECT count(*) FROM report_snapshots) FROM reports") $([[ "$(money)" == "$before" ]] && echo same)" "$kept same"
unblock 1 2
is "nobody blocked either: the notices are as before" "$(reported 1) $(fixed 1)" "0 0"
by 1 "SELECT send_report(id(63), 'expense', $T, '$gone')" >/dev/null
is "an old request that comes again hides nothing" "$(reported 1)" 0
by 1 "SELECT send_report(id(65), 'member', $T, id(2))" >/dev/null
is "reported again: hidden again" "$(reported 1) $(fixed 1)" "1 1"
sql -1 -f "$UP" 2>/dev/null
is "applied again: what hides goes on hiding" "$(reported 1) $(fixed 1)" "1 1"
by 1 "SELECT show_member(id(2))" >/dev/null
is "the one person, no longer hidden" "$(reported 1) $(by 1 "SELECT my_hidden()->'members' ? id(2)::text")" "0 f"
by 1 "SELECT send_report(id(66), 'member', $T, id(2))" >/dev/null; block 1 2 67 >/dev/null
by 1 "SELECT show_member(id(2))" >/dev/null
is "pressed on a page from before I blocked them: still blocked, still hidden" "$(by 1 "SELECT my_hidden()->'blocked'->0->>'id' = id(2)::text") $(by 1 "SELECT my_hidden()->'members' ? id(2)::text") $(fixed 1)" "t t 1"
by 2 "SELECT show_member(id(2))" >/dev/null
is "somebody else showing them changes nothing for me" "$(by 1 "SELECT my_hidden()->'members' ? id(2)::text")" t
is "signed out: not this one either" "$(psql -Atq -c "SET ROLE anon; SELECT show_member(id(2))" 2>&1 | sed -E 's/^ERROR:  //' | head -1)" "permission denied for function show_member"
unblock 1 2; sql -c "UPDATE expenses SET created_by = id(3) WHERE id = '$lunch'"

# ---------- offline members ----------
N() { by 1 "SELECT known_texts($T, '{}')->'$1'"; }
# hid <offline id>: whether every id the entries have for it is in the answer
hid() { by 1 "SELECT (known_texts($T, '{}')->'offline') ?& ARRAY['$1', (SELECT DISTINCT details->>'offline_id' FROM activity_logs WHERE trip_id = $T AND action = 'member.added_offline' AND details->>'name' = '$2')]"; }
merge() { by 1 "SELECT merge_offline_member($T, '$1', id($2), (preview_member_merge($T, '$1', id($2), '{}')->>'version'), '{}')->>'already_done'"; }
is "nobody is hidden: no ids, no names" "$(N offline) $(N names)" "[] []"
by 1 "SELECT send_report(id(70), 'member', $T, id(3))" >/dev/null
is "an account that was reported is no offline member" "$(N offline) $(N names)" "[] []"
by 1 "SELECT show_reported()" >/dev/null
kid="$(by 3 "SELECT add_offline_member($T, '難聽甲')")"
by 1 "SELECT send_report(id(71), 'member', $T, '$kid')" >/dev/null
is "reported: its id, and the name it had then" "$(N offline) $(N names)" "[\"$kid\"] [\"難聽甲\"]"
by 3 "SELECT rename_offline_member('$kid', '難聽乙')" >/dev/null
by 1 "SELECT send_report(id(74), 'member', $T, '$kid')" >/dev/null
by 3 "SELECT rename_offline_member('$kid', '難聽丙')" >/dev/null
is "merged into somebody who is not hidden" "$(merge "$kid" 5)" false
is "the entries have the id of the account now: that is in it, and the names it was reported and taken over with" "$(hid "$kid" '難聽甲') $(by 1 "SELECT jsonb_array_length(known_texts($T, '{}')->'offline')") $(by 1 "SELECT (known_texts($T, '{}')->'names') ?& ARRAY['難聽甲', '難聽乙', '難聽丙']") $(by 1 "SELECT my_hidden()->'members' ? id(5)::text")" "t 2 t f"
is "the others get none of it" "$(by 3 "SELECT known_texts($T, '{}') - 'titles'")" '{"names": [], "offline": []}'
by 1 "SELECT unbind_member($T, id(5))" >/dev/null
is "undone: the binding is gone, the name it had is still known" "$(hid "$kid" '難聽甲') $(N offline) $(by 1 "SELECT (known_texts($T, '{}')->'names') ? '難聽丙'")" "t [\"$kid\"] t"
sql -c "DELETE FROM report_snapshots"
is "what the reports quoted is deleted: the name in the report itself" "$(by 1 "SELECT (known_texts($T, '{}')->'names') ? '難聽甲'")" t
by 1 "SELECT remove_offline_member('$kid')" >/dev/null
is "removed: still hidden" "$(sql -c "SELECT count(*) FROM profiles WHERE id = '$kid'") $(N offline)" "0 [\"$kid\"]"
by 1 "SELECT show_member('$kid')" >/dev/null
is "no longer hidden" "$(N offline) $(N names)" "[] []"
new="$(by 3 "SELECT add_offline_member($T, '阿明')")"; by 3 "SELECT rename_offline_member('$new', '小明')" >/dev/null; merge "$new" 5 >/dev/null
block 1 5 72 >/dev/null
is "blocked: what they took over, also by the name from before that" "$(hid "$new" '阿明') $(N names)" 't ["小明"]'
by 1 "SELECT show_reported()" >/dev/null
is "blocked, and the report with it taken back: the same" "$(hid "$new" '阿明') $(N names)" 't ["小明"]'
unblock 1 5
by 1 "SELECT send_report(id(73), 'member', $T, id(5))" >/dev/null
is "only reported: the same" "$(hid "$new" '阿明') $(N names)" 't ["小明"]'
unblock 1 5

# ---------- two connections ----------
JOIN="SELECT join_trip(id(900)) = '$trip'"
out 3
# A block needs a member, and the one who joins is none yet: written as block_member does, past that check
RAW="SELECT 1 FROM profiles WHERE id = id(1) FOR NO KEY UPDATE; INSERT INTO member_blocks VALUES (id(1), id(3))"
{ printf 'BEGIN;\n%s;\nSELECT pg_sleep(1.5);\nCOMMIT;\n' "$RAW"; } | psql -Atq >/dev/null 2>&1 & p=$!; sleep 0.5
is "blocking first: joining waits for it and is refused" "$(by 3 "$JOIN"; wait $p) $(in_it 3)" "INVALID_TOKEN 0"
unblock 1 3
{ printf 'BEGIN;\nSELECT 1 FROM trips WHERE id = %s FOR UPDATE;\nSELECT pg_sleep(1.5);\nCOMMIT;\n' "$T"; } | psql -Atq >/dev/null 2>&1 & p=$!; sleep 0.3
by 3 "$JOIN" >"$OUT/join" & q=$!; sleep 0.3
sql -c "BEGIN; $RAW; COMMIT" >/dev/null; wait $p $q
is "blocked while joining waits for the ledger: refused" "$(cat "$OUT/join") $(in_it 3)" "INVALID_TOKEN 0"
unblock 1 3
{ as 3; printf 'BEGIN;\n%s;\nSELECT pg_sleep(1.5);\nCOMMIT;\n' "$JOIN"; } | psql -Atq >/dev/null 2>&1 & p=$!; sleep 0.5
is "joining first: blocking answers only when they are in" "$(sql -c "BEGIN; $RAW; COMMIT" >/dev/null; in_it 3)" 1
wait $p; unblock 1 3
by 1 "SELECT block_member(id(80), $T, id(3))->>'status'" >"$OUT/x" & p=$!; y="$(by 1 "SELECT block_member(id(81), $T, id(3))->>'status'")"; wait $p
is "blocked twice at once: once" "$( (cat "$OUT/x"; echo "$y") | grep -c already) $(sql -c "SELECT count(*) FROM member_blocks WHERE blocker_id = id(1) AND blocked_id = id(3)")" "$( [[ "$(cat "$OUT/x")$y" == alreadyalready ]] && echo 2 || echo 1) 1"

# ---------- accounts that go ----------
sql -c "UPDATE profiles SET deleted_at = now() WHERE id = id(3)"
is "the blocked one deletes the account: titles stay hidden" "$(sql -c "SELECT count(*) FROM member_blocks WHERE blocked_id = id(3)")" 1
sql -c "INSERT INTO member_blocks VALUES (id(1), id(4))"
is "still out" "$(by 4 "$JOIN")" INVALID_TOKEN
sql -c "UPDATE profiles SET deleted_at = now() WHERE id = id(1)"
is "the creator deletes the account: nobody stays out for good" "$(sql -c "SELECT count(*) FROM member_blocks WHERE blocker_id = id(1)") $(by 4 "$JOIN")" "0 t"
is "a deleted account blocks nobody" "$(block 1 2 90)" NOT_AUTHENTICATED

# ---------- rollback ----------
sql -1 -f "$DOWN" 2>/dev/null; schema >"$OUT/down"
is "rollback: everything is back" "$(diff <(sed 's/,$//' "$OUT/before") <(sed 's/,$//' "$OUT/down") | grep -c '^[<>]' || true)" 0
sql -1 -f "$DOWN" 2>/dev/null; sql -1 -f "$UP" 2>/dev/null
is "applied once more" "$(by 2 "SELECT my_hidden()->'blocked'")" "[]"
is "and no report from before hides anything" "$(sql -c "SELECT count(*) > 0, count(*) FILTER (WHERE hides) FROM reports")" "t|0"
[[ "${GO_ON:-}" == 1 ]] || echo "ALL PASS"
