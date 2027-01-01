#!/usr/bin/env bash
# SHARE-IOS-3C: refused words, reports, removing content and suspending; also with two
# connections, who may call what, the rollback and applying it again.
# Run through run_local.sh:  supabase/tests/run_local.sh user_content
# GO_ON=1 also runs the checks after a failed one. before_0039 = every migration up to 0038. Never points at a remote database.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
UP="$ROOT/supabase/migrations/0039_user_content.sql"
DOWN="$ROOT/supabase/rollback/0039_user_content.sql"
S="$ROOT/supabase/scripts"
export PGDATABASE=before_0039
OUT="$(mktemp -d "${TMPDIR:-/tmp}/sm-content.XXXXXX")"; trap 'rm -rf "$OUT"' EXIT

sql() { psql -Atq -v ON_ERROR_STOP=1 "$@"; }
is() { if [[ "$2" == "$3" ]]; then echo "ok    $1"; else echo "FAIL  $1: got [$2], want [$3]"; [[ "${GO_ON:-}" == 1 ]] || exit 1; fi; }
schema() { pg_dump --schema-only --no-comments | grep -vE '^(--|\\(un)?restrict|$)'; }
# by <n> <sql>: as that person, over the API's role; the first line of the answer, or the error
by() { printf "SET ROLE authenticated;\nSELECT set_config('request.jwt.claims', json_build_object('sub', id(%s))::text, false) \\\\g /dev/null\n%s;\n" "$1" "$2" | psql -Atq -v VERBOSITY=default 2>&1 | sed -E 's/^(psql:[^ ]* )?ERROR:  //' | head -1; }
field() { printf "SET ROLE authenticated;\nSELECT set_config('request.jwt.claims', json_build_object('sub', id(%s))::text, false) \\\\g /dev/null\n%s;\n" "$1" "$2" | psql -Atq 2>&1 | grep -oE 'TEXT_REFUSED:[a-z]+' || echo saved; }
join() { sql -c "INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES (id($1), 'u$1@example.com', jsonb_build_object('name', $2))"; }
name() { sql -c "SELECT display_name FROM profiles WHERE id = id($1)"; }
T="(SELECT id FROM trips WHERE invite_token = id(900))"
ex() { echo "(SELECT id FROM expenses WHERE title = '$1' AND trip_id = $T LIMIT 1)"; }
spend() { by "$1" "SELECT create_expense_with_splits($T, '$2', $3, 'TWD', id($1), now(), (SELECT jsonb_agg(jsonb_build_object('user_id', u, 'amount', $3 / 2)) FROM unnest(ARRAY[id(1), id(2)]) u), $4) IS NOT NULL"; }
edit() { echo "SELECT update_expense_with_splits(e.id, $2, $3, 'TWD', e.paid_by, e.paid_at, (SELECT jsonb_agg(jsonb_build_object('user_id', s.user_id, 'amount', $3 / 2)) FROM expense_splits s WHERE s.expense_id = e.id), $4) FROM expenses e WHERE e.id = $1"; }
money() { sql -c "SELECT md5(string_agg(concat_ws('|', e.id, e.amount, e.currency, e.paid_by, e.created_by, e.paid_at, (SELECT string_agg(concat_ws(':', s.user_id, s.amount, s.approval_status), ',' ORDER BY s.user_id) FROM expense_splits s WHERE s.expense_id = e.id)), ';' ORDER BY e.id)) FROM expenses e WHERE e.trip_id = $T"; }
# everywhere that a text could still be
left() { sql -c "SELECT (SELECT count(*) FROM expenses WHERE title LIKE '%$1%' OR note LIKE '%$1%') || ' ' || (SELECT count(*) FROM activity_logs WHERE details::text LIKE '%$1%') || ' ' || (SELECT count(*) FROM member_merge_rows WHERE before::text LIKE '%$1%' OR after::text LIKE '%$1%') || ' ' || (SELECT count(*) FROM member_bindings WHERE offline_name LIKE '%$1%') || ' ' || (SELECT count(*) FROM profiles WHERE display_name LIKE '%$1%')"; }
remove() { psql -Atq 2>&1 -v kind="$1" -v id="$2" ${3:+-v mode=$3} -f "$S/remove_content.sql"; }
suspend() { psql -Atq 2>&1 -v id="$(sql -c "SELECT id($1)")" ${2:+-v mode=$2} -f "$S/suspend_account.sql"; }

