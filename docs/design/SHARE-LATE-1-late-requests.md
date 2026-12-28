# SHARE-LATE-1：較晚到的舊請求不蓋掉新的結果

## 現況（已讀程式確認）

- `change_expense`（0034）只看建立者，不看內容從哪一版改起：誰最後到就是誰。
- `reject_expense` 的條件是「還不是拒絕」，所以會把已確認的改成拒絕。反方向 `approve_expense` 遇到已拒絕會丟 `EXPENSE_REJECTED`，不會改。
- `confirm_settlement` 對已被刪除的還款回 NULL，網站當成功（假的成功）。
- `create_trip` 每呼叫一次就多一本。
- 刪除費用同一類：先按刪除逾時、改好存起來，晚到的刪除會把新內容刪掉。

## 怎麼判斷新舊

- `expenses.version`（整數，預設 1）由觸發器加一，不靠任何時鐘：任何人用任何函式更新費用列都會加，包含內容沒變的儲存、合併成員、復原，還有舊網站用的函式。只動分攤的更新和刪除（合併）也加，但只限 `kind = 'expense'`，所以確認或拒絕還款不會多動費用列。
- 頁面送出**打開表單時**的版本，不是送出當下頁面上的版本（即時更新會換掉頁面資料，表單裡還是舊內容）。編輯表單開著時用打開那一刻的那一筆，費用被別處刪掉也不會讓表單和輸入消失。
- 版本相同才寫。判斷和寫入在同一個交易，先鎖帳本（FOR UPDATE，0029 的順序）再鎖費用列。

## 怎麼認得是自己

- 每一份送出的內容有一個送出編號；原樣重送用同一個，改過內容換新的，並附上這張表單先前送過的編號 `p_earlier`。
- 寫成功時把編號、內容摘要、寫完的版本記在 `write_requests`（0033 的表，加一欄 `expense_version`）。
- 同編號、同內容、費用仍是那個版本 → `already_done`，算成功，不再寫、不通知。
- 目前版本就是自己 `p_earlier` 其中一次寫出來的 → 可以寫（自己的後一次蓋自己的前一次）。
- 其他一律 `conflict`，不寫，附上目前的內容和版本。

## 函式（0035，都是新名字；既有的只改 `reject_expense`）

| 函式 | 結果 |
|---|---|
| `save_expense(p_request_id, p_version, p_earlier, …)` | `saved`（附 0034 的 actor/before/after）、`already_done`、`conflict`（附 current、version）、`gone` |
| `drop_expense(p_expense_id, p_version)` | `deleted`（附 before）、`gone`、`conflict` |
| `answer_settlement(p_expense_id, p_accept)` | `{status: approved / rejected / gone, changed}`，只有待確認的才會被改；確認時附 0034 的 record、ledger |
| `create_trip_once(p_request_id, …)` | `{status: created / already_done / changed / gone, trip_id}` |

- `reject_expense`：已確認的丟 `SETTLEMENT_CONFIRMED`，不改。上線當下舊網站送出的拒絕也擋得住。
- `create_trip_once` 的編號放新表 `trip_requests(user_id, request_id, digest, trip_id)`，`trip_id` **不設外鍵**：帳本刪掉後晚到的請求不會再建一本。同編號用 advisory lock 排隊。真的要兩本同名的：兩次填寫、兩個編號。
- 缺編號、缺版本、缺 accept 都丟錯，不寫。

## 畫面

- 編輯被擋：表單和輸入留著，說「這筆費用剛剛被改過（也可能是你先前送出的那次），現在是「X」NT$Y。你這次填的還沒有存：要改用你填的，請再按一次「儲存變更」；要留著現在的，請按「取消」。」再按就用剛才看到的那一版當起點，之間又被改就再擋一次。背景清單同時更新。
- 編輯時已刪除：說已經被刪除、沒有存；表單留著。
- 刪除被擋：說剛剛被改過、沒有刪除，畫面更新成新內容後可以再按。
- 確認／拒絕碰到已處理的：說目前真正的狀態，清單更新；待確認清單變空時訊息仍在。
- 建立帳本：重送回到同一本。改過內容才重送而前一次已建立：說改的沒有存，按鈕打開那一本。

## 失敗路徑

| 情況 | 結果 |
|---|---|
| 編輯 X 逾時、改成 Y 存好，X 才到 | X 的版本不是目前的，也不是它的前一次 → 擋 |
| X 先到（回覆遺失），再存 Y | Y 帶著 X 的編號 → 寫入 Y |
| X 逾時、改回原樣存好，X 才到 | 內容沒變的儲存版本也加一 → 擋 |
| X 已存、原樣重送 | `already_done` |
| X 已存、又被別的裝置改成 Z、原樣重送 X | 擋，顯示 Z（真的被改過） |
| 兩台裝置同時改 | 排隊，後到的擋 |
| 刪除後編輯才到 | `gone`，不寫，不會加回來 |
| 合併成員後，合併前的編輯才到 | 版本變了 → 擋 |
| 部分成功 | 同一個交易，錯就全部退回，編號也沒記 |
| 上線時還開著的舊頁（沒有版本、沒有編號） | 不寫，說「網站剛剛更新，這次沒有存，請重新整理」 |
| 遷移已上、網站還是舊的 | 舊函式照常（仍是最後到的贏），版本照樣加 |
| 網站已上、遷移未上 | 頁面沒有版本或找不到函式 → 不寫，顯示錯誤。所以遷移先上 |

## 退回

網站先退，再 `supabase/rollback/0035`：刪四個新函式、`reject_expense` 回到 0029 的內容。
**保留** `expenses.version`、觸發器、`write_requests.expense_version`、`trip_requests`：舊網站不受影響，而且再上線時版本不會倒回去、舊編號仍然有效。
