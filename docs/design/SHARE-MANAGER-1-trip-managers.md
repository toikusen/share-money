# SHARE-MANAGER-1：帳本管理者

帳本建立者可以請已加入的成員幫忙管理臨時成員。相關：[SHARE-001](SHARE-001-offline-member.md)（綁定、合併、復原）、[SHARE-AVATAR-1](SHARE-AVATAR-1-member-photos.md)。

## 誰能做什麼

| 動作 | 建立者 | 管理者 | 一般成員 |
|---|---|---|---|
| 設定、取消管理者 | ✓ | | |
| 刪除帳本、編輯名稱／類型／日期 | ✓ | | |
| 合併臨時成員：預覽、合併、復原 | ✓ | ✓ | |
| 解除綁定 | ✓ | ✓（三種情況不行，見下） | |
| 專屬綁定連結、綁定清單 | ✓ | ✓ | |
| 臨時成員的照片 | ✓ | ✓ | |
| 新增、改名、刪除臨時成員（0027 起） | ✓ | ✓ | ✓ |
| 改或刪別人記的帳 | | | |

合併本身會改分攤，結果和建立者做的一模一樣。

- 能當管理者的人：這本帳的成員、有帳號、沒刪帳號、不是建立者。
- 解除「加入時接手」的綁定會把那個帳號移出帳本。以下情況管理者不能做，建立者不受限：
  - 對方也是管理者（`TARGET_IS_MANAGER`）：否則等於能撤掉別的管理者。
  - 對方還有待確認的還款（`TARGET_HAS_PENDING`）：解除會把它變成已確認，管理者可以藉此讓自己記的還款算數。
  - 建立者已刪帳號（`OWNER_GONE`）：對方記的帳會歸給沒有人能登入的帳號，再也不能改。這時沒有人能解除。
- 復原合併不會移出任何人，也不轉移帳，所以不受這三項限制。
- 管理者可以解除自己的綁定，也就是離開帳本，畫面回到帳本列表。之後要接回同一位，和其他被解除的人一樣需要專屬連結。
- 接受的風險：管理者可以自己新增臨時成員、記一筆還款給他，再合併到別人身上，那筆還款就算對方已確認。這和建立者做的結果相同，預覽會逐筆列出，活動紀錄看得到，也能復原。
- 建立者刪帳號後，管理者名單就固定了，只有維運腳本能再指定。
- 解除綁定時，那個帳號記的帳歸建立者，不歸按按鈕的管理者。活動紀錄寫實際操作的人。

## 資料

`trip_members.is_manager boolean NOT NULL DEFAULT false`。活動紀錄多兩種：`member.manager_added`、`member.manager_removed`。

- 身分跟著成員那一列：離開、被移除時整列刪除，身分同時消失；再加入是新的一列，預設不是管理者。
- 刪帳號時成員列會留著（帳目要繼續算），所以 `profiles.deleted_at` 一設定，觸發器就清掉這個人所有帳本的 `is_manager`。
- 身分不管怎麼結束，他發出還沒用的專屬連結都一起刪除（`trip_members` 的觸發器）。
- 直接改表格：`trip_members` 沒有 INSERT／UPDATE／DELETE 政策，登入者改不到任何一列。
- 這張表已經在即時更新清單裡，設定或取消後其他人的畫面會自己更新。

## 函式

- `can_manage_members(trip)`：唯一的判斷。呼叫者是成員、帳號沒刪、而且是建立者或管理者。查不到就是 false。只給其他函式用。
- `set_trip_manager(trip, user, boolean)`：只有建立者。先鎖帳本，再鎖對方的 profile，然後檢查。已經是要的狀態就不做事、不寫紀錄。
- 錯誤代碼沿用 `NOT_MEMBER`、`NOT_OWNER`、`TARGET_UNAVAILABLE`；新增上面三個。

### 用 `trips.created_by` 判斷的每個入口

| 入口 | |
|---|---|
| `check_member_merge`（預覽、合併共用） | 改 |
| `merge_offline_member` 的重送判斷 | 改 |
| `trip_member_bindings` | 改 |
| `unbind_member` 的權限 | 改 |
| `unbind_member` 的 `created_by = v_owner` | 不改：帳要歸建立者 |
| `create_member_claim` | 改 |
| `set_avatar`（臨時成員的照片） | 改 |
| `trips_delete` 政策、`deleteTripAction` | 不改：只有建立者能刪帳本 |
| `expenses_delete`、`update_expense_with_splits`、`delete_expense`、`approval` 相關 | 不改：看的是誰記的帳或誰收款，不是帳本建立者 |
| `claim_offline_member`、`join_trip_as` | 不改：看的是連結，不是身分 |
| `update_trip_info` | 不改：只有建立者 |
| `add`／`rename`／`remove_offline_member`、`update_trip_exchange_rate`、`update_trip_currency` | 不改：任何成員都能做 |

## 同時操作

合併、解除綁定、設定管理者都先鎖帳本（`FOR UPDATE`），鎖到之後才檢查身分。

- 取消管理者和他正在合併撞在一起：先鎖到的先做完。合併先，就完整合併；取消先，合併得到 `NOT_OWNER`，這次沒有動帳。合併成功但回應遺失、重送前又被取消的人也會得到 `NOT_OWNER`，畫面會重新整理成合併後的樣子。
- 兩個管理者同時合併同一位：同一份預覽，後到的得到 `already_done`；不同預覽，後到的得到 `MEMBER_UNAVAILABLE`。
- 解除綁定的三項檢查和解除在同一個交易，帳本已鎖住：新的還款和設定管理者都要等。建立者的 profile 也鎖住，等同時刪帳號的先結束或排在後面。
- 設定管理者時對方正在刪帳號：設定先，觸發器會再清掉；刪帳號先，得到 `TARGET_UNAVAILABLE`。

## 畫面

- 「＋ 成員」選單，有臨時成員時多一項「合併重複成員」。能合併的人：先選臨時成員，再接現有流程。不能的人：「請帳本建立者（名字）或管理者處理」。點臨時成員頭像的入口保留。
- 「＋ 成員」選單，建立者多一項「設定管理者」：列出可以當的人，各一個開關。
- `page.tsx` 分成 `isCreator`（刪帳本、編輯資訊、設定管理者）和 `canManage`（成員相關）。

## 上線與退回

1. 備份後跑 `0032`（`psql -v ON_ERROR_STOP=1 -1 -f supabase/migrations/0032_trip_managers.sql`，整份一個交易，失敗就什麼都沒改），再合併（合併會自動部署）。空檔裡舊網站照常：它不讀新欄位，建立者的權限不變。
2. 需要由維運直接指定管理者時，網站部署後用 `supabase/scripts/set_trip_manager.sql`（備份、試跑、退回、重跑不重複；要用 psql）。它不寫活動紀錄，因為不是帳本裡的人做的。
3. 退回：先 revert 網站，再跑 `supabase/rollback/0032_trip_managers.sql`。管理者名單和設定管理者的活動紀錄會不見（檔頭有先匯出的指令）。新網站遇到沒有這個欄位的資料庫時當作沒有管理者，不會壞。