sql -c "CREATE FUNCTION id(n int) RETURNS uuid LANGUAGE sql AS \$\$ SELECT (lpad(n::text, 4, '0') || '0000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid \$\$; GRANT EXECUTE ON FUNCTION id(int) TO public"
for n in 1 2 3; do join $n "'人$n'"; done
by 1 "SELECT create_trip('花蓮', NULL, NULL, NULL, NULL, 'travel')" >/dev/null
sql -c "UPDATE trips SET invite_token = id(900)"
[[ "$(sql -c "SELECT count(*) FROM trips WHERE invite_token = id(900)")" == 1 ]] || { echo "FAIL  there is no ledger to test with"; exit 1; }
by 2 "SELECT join_trip(id(900))" >/dev/null
# From before the filter: an offline member, an expense and a name that would be refused now
by 1 "SELECT add_offline_member($T, '王八蛋')" >/dev/null
spend 2 'fuck' 100 "'他媽的'" >/dev/null
sql -c "UPDATE profiles SET display_name = '賤人二號' WHERE id = id(2)"
schema >"$OUT/before"; sql -1 -f "$UP"; schema >"$OUT/up"
sql -c "DELETE FROM blocked_words WHERE word = '仆街'"
sql -1 -f "$UP" 2>/dev/null; schema >"$OUT/up1"
is "applied twice, and a deleted word stays deleted" "$(cmp "$OUT/up" "$OUT/up1" && echo same) $(sql -c "SELECT count(*) FROM blocked_words WHERE word = '仆街'")" "same 0"

# ---------- the words ----------
fine() { sql -v t="$1" <<<"SELECT coalesce(string_agg(x, ' | '), 'none') FROM unnest(string_to_array(:'t', '|')) x WHERE is_objectionable(x);"; }
missed() { sql -v t="$1" <<<"SELECT coalesce(string_agg(x, ' | '), 'none') FROM unnest(string_to_array(:'t', '|')) x WHERE NOT is_objectionable(x);"; }
is "ordinary names and shops: Chinese" "$(fine '幹部聚餐|幹細胞|能幹的小明|操場|體操課|手機掰掰|炸雞八塊|手機八折|靠北邊的房間|靠腰枕|第三小組|去死海玩|滾蛋糕捲|混蛋液|心智障礙協會|電腦殘值|支援交通費|預約炮台導覽|路口交通錐|進口交貨|男性交友|獨自慰勞|林陰道|叫做愛心便當|藝妓女孩咖啡|一支那種筆|賤兮兮|黑鬼油|饼干|王八德|媽的生日|尼瑪|陳幹|7-11 全家|草泥馬牧場門票|草泥马|烤雞掰開分|豆干你娘買的|去你媽的生日會|熱死全家買冰|陰莖檢查掛號費')" none
is "ordinary names and shops: English, others" "$(fine 'Scunthorpe|Dick Van Dyke|Hitchcock|Cockburn|Somporn|Porntip|Kike|Fuk Lee|Phuc|Dikshit|Shitara|Pussycat Cafe|Shiitake|Bich Ngoc|Assam tea|Essex|Matsushita|Nguyễn Văn Phúc|José|Müller|O’Brien|パチンコ|佐藤しほ|山田 まんたろう|しんじゅく|김민수|Иван')" none
is "ordinary, mixed" "$(fine '小明 & Dick 的晚餐|幹部 BBQ|すき家 x 全家|王 Hitchcock|7/11 操場|星巴克Starbucks|ラーメン二郎 第三小組|Ｆａｍｉｌｙ Ｍａｒｔ')" none
is "refused" "$(missed 'fuck|FUCK|Ｆｕｃｋ|吃fuck|fuck吃|what the fuck!|fu​ck|fuck1|f­uck|你這王八蛋|幹|幹！| 幹 |幹你娘啦|機掰|雞掰！|去你媽的|死全家|傻逼|おまんこ|死ね')" none
is "empty, nothing" "$(sql -c "SELECT is_objectionable(''), is_objectionable(NULL)")" "f|f"

# ---------- every way in ----------
SP="jsonb_build_array(jsonb_build_object('user_id', id(1), 'amount', 10))"
is "an expense: title, note" "$(field 1 "SELECT create_expense_with_splits($T, 'fuck', 10, 'TWD', id(1), now(), $SP, NULL)") $(field 1 "SELECT create_expense_once(id(50), $T, '晚餐', 10, 'TWD', id(1), now(), $SP, '幹你娘')")" "TEXT_REFUSED:title TEXT_REFUSED:note"
is "a ledger: new, renamed" "$(field 1 "SELECT create_trip('幹你娘', NULL, NULL, NULL, NULL, 'travel')") $(field 1 "SELECT save_trip_info(id(51), (SELECT setting_versions FROM trips WHERE id = $T), '{}', $T, '{\"name\": \"fuck\"}')")" "TEXT_REFUSED:ledger TEXT_REFUSED:ledger"
is "a name: my own, straight to the table, an offline member's" "$(field 1 "SELECT save_profile_name(id(52), (SELECT setting_versions FROM profiles WHERE id = id(1)), '{}', id(1), '婊子')") $(field 1 "UPDATE profiles SET display_name = '婊子' WHERE id = id(1)") $(field 1 "SELECT add_offline_member($T, '婊子')")" "TEXT_REFUSED:name TEXT_REFUSED:name TEXT_REFUSED:name"
is "the message is for people" "$(by 1 "SELECT add_offline_member($T, '婊子')")" "名稱裡有不適合的文字，這次沒有存。請換個寫法。"
is "nothing was written" "$(sql -c "SELECT count(*) FROM expenses"; sql -c "SELECT count(*) FROM write_requests")" $'1\n0'
# A sign-up that is refused has no name below
join 20 "'幹你娘'" || true; join 21 "'fuck'" || true; join 22 "'小美'"; sql -c "INSERT INTO auth.users (id, email) VALUES (id(23), 'u23@example.com')"
is "signing up works all the same" "$(name 20) $(name 21) $(name 22) $(name 23)" "新成員 0020 新成員 0021 小美 新成員 0023"
sql -c "ALTER FUNCTION is_objectionable(text) RENAME TO away"; join 24 "'小華'"; sql -c "ALTER FUNCTION away(text) RENAME TO is_objectionable"
is "also when the check is broken" "$(name 24)" "新成員 0024"

# ---------- what was there before ----------
OLD="(SELECT id FROM expenses WHERE created_by = id(2) AND trip_id = $T ORDER BY created_at LIMIT 1)"
is "old title and note: amount, note and title can be changed" "$(field 2 "$(edit "$OLD" "'fuck'" 200 "'他媽的'")") $(field 2 "$(edit "$OLD" "'fuck'" 200 "'好吃'")") $(field 2 "$(edit "$OLD" "'fuck'" 200 "'fuck'")")" "saved saved TEXT_REFUSED:note"
is "an old name: other things of the profile" "$(field 2 "UPDATE profiles SET avatar_url = NULL WHERE id = id(2)") $(field 2 "UPDATE profiles SET display_name = display_name WHERE id = id(2)")" "saved saved"
MOM="(SELECT id FROM profiles WHERE offline_trip_id = $T LIMIT 1)"
mom="$(sql -c "SELECT $MOM")"
by 1 "SELECT create_expense_with_splits($T, '王八蛋的車', 90, 'TWD', '$mom', now(), jsonb_build_array(jsonb_build_object('user_id', '$mom', 'amount', 45), jsonb_build_object('user_id', id(2), 'amount', 45)), NULL)" >/dev/null
is "a title with it in the middle" "$(sql -c "SELECT count(*) FROM expenses WHERE title = '王八蛋的車'")" 0
sql -c "ALTER TABLE expenses DISABLE TRIGGER expenses_refuse_title"
by 1 "SELECT create_expense_with_splits($T, '王八蛋', 90, 'TWD', '$mom', now(), jsonb_build_array(jsonb_build_object('user_id', '$mom', 'amount', 45), jsonb_build_object('user_id', id(2), 'amount', 45)), NULL)" >/dev/null
sql -c "ALTER TABLE expenses ENABLE TRIGGER expenses_refuse_title"
merge() { by 1 "WITH p AS (SELECT preview_member_merge($T, '$mom', id(2), NULL) AS p), c AS (SELECT (SELECT coalesce(jsonb_object_agg(k, 'add'), '{}') FROM jsonb_object_keys(p->'choices') k) AS c FROM p) SELECT merge_offline_member($T, '$mom', id(2), preview_member_merge($T, '$mom', id(2), c)->>'version', c) ->> 'already_done' FROM c"; }
undo() { by 1 "SELECT unbind_member($T, id(2)) ->> 'restored'"; }
before="$(money)"
is "old name: merging and undoing" "$(merge) $(undo) $([[ "$(money)" == "$before" ]] && echo same) $(sql -c "SELECT display_name FROM profiles WHERE id = '$mom'")" "false 1 same 王八蛋"
is "old name: taken over, and released" "$(token="$(by 1 "SELECT create_member_claim('$mom')")"; by 3 "SELECT count(*) FROM claim_offline_member('$token')") $(by 1 "SELECT unbind_member($T, id(3)) ->> 'merged'")" "1 false"

# ---------- reports ----------
rep() { by "$1" "SELECT send_report(id($2), '$3', $T, $4) ->> 'status'"; }
count() { sql -c "SELECT (SELECT count(*) FROM reports) || ' ' || (SELECT count(*) FROM report_snapshots)"; }
is "sent, sent again, pressed again" "$(rep 1 60 expense "$OLD") $(rep 1 60 expense "$OLD") $(rep 1 61 expense "$OLD") $(count)" "received already already 1 1"
by 2 "$(edit "$OLD" "'晚餐'" 200 "'好吃'")" >/dev/null
is "changed since: one more, the first stays" "$(rep 1 62 expense "$OLD") $(count) $(sql -c "SELECT string_agg(content->>'title', ' ' ORDER BY id) FROM report_snapshots")" "updated 1 2 fuck 晚餐"
is "no amount in it" "$(sql -c "SELECT count(*) FROM report_snapshots WHERE content::text LIKE '%200%' OR content ? 'amount'")" 0
is "the other kinds" "$(rep 1 63 member "id(2)") $(rep 2 64 trip "$T") $(rep 1 65 activity "(SELECT id FROM activity_logs WHERE action = 'expense.updated' LIMIT 1)")" "received received received"
is "nobody reports their own: ledger, self, expense, entry" "$(rep 1 71 trip "$T") $(rep 1 72 member "id(1)") $(rep 2 73 expense "$OLD") $(rep 2 74 activity "(SELECT id FROM activity_logs WHERE action = 'expense.updated' LIMIT 1)")" "OWN_CONTENT OWN_CONTENT OWN_CONTENT OWN_CONTENT"
is "told once an hour for each person, the reports are kept" "$(sql -c "SELECT string_agg(n::text, ' ' ORDER BY r) FROM (SELECT reporter_id r, count(told_at) n FROM reports GROUP BY 1) x")" "1 1"
sql -c "UPDATE reports SET told_at = told_at - interval '61 minutes'"; by 2 "$(edit "$OLD" "'晚餐'" 200 "'還是好吃'")" >/dev/null
is "after that hour once more" "$(by 1 "SELECT send_report(id(75), 'expense', $T, $OLD) ->> 'tell'") $(by 1 "SELECT send_report(id(75), 'expense', $T, $OLD) ->> 'tell'")" "true false"
is "not a member, not of this ledger, nothing, no kind" "$(rep 22 66 expense "$OLD") $(rep 1 67 member "id(22)") $(rep 1 68 expense "id(99)") $(rep 1 69 bank "id(1)")" "NOT_MEMBER TARGET_UNAVAILABLE TARGET_UNAVAILABLE TARGET_UNAVAILABLE"
is "nobody else reads them" "$(by 1 "SELECT count(*) FROM reports") $(by 2 "SELECT reports_waiting()") $(psql -Atq 2>&1 -c "SET ROLE anon" -c "SELECT send_report(id(1), 'trip', id(1), id(1))" | sed 's/^ERROR:  //' | head -1)" "permission denied for table reports permission denied for function reports_waiting permission denied for function send_report"
is "the handler's number" "$(psql -Atq -c "SET ROLE service_role" -c "SELECT reports_waiting()->>'waiting', reports_waiting()->>'oldest' IS NOT NULL")" "4|t"
req="SELECT send_report(id(70), 'member', $T, id(1)) ->> 'status'"
( printf "SET ROLE authenticated;\nSELECT set_config('request.jwt.claims', json_build_object('sub', id(2))::text, false) \\\\g /dev/null\nBEGIN;\n$req;\nSELECT pg_sleep(1);\nCOMMIT;\n" | psql -Atq >"$OUT/r1" ) & sleep 0.3
is "the same one twice at once" "$(by 2 "$req") $(wait; head -1 "$OUT/r1")" "already received"

# ---------- removing ----------
spend 2 '300' 300 "'王八備註'" >/dev/null; e="$(sql -c "SELECT $(ex 300)")"
by 2 "$(edit "'$e'" "'改過一次'" 300 "'王八備註'")" >/dev/null; by 2 "$(edit "'$e'" "'改過兩次'" 400 "'王八備註二'")" >/dev/null
merge >/dev/null; before="$(money)"; all="$(sql -c "SELECT md5(string_agg(details::text, '' ORDER BY id)) FROM activity_logs")"
out="$(remove expense "$e")"
is "without a mode: listed, and nothing changed" "$(grep -c '內容已移除' <<<"$out" | awk '{print ($1 > 3)}') $(tail -1 <<<"$out" | cut -c1-10) $(sql -c "SELECT title FROM expenses WHERE id = '$e'") $([[ "$all" == "$(sql -c "SELECT md5(string_agg(details::text, '' ORDER BY id)) FROM activity_logs")" ]] && echo same)" "1 check only 改過兩次 same"
remove expense "$e" apply >/dev/null
is "gone everywhere, also what it was called before" "$(left 改過) / $(left 王八備註)" "0 0 0 0 0 / 0 0 0 0 0"
is "the title 300 did not take amounts along" "$([[ "$(money)" == "$before" ]] && echo same) $(sql -c "SELECT count(*) FROM activity_logs WHERE details->>'amount' = '300' AND details->>'title' = '（內容已移除）'")" "same 1"
is "again: nothing left to do" "$(remove expense "$e" | grep -c '內容已移除' || true)" 0
remove member "$mom" apply >/dev/null; remove activity "$(sql -c "SELECT id FROM activity_logs WHERE details->>'title' = '王八蛋' LIMIT 1")" apply >/dev/null
is "an offline member somebody took over: binding, entries and snapshots" "$(left 王八蛋 | cut -d' ' -f2-)" "0 0 0 0"
is "undoing the merge still works, with the new name" "$([[ "$(money)" == "$before" ]] && echo same) $(undo) $(sql -c "SELECT display_name = new_member_name(id) FROM profiles WHERE id = '$mom'") $(left 王八蛋 | cut -d' ' -f2-)" "same 1 t 0 0 0 0"
is "its entries were put back, not skipped" "$(sql -c "SELECT count(*) FROM member_merge_rows r JOIN activity_logs a ON a.id = r.row_id JOIN member_merges m ON m.id = r.merge_id WHERE r.kind = 'log' AND m.id = (SELECT max(id) FROM member_merges) AND a.details IS DISTINCT FROM r.before")" 0
remove trip "$(sql -c "SELECT $T")" apply >/dev/null; is "a ledger" "$(sql -c "SELECT name FROM trips WHERE id = $T")" "（內容已移除）"
is "no such thing, no such kind" "$(remove expense "$(sql -c "SELECT id(99)")" | grep -c ERROR) $(remove nonsense "$e" apply | grep -c ERROR)" "1 1"

# From the first entry of a deleted expense, which was renamed twice; another one that got the same last title keeps what it was called before
spend 2 '初版甲' 50 NULL >/dev/null; d="$(sql -c "SELECT $(ex 初版甲)")"
by 2 "$(edit "'$d'" "'二版乙'" 50 NULL)" >/dev/null; by 2 "$(edit "'$d'" "'三版丙'" 50 NULL)" >/dev/null
spend 2 '無關丁' 60 NULL >/dev/null; o="$(sql -c "SELECT $(ex 無關丁)")"; by 2 "$(edit "'$o'" "'三版丙'" 60 NULL)" >/dev/null
sql -c "DELETE FROM expenses WHERE id = '$d'"; before="$(money)"
remove activity "$(sql -c "SELECT id FROM activity_logs WHERE action = 'expense.created' AND details->>'title' = '初版甲'")" apply >/dev/null
is "an entry: also what it was called later" "$(left 初版甲) / $(left 二版乙) / $(left 三版丙) / $(left 無關丁 | cut -d' ' -f2)" "0 0 0 0 0 / 0 0 0 0 0 / 1 0 0 0 0 / 2"
is "its amounts stay" "$([[ "$(money)" == "$before" ]] && echo same)" same

# Removed, and then its author wrote a new note, title untouched: removed again, by the expense and by the entry
spend 2 '戊標題' 70 "'戊備註'" >/dev/null; n="$(sql -c "SELECT $(ex 戊標題)")"; remove expense "$n" apply >/dev/null
by 2 "$(edit "'$n'" "'（內容已移除）'" 70 "'壞字己'")" >/dev/null
remove expense "$n" apply >/dev/null
is "a note written after removing goes as well" "$(left 壞字己) / $(left 無關丁 | cut -d' ' -f2)" "0 0 0 0 0 / 2"
by 2 "$(edit "'$n'" "'（內容已移除）'" 70 "'壞字庚'")" >/dev/null; by 2 "$(edit "'$n'" "'新標題辛'" 70 "'壞字庚'")" >/dev/null
remove note "$n" apply >/dev/null
is "also when the title was changed after it, and only the note" "$(left 壞字庚) / $(left 新標題辛)" "0 0 0 0 0 / 1 1 0 0 0"
by 2 "$(edit "'$n'" "'（內容已移除）'" 70 "'壞字壬'")" >/dev/null; sql -c "DELETE FROM expenses WHERE id = '$n'"
remove activity "$(sql -c "SELECT id FROM activity_logs WHERE details#>>'{new,note}' = '壞字壬'")" apply >/dev/null
is "by the entry, when the expense is deleted" "$(left 壞字壬)" "0 0 0 0 0"

# Another one got the same title before this one was made: what it was called stays
spend 2 '計程車癸' 80 NULL >/dev/null; c="$(sql -c "SELECT $(ex 計程車癸)")"; by 2 "$(edit "'$c'" "'同名子'" 80 NULL)" >/dev/null
spend 2 '同名子' 90 NULL >/dev/null; s="$(sql -c "SELECT id FROM expenses WHERE title = '同名子' AND amount = 90")"; remove expense "$s" apply >/dev/null
is "changes from before it was made are not followed" "$(left 計程車癸 | cut -d' ' -f2)" 2

# Two offline members of the same name, the first is gone
twin() { by 1 "SELECT add_offline_member($T, '雙胞丑')"; }
t1="$(twin)"; by 1 "SELECT remove_offline_member('$t1')" >/dev/null; t2="$(twin)"; remove member "$t2" apply >/dev/null
is "the entries of another one with the same name stay" "$(sql -c "SELECT count(*) FILTER (WHERE details->>'offline_id' = '$t1'), count(*) FILTER (WHERE details->>'offline_id' = '$t2') FROM activity_logs WHERE details->>'name' = '雙胞丑'")" "2|0"

# The titles that undoing a merge lists
u="$(sql -c "INSERT INTO activity_logs (trip_id, actor_id, action, details) VALUES ($T, id(1), 'member.unbound', '{\"merged\": true, \"changed\": [{\"title\": \"改過寅\"}]}') RETURNING id")"
remove activity "$u" apply >/dev/null
is "by the entry: a title that undoing a merge lists" "$(left 改過寅)" "0 0 0 0 0"

# ---------- suspending ----------
state() { sql -c "SELECT display_name || ' ' || (deleted_at IS NOT NULL) FROM profiles WHERE id = id($1)"; }
sql -c "INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (id(2), 'https://push.example/2', 'x', 'y')"; before="$(money)"; was="$(state 2)"
is "the login cannot be switched off: nothing at all" "$(suspend 2 apply | grep -c 'ERROR.*banned_until') $([[ "$(state 2)" == "$was" ]] && echo same)" "1 same"
sql -c "ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS banned_until timestamptz"
sql -c "CREATE FUNCTION ignore_ban() RETURNS trigger LANGUAGE plpgsql AS \$\$ BEGIN NEW.banned_until := NULL; RETURN NEW; END \$\$; CREATE TRIGGER ignore_ban BEFORE UPDATE ON auth.users FOR EACH ROW EXECUTE FUNCTION ignore_ban()"
is "it says yes and does not do it: nothing at all" "$(suspend 2 apply | grep -c 'the login is not off') $([[ "$(state 2)" == "$was" ]] && echo same)" "1 same"
sql -c "DROP TRIGGER ignore_ban ON auth.users"
is "without a mode: nothing changed" "$(suspend 2 | tail -1 | cut -c1-10) $([[ "$(state 2)" == "$was" ]] && echo same) $(sql -c "SELECT count(*) FROM auth.users WHERE banned_until IS NOT NULL")" "check only same 0"
sql -c "INSERT INTO auth.sessions (id, user_id, created_at) VALUES (id(2), id(2), now())"; suspend 2 apply >/dev/null
is "suspended: login off, looks deleted, nothing left to send to" "$(state 2) $(sql -c "SELECT (SELECT banned_until > now() FROM auth.users WHERE id = id(2)), (SELECT count(*) FROM auth.sessions WHERE user_id = id(2)), (SELECT count(*) FROM push_subscriptions)")" "已刪除使用者 true t|0|0"
is "the ledger adds up as before" "$([[ "$(money)" == "$before" ]] && echo same)" same
is "verify: nothing since" "$(suspend 2 verify | tail -1)" "left over: 0 written since, 0 browsers, login off"
by 2 "$(edit "'$e'" "'又寫回來'" 400 NULL)" >/dev/null
is "verify: the old token wrote it again" "$(suspend 2 verify | grep -c '又寫回來') $(suspend 2 verify | tail -1)" "1 left over: 1 written since, 0 browsers, login off"
by 1 "SELECT set_trip_manager($T, id(3), true)" >/dev/null; by 3 "SELECT join_trip(id(900))" >/dev/null; by 1 "SELECT set_trip_manager($T, id(3), true)" >/dev/null
token="$(by 1 "SELECT create_member_claim('$mom')")"; by 22 "SELECT count(*) FROM claim_offline_member('$token')" >/dev/null; suspend 1 apply >/dev/null
is "the creator is suspended: a manager cannot release anybody" "$(by 3 "SELECT unbind_member($T, id(22))")" OWNER_GONE

# ---------- rollback ----------
sql -1 -f "$DOWN" 2>/dev/null
sql -c "DROP FUNCTION ignore_ban()"; schema >"$OUT/down"
is "rollback: everything is back" "$(diff <(sed 's/,$//' "$OUT/before") <(sed 's/,$//' "$OUT/down") | grep -c '^<' || true)" 0
join 30 "'幹你娘'"; is "nothing is refused, the reports stay" "$(name 30) $(sql -c "SELECT count(*) > 0 FROM reports")" "幹你娘 t"
sql -1 -f "$DOWN" 2>/dev/null; sql -1 -f "$UP" 2>/dev/null
is "applied once more" "$(field 3 "UPDATE profiles SET display_name = 'fuck' WHERE id = id(3)")" TEXT_REFUSED:name
[[ "${GO_ON:-}" == 1 ]] || echo "ALL PASS"
