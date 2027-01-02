# SHARE-001：手動新增成員（未綁定成員）＋之後用連結綁定

- 狀態：設計草案，待 owner 決定第 8 節的事項
- 範圍：只有設計；沒有改任何產品程式
- 名詞：
  - **未綁定成員**（offline member）：只有名字、沒有帳號的成員，例如「媽媽」。
  - **綁定**（bind）：某個帳號接手一個未綁定成員，沿用他的所有帳目。
  - **建立者**：`trips.created_by`。

---

## 1. 現況（證據）

### 1.1 技術棧
- Next.js 16.2.9＋React 19.2.4，部署到 Cloudflare（opennextjs）：`package.json:18-21,26`、`wrangler.toml`。
- 後端用 Supabase（Postgres＋RLS＋SECURITY DEFINER RPC），所有寫入都走 RPC：`src/lib/actions/*.ts`。
- 測試：vitest，只測純 TS 函式（`tests/utils/*.test.ts`、`vitest.config.ts`）；SQL 有手動跑的 smoke test（`supabase/tests/*_smoke.sql`，用 `BEGIN … ROLLBACK` 包起來，例如 `supabase/tests/ledger_types_smoke.sql:1-9`）。
- `supabase/functions/expense_helpers.sql` 是「最新版 RPC」的鏡像檔，要跟 migration 一起更新（`supabase/migrations/0018_lock_confirmed_settlements.sql:10`）。

### 1.2 資料模型
| 表 | 重點 | 證據 |
|---|---|---|
| `profiles` | `id` 原本 FK 到 `auth.users`；**0011 已經拿掉 FK**，讓 profile 可以在沒有 auth user 的情況下存在（刪帳號時留下的墓碑資料） | `0001_init.sql:8-13`、`0011_account_deletion.sql:6-9` |
| `trips` | `invite_token uuid UNIQUE`，整個帳本共用一個 | `0001_init.sql:16-23` |
| `trip_members` | PK `(trip_id, user_id)`，`user_id → profiles(id)`；沒有 member id、也沒有暱稱 | `0001_init.sql:26-31` |
| `expenses` | `paid_by`、`created_by` 都指向 `profiles(id)`；`kind` 區分一般費用和還款（`'expense' \| 'settlement'`） | `0001_init.sql:34-44`、`0015_settlements.sql:12` |
| `expense_splits` | PK `(expense_id, user_id)`，`user_id → profiles(id)`，`approval_status` | `0001_init.sql:47-52`、`0009_expense_approval.sql:12` |
| `activity_logs` | `actor_id → profiles(id)`；`details` jsonb 裡有 user id（`to_user`、`from_user`、`paid_by`、`splits[].user_id`） | `0005_activity_logs.sql:9-19`、`src/types/database.ts:89-99` |
| `payment_accounts`、`push_subscriptions` | 以 `user_id → profiles(id)` 為鍵 | `0016_payment_accounts.sql:15-16`、`0010_push_notifications.sql:8-10` |

**結論：帳目用 profile id（＝auth user id）參照成員，沒有獨立的 member id。** 前端也是這樣：`ExpenseForm` 用 `Profile.id` 當付款人和分攤者（`src/components/expenses/ExpenseForm.tsx:41,50,107`）。

### 1.3 邀請連結
- 連結格式是 `${siteUrl}/join/${trip.invite_token}`（`src/app/(app)/trips/[id]/page.tsx:72`），由 `InviteCard` 複製（`src/components/trips/InviteCard.tsx:8-35`）。
- `/join/[token]` 沒登入就導去登入頁，登入後按「確認加入」（`src/app/(auth)/join/[token]/page.tsx:10-41`），接著呼叫 `joinTripAction`，再呼叫 RPC `join_trip`（`src/lib/actions/members.ts:8-27`）。
- `join_trip`：用 token 找到 trip，`INSERT trip_members … ON CONFLICT DO NOTHING`，第一次加入會記 `member.joined`（`supabase/functions/expense_helpers.sql:33-61`）。
- token 不會過期、也沒有重產的功能（找不到任何更新 `invite_token` 的程式）。

### 1.4 權限檢查
- RLS：成員才能讀 trip、成員、費用、分攤（`0002_fix_trip_member_rls_recursion.sql:4-54`）；`trip_members` 沒有 INSERT policy，只能經由 RPC 寫入（`0001_init.sql:78`）。
- **`profiles_select` 是 `USING (true)`**：任何登入的使用者都能讀所有 profile（`0001_init.sql:66`）。這點影響綁定 token 要放在哪裡（見 5.2）。
- 建立費用的 RPC 會檢查呼叫者、付款人、每個分攤者都是成員（`0019_ledger_types.sql:136-201`）；編輯只限 `created_by = auth.uid()`（`0019_ledger_types.sql:230-233`）；刪帳本只限建立者（`src/lib/actions/trips.ts:133-145`）。

### 1.5 審核機制（影響最大）
- 新增或編輯費用時，**只有建立者自己的分攤會自動 approved，其他人都是 pending**（`0019_ledger_types.sql:192,307`）。
- 還款：付款人一定是呼叫者（`paid_by = auth.uid()`），收款人的分攤是 pending，要收款人確認才算數（`0019_ledger_types.sql:318-372`，第 366 行）。
- `approve_expense` 只會改 `user_id = auth.uid()` 的分攤（`0017_review_action_logs.sql:25-70`）。
- 結算**只算所有分攤都 approved 的費用**（`src/app/(app)/trips/[id]/balance/page.tsx:70-73`、`src/lib/utils/expenses.ts:18-27`）。
- 已確認的還款不能刪除（`0018_lock_confirmed_settlements.sql:27-33,55-68`）。

**後果：未綁定成員沒辦法登入審核。如果照現在的規則，只要帳目有分攤給他，就會永遠 pending，永遠不進結算。** 這是本設計一定要改的地方。

### 1.6 結算計算
- 每次進結算頁都從 `expenses`＋`expense_splits` 即時算出來，**沒有存任何累計餘額**（`src/lib/utils/balance.ts:17-98`、`balance/page.tsx:78-80`）。所以改寫參照之後，結算自然就是對的，不需要重算或回填。
- 成員名字用 `trip_members → profiles` 建 map，找不到就顯示「未知成員」（`balance/page.tsx:54-60`；活動頁也一樣，`src/app/(app)/trips/[id]/activity/page.tsx:53-59`）。

### 1.7 離開／刪除成員
- **目前沒有「離開帳本」或「移除成員」的功能**（在 `src`、`supabase` 都找不到 leave/remove member）。
- 刪除帳號：刪掉 auth user，profile 改成墓碑「已刪除使用者」，帳目保留（`src/lib/actions/profile.ts:85-135`、`0011_account_deletion.sql`）。這證明「profile 不一定對應一個能登入的帳號」在現有系統裡已經能正常運作。

### 1.8 既有測試
- TS：`tests/utils/balance.test.ts`、`expenses.test.ts`、`activity.test.ts`、`notify.test.ts`、`split-preview.test.ts` 等。
- SQL smoke：`supabase/tests/settlement_smoke.sql`、`payment_accounts_smoke.sql`、`ledger_types_smoke.sql`（手動用 psql 對本機 DB 跑）。
- 沒有 E2E 測試。

---

## 2. 資料模型方案

### 方案 A（建議）：未綁定成員＝一筆沒有帳號的 profile（佔位 profile）
在 `profiles` 新增一筆，把它當作一般成員放進 `trip_members`。所有帳目照舊用 profile id。綁定時，在單一交易裡把這個帳本中所有指向佔位 id 的參照，**改指到使用者的 id**。

```sql
-- migration 0023_offline_members.sql（只新增，不轉換舊資料）
ALTER TABLE profiles ADD COLUMN offline_trip_id uuid REFERENCES trips(id) ON DELETE SET NULL;
-- 非 null = 未綁定成員，而且只屬於這個帳本。一般使用者永遠是 null。
-- ponytail: 刪除帳本後，佔位 profile 會變成 offline_trip_id = null 的孤兒資料（不影響功能）；量大再加清理排程。

CREATE TABLE member_claims (            -- 專屬綁定連結；不能放在 profiles（profiles_select 是 USING(true)）
  offline_id  uuid PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  token       uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  created_by  uuid NOT NULL REFERENCES profiles(id),
  expires_at  timestamptz NOT NULL
);
ALTER TABLE member_claims ENABLE ROW LEVEL SECURITY;   -- 不開任何 policy，只能透過 RPC 存取

CREATE TABLE member_bindings (          -- 綁定紀錄；用來做唯一性檢查和解除綁定
  trip_id          uuid NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  offline_id       uuid NOT NULL REFERENCES profiles(id),
  user_id          uuid NOT NULL REFERENCES profiles(id),
  offline_name     text NOT NULL,       -- 綁定當下的名字，解除綁定時還原用
  merged_existing  boolean NOT NULL,    -- 綁定前這個帳號已經是成員（合併）
  bound_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (trip_id, user_id),       -- 一個帳號在同一帳本只能綁一個成員
  UNIQUE (offline_id)                   -- 一個未綁定成員只能被綁一次
);
```

`activity_logs.action` 的 CHECK 要加上：`member.added_offline`、`member.removed_offline`、`member.renamed_offline`、`member.bound`、`member.unbound`。

**需要 migration，但不用轉換舊資料**：只有新增欄位和表，現有帳本、帳目都不受影響。

為什麼選 A：
- `expenses`、`expense_splits`、結算、審核頁、活動頁、通知、收款帳戶，這些讀取路徑**都不用改**。佔位 profile 對它們來說就是一個普通成員。
- 系統已經在處理「沒有 auth user 的 profile」（刪帳號留下的墓碑，1.7 節），已經在正式環境跑過。
- 綁定只是一個 RPC 裡的 UPDATE。要改的欄位很有限：`trip_members.user_id`、`expenses.paid_by`、`expense_splits.user_id`、`activity_logs.details`。佔位成員不會有 `created_by` 或 `actor_id`，因為他不能登入。

### 方案 B（不選）：引入 member id，帳號和成員分離
`trip_members` 加上 surrogate `id`，`user_id` 改成可為 null；`paid_by` 和 `splits` 改參照 member id。
- 不選的原因：要改寫 9 個以上的 RPC（`0019`、`0017`、`0018`）、RLS helper、結算頁、審核頁、活動頁、通知、收款帳戶、TS 型別。還要遷移每一筆 `expenses` 和 `expense_splits`，以及 `activity_logs.details` 裡的 JSON。審核邏輯原本用 `auth.uid()` 直接比對，也都要改成先查 member。風險和工作量都遠超過這個功能需要的程度。
- 長期來看比較乾淨（例如以後要做「每個帳本不同暱稱」）。如果真的走到那一步，方案 A 的佔位 profile 也可以一起遷移，不會擋路。

### 方案 C（不選）：別名表，讀取時再解析
用「佔位 id → user id」的對照表，在每個讀取路徑做 resolve。
- 不選的原因：每個查詢都要 resolve（結算、審核、RLS、`approve_expense` 用 `auth.uid()` 比對），很容易漏改，等於把方案 B 的成本換個地方付。

---

## 3. 新增未綁定成員

### 3.1 流程與畫面
- 帳本頁的成員頭像列旁邊，目前有一個「＋ 邀請成員」（`InviteCard`）。改成點下去出現兩個選項：
  1. **複製邀請連結**（現有行為）
  2. **手動新增成員**：輸入名字，送出
- 未綁定成員的頭像加一個小標記「未綁定」（例如虛線邊框）。付款人和分攤的選單照常列出他。
- 點未綁定成員會打開成員小卡，裡面有：改名、刪除、產生專屬綁定連結（權限見 3.2 和第 4 節）。

### 3.2 規則（RPC `add_offline_member(p_trip_id, p_name)`，SECURITY DEFINER）
- **誰可以新增**：帳本的任何成員（建議）。和長輩分帳的通常不是建立者本人，而是同一個家族的人。這點列入 owner 決定，見 8-1。
- 名字：去掉前後空白後要有 1–20 個字，否則回傳 `INVALID_NAME`。
- **名字重複**：如果和帳本現有成員（含已綁定的帳號）的 `display_name` 在去空白、不分大小寫後相同，就拒絕，回傳 `DUPLICATE_NAME`，前端顯示「帳本裡已經有『媽媽』，請加上區別，例如『媽媽（台中）』」。原因：付款人和分攤選單只顯示名字，同名就分不出是誰。
  - 已知限制：真人之後在設定頁改名，還是可能撞名。這只是盡力檢查，不擋這種情況。
- 上限：每個帳本最多 20 個未綁定成員（`TOO_MANY_OFFLINE`），防止被拿來亂塞資料。
- 會寫一筆 `member.added_offline` 活動紀錄，`details = {offline_id, name}`。

### 3.3 未綁定成員在帳目中的行為（要修改既有 RPC）
1. **分攤自動 approved**：`create_expense_with_splits` 和 `update_expense_with_splits` 的 CASE 改成
   `WHEN user_id = auth.uid() OR is_offline_member(user_id) THEN 'approved'`（`0019_ledger_types.sql:192,307`）。
   理由：長輩本來就沒辦法審核；由記帳的人代為負責，活動紀錄會留下是誰記的（見 8-6）。
2. **付款人可以是未綁定成員**（例如媽媽付了晚餐）：現有的 `PAID_BY_NOT_MEMBER` 檢查已經允許，不用改。
3. **還款**：`create_settlement` 加一個參數 `p_from_user uuid DEFAULT NULL`（null 代表呼叫者）。
   - 我 → 未綁定成員：收款人的分攤自動 approved（我拿現金給媽媽）。
   - 未綁定成員 → 我：`paid_by = 未綁定成員`，`created_by = 我`，我的分攤 approved（我是收款人，等於自己確認）。
   - 規則：呼叫者一定要是其中一方；兩方都是未綁定成員時拒絕，回傳 `SETTLE_OFFLINE_BOTH`。
   - 刪除：`delete_expense` 和 `expenses_delete` policy 的「已確認還款不能刪」規則，改成**只要任一方仍是未綁定成員就可以刪**。因為這筆不是雙方都同意的紀錄，記錯了要能修。綁定之後就鎖定。
4. 推播：`pendingRecipients` 要排除未綁定成員。不排除也不會出錯（他沒有訂閱），排除只是少做無謂的查詢。

### 3.4 刪除與改名
- **改名**：`rename_offline_member`，任何成員都可以，會記活動紀錄。同樣要做重複名字檢查。
- **刪除**：`remove_offline_member`，只有建立者可以（建議）。
  - 沒有任何帳目參照他（`paid_by` 和 `splits` 都沒有）：直接刪掉 membership 和佔位 profile。
  - 有帳目參照：拒絕，回傳 `MEMBER_HAS_EXPENSES`，前端顯示「媽媽還有 N 筆帳目，請先修改或刪除這些帳目」。不提供「帶著帳目一起刪」，那樣會讓結算靜靜地變掉。

---

## 4. 綁定流程

### 4.1 兩個方案比較

| | 方案 1：通用連結＋自己選「我是媽媽」＋建立者確認 | 方案 2（建議）：建立者針對某個成員產生**專屬綁定連結** |
|---|---|---|
| 流程 | 打開通用邀請連結 → 列出未綁定成員 → 選「我是媽媽」→ 進入「待確認」→ 建立者收到推播並核准 → 完成綁定 | 建立者在媽媽的小卡按「產生專屬連結」→ 用 LINE 傳給媽媽（或幫她操作的家人）→ 對方打開、登入、按確認 → 立即綁定 |
| 安全性 | 任何拿到通用連結的人都看得到成員名單，也能提出認領。要靠建立者人工判斷「這個帳號真的是媽媽嗎」，但建立者看到的只有帳號的顯示名稱，很容易誤按 | 連結只對應一個成員，由建立者決定傳給誰。連結只能用一次、有期限、可以重產（重產後舊的失效）。安全性等於傳送管道本身，和現有邀請連結的模型一致 |
| 易用性 | 長輩要自己從清單裡找到自己；之後還要等建立者核准，中間卡在「待確認」狀態 | 長輩只要點連結、登入、按一個按鈕。建立者要多做一次「產生並傳送」 |
| 實作量 | 要做 pending claim 狀態、核准和拒絕的 UI、推播、過期處理 | 一張 claim 表、兩支 RPC、一個頁面 |
| 已經用通用連結加入成新成員、事後想合併 | 要另外做一套合併請求的流程 | **同一條連結就能處理**：已經是成員的人打開專屬連結，畫面改成「合併」確認（見 4.3） |

> 2026-12-28 更新：owner 決定也開放本人用通用連結自己選身分，見第 11 節。專屬連結照舊。

**建議用方案 2。** 通用邀請連結維持「只能加入成新成員」。但如果帳本有未綁定成員，`/join` 頁加一行提示：「帳本裡已經有你的名字嗎？請向帳本建立者要你的專屬連結」。方案 1 先不做；如果之後真的有人反映「找建立者很麻煩」，再加。

### 4.2 專屬連結的規則
- 產生：RPC `create_member_claim(p_offline_id)`。**只有建立者可以**（建議，見 8-2），回傳 token。前端組出 `${siteUrl}/claim/${token}`。
  - 同一個成員重新產生時，會覆寫 `member_claims` 那一列（換新 token），舊連結就失效。
  - 期限 7 天（建議，見 8-4）。
- 頁面 `/claim/[token]`（放在 `(auth)` 群組，沒登入就導去登入頁，和 `/join` 的處理方式相同）：
  - 先用唯讀 RPC `peek_member_claim(token)` 取得帳本名稱、成員名字、帳目筆數。token 無效或過期就顯示「連結已失效，請向建立者要新的連結」。
  - 呼叫者還不是成員：顯示「你將以『媽媽』的身分加入《過年家族帳》，沿用 12 筆帳目」→ 按「確認」。
  - 呼叫者已經是成員：顯示「你目前在《過年家族帳》是『王小明』。確認後，『媽媽』的 12 筆帳目會合併到你身上，結算金額會改變。」→ 按「確認合併」。
- 執行：RPC `claim_offline_member(p_token)`。

### 4.3 `claim_offline_member` 的邏輯（一個交易內完成）
```
1. 用 token 查 member_claims（FOR UPDATE）；找不到或已過期 → INVALID_CLAIM
2. 鎖住佔位 profile（FOR UPDATE）；如果 offline_trip_id 是 null，或它已經不在 trip_members → ALREADY_BOUND
3. 呼叫者不能是未綁定成員，也不能是已刪除帳號（deleted_at 不是 null）
4. member_bindings 裡已經有 (trip, 呼叫者) → ALREADY_BOUND_ANOTHER（一個帳號只能綁一個）
5. v_merged := 呼叫者已經是 trip_members
6. 改寫參照（只限這個 trip）：
   - expenses.paid_by        offline → user
   - expense_splits：
       同一筆費用如果 user 已經有分攤 → 金額加到 user 那一列，再刪掉 offline 那一列（狀態維持 user 原本的）
       否則直接把 user_id 改成 user
   - activity_logs.details   ：用 replace(details::text, offline_id::text, user_id::text)::jsonb 改寫
                               ponytail: uuid 不會跟其他字串撞，所以用文字取代就夠了，不必逐欄解析 JSON
   - trip_members：還不是成員就 INSERT user；最後刪掉 offline 那一列
7. 寫入 member_bindings（offline_name 記綁定當時的名字）；刪掉 member_claims 那一列（一次性）
8. 佔位 profile：把 offline_trip_id 設成 null（保留這一列，解除綁定時還要用回同一個 id）
9. 記活動紀錄 member.bound，details = {offline_name, user_id, merged}
10. Server action 推播通知建立者：「王小明 已綁定為『媽媽』」
```

合併時要注意（`v_merged = true`）：
- 原本「王小明 ↔ 媽媽」之間的還款，合併後會變成「自己還給自己」。對結算來說淨額是 0（付款 +x、分攤 −x），數字是對的，只是列表上看起來很怪。建議接受，畫面上顯示成「（合併前）王小明 ↔ 媽媽」，或直接不處理，見 8-8。
- 原本是 approved 的分攤，合併後維持 approved。**不會因為綁定而要求重新審核**（建議，見 8-5）。

### 4.4 解除綁定（綁錯時）
- RPC `unbind_member(p_trip_id, p_user_id)`，只有建立者可以。
- **只有在 `merged_existing = false`（綁定前這個帳號不是成員）時才允許**。合併的情況分不清哪些帳目原本屬於誰，所以不支援解除，前端顯示「這次綁定是合併，無法自動解除」，見 8-9。**（0030 起的合併有存檔，可以復原，見第 12 節）**
- 動作：在這個 trip 裡，把 user 的 `paid_by`、`splits`、`activity_logs.details` 改回佔位 id；`offline_trip_id` 設回這個 trip；`trip_members` 換回佔位 profile；名字還原成 `offline_name`；刪掉 binding；記一筆 `member.unbound`。
  - 這個 user 建立的費用（`created_by = user`）：`created_by` 改成建立者。否則他離開帳本後，仍然可以編輯這些費用，因為 `update_expense_with_splits` 只檢查 `created_by`，不檢查是不是成員（`0019_ledger_types.sql:230-233`）。這是一個安全漏洞，必須補。
  - `activity_logs.actor_id` 不動，歷史上誰做了什麼要保持真實。
  - 被解除的帳號會同時被移出帳本（建議，見 8-7）。

### 4.5 邊界情況一覽
| 情況 | 處理 |
|---|---|
| 已綁定的成員又被綁一次 | 步驟 2 回傳 `ALREADY_BOUND`；而且綁定成功時 claim 就已經刪掉，連結自然失效 |
| 同一個帳號綁第二個成員 | `member_bindings` PK `(trip_id, user_id)` 加上步驟 4 的檢查，回傳 `ALREADY_BOUND_ANOTHER` |
| 兩個人同時點同一條連結 | 步驟 1 和 2 有 `FOR UPDATE`，先到的成功，後到的拿到 `INVALID_CLAIM` |
| 綁錯 | 4.4 解除綁定；合併的情況見第 12 節 |
| 未綁定成員有帳目時被刪除 | 拒絕，回傳 `MEMBER_HAS_EXPENSES`（3.4） |
| 帳號已經用通用連結加入成新成員，想合併到舊的未綁定成員 | 由建立者預覽後合併（第 12 節）；0030 起專屬連結不能合併 |
| 結算 | 即時計算，不用回填；綁定後名字直接顯示這個帳號的 `display_name` |
| 歷史帳目和活動紀錄 | `details` JSON 已經改寫成新 id，所以會顯示新名字；`member.bound` 紀錄會寫「王小明 綁定為『媽媽』」，留下對照 |
| 綁定後刪除帳號 | 走現有的墓碑流程，顯示「已刪除使用者」，帳目保留 |
| 刪除帳本 | `trip_members`、`expenses`、`member_bindings` 都會 cascade 刪掉；佔位 profile 的 `offline_trip_id` 變成 null，留下孤兒資料（已在 2 節標 ponytail） |

---

## 5. 權限與安全

### 5.1 RPC 權限表
| RPC | 誰可以呼叫 | 後端檢查 |
|---|---|---|
| `add_offline_member` / `rename_offline_member` | 帳本成員 | `is_trip_member`、名字長度、重複名字、數量上限 |
| `remove_offline_member` | 建立者 | `trips.created_by = auth.uid()`、沒有帳目參照 |
| `create_member_claim` | 建立者 | 目標必須是這個帳本的未綁定成員 |
| `peek_member_claim` | 任何登入者 | 只回傳帳本名稱、成員名字、帳目筆數。**不回傳 trip id 或任何帳目內容** |
| `claim_offline_member` | 任何登入者，但要有有效 token | 4.3 的每一個步驟 |
| `unbind_member` | 建立者 | 有綁定；合併的要有存檔（第 12 節） |
| `create_settlement`（擴充） | 帳本成員 | 呼叫者必須是其中一方；`p_from_user` 不是呼叫者時，它必須是未綁定成員 |

所有新 RPC 都要 `REVOKE … FROM public, anon` 再 `GRANT … TO authenticated`，和現有 RPC 的寫法一致（例如 `expense_helpers.sql:59-60`）。

### 5.2 防止陌生人冒充長輩
- **通用邀請連結不能用來綁定**，只能加入成新成員（2026-12-28 已改變，見第 11 節）。拿到群組連結的陌生人最多加入成一個新成員，這和現況的風險一樣。
- 專屬連結用 UUID v4 當 token（122 bits），一次性、7 天到期、重產後舊的失效。
- **token 不能放在 `profiles`**，因為 `profiles_select` 是 `USING (true)`（`0001_init.sql:66`），任何登入者都讀得到。所以放在獨立的 `member_claims` 表，而且不開任何 RLS policy。
- 有人綁定時，會推播通知建立者，也會記活動紀錄。即使連結外流，也會馬上被發現，可以用 4.4 解除。
- 佔位 profile 不能登入：它沒有 auth user，`auth.uid()` 永遠不會等於它的 id。`profiles_update` 要求 `auth.uid() = id`（`0011_account_deletion.sql:13-14`），所以也沒有人能直接改它的名字，只能透過 RPC。

### 5.3 已知的隱私限制
- 佔位 profile 的名字（例如「媽媽」）和其他 profile 一樣，任何登入者只要知道 uuid 就讀得到（`profiles_select USING (true)`）。這和現有真人 profile 的暴露程度相同，本單不處理。

---

## 6. 小單拆分（每張都可以單獨驗收）

> 測試原則：錢、資料、綁定規則要有測試；SQL 邏輯用 `supabase/tests/*_smoke.sql` 的模式（`BEGIN … ROLLBACK`，最後印出 `NOTICE … ALL PASS`）；純 TS 用 vitest；UI 不寫單元測試。

### SHARE-001a：資料模型＋新增、刪除未綁定成員（後端）
- 範圍：migration 0023（2 節的 DDL、活動紀錄 CHECK、`is_offline_member(uuid)`）；RPC `add_offline_member`、`rename_offline_member`、`remove_offline_member`；同步更新 `expense_helpers.sql`；更新 TS 型別（`Profile.offline_trip_id`、`ActivityEvent` 新增的 action）。
- 驗收：
  - 成員可以新增，非成員會拿到 `NOT_MEMBER`
  - 名字重複拒絕（`DUPLICATE_NAME`）；空白或超過 20 字拒絕（`INVALID_NAME`）；超過 20 人拒絕（`TOO_MANY_OFFLINE`）
  - 沒有帳目時，建立者可以刪；有帳目時拒絕（`MEMBER_HAS_EXPENSES`）；非建立者拒絕
- 測試：`supabase/tests/offline_member_smoke.sql`，涵蓋上面每一條。

### SHARE-001b：未綁定成員可以參與費用和還款（後端，跟錢有關）
- 依賴：001a
- 範圍：修改 `create_expense_with_splits`、`update_expense_with_splits`、`create_settlement`、`delete_expense`，以及 `expenses_delete` policy（3.3）；`createSettlementAction` 加上 `fromUser`；`pendingRecipients` 排除未綁定成員。
- 驗收：
  - 分攤給未綁定成員的費用，建立後就是 fully approved，**會出現在結算裡**
  - 未綁定成員當付款人，結算淨額正確
  - 我 → 未綁定成員、未綁定成員 → 我，兩種還款都直接計入；兩方都是未綁定成員時拒絕
  - 有未綁定成員一方的還款可以刪除；兩方都是帳號、且已確認的還款，仍然不能刪
- 測試：smoke SQL 驗證審核狀態和刪除規則；vitest 在 `balance.test.ts` 加一個「付款人是佔位 id」的淨額案例（確認結算函式不依賴帳號）；`notify.test.ts` 驗證排除。

### SHARE-001c：新增、管理未綁定成員的畫面
- 依賴：001a、001b
- 範圍：「＋ 邀請成員」拆成兩個選項；新增成員的表單；成員小卡（改名、刪除）；頭像顯示「未綁定」；結算頁的「記錄還款」支援「媽媽還給我」；活動頁顯示新的事件文字。
- 驗收：手動跑一次完整情境：新增「媽媽」→ 記一筆分攤給她 → 結算頁有她 → 記錄她還給我 → 結清。
- 測試：`activity.test.ts` 加新事件的文字（`formatActivityText` 是純函式）；UI 不寫測試。

### SHARE-001d：專屬連結綁定＋合併（後端，跟資料和綁定規則有關）
- 依賴：001a
- 範圍：RPC `create_member_claim`、`peek_member_claim`、`claim_offline_member`（4.3）。
- 驗收（每一條都要有 smoke 測試）：
  - 新帳號用連結綁定後，佔位 id 在這個 trip 的 `paid_by`、`splits`、`details` 裡完全消失，結算淨額和綁定前一樣（只是 id 換了）
  - 合併時，同一筆費用的分攤加總成一列，總額不變，`SPLIT_SUM` 仍然相等
  - 第二次使用同一條連結 → `INVALID_CLAIM`；過期 → `INVALID_CLAIM`；重產後舊 token → `INVALID_CLAIM`
  - 同一個帳號綁第二個成員 → `ALREADY_BOUND_ANOTHER`
  - 非建立者產生連結 → 拒絕
  - `peek` 不洩漏 trip id 和帳目內容
  - 其他 trip 的資料完全不受影響
- 測試：`supabase/tests/member_binding_smoke.sql`。

### SHARE-001e：綁定頁面＋推播
- 依賴：001c、001d
- 範圍：成員小卡的「產生專屬連結」（複製）；`/claim/[token]` 頁面（加入和合併兩種文案、失效頁）；`/join` 頁的提示文字；綁定後推播給建立者；`claimOfflineMemberAction`。
- 驗收：手動跑兩個情境：(1) 新帳號綁定；(2) 已加入的帳號合併。兩個情境都要在結算頁看到帳目轉移到新帳號。
- 測試：如果把錯誤碼對應文案抽成純函式，就加一個小測試；其他不測。

### SHARE-001f：解除綁定（綁錯時）
- 依賴：001d
- 範圍：RPC `unbind_member`（4.4），建立者在成員小卡上的「解除綁定」。
- 驗收：
  - 解除後，帳目回到佔位 id，名字還原，結算和綁定前一致
  - 被解除的帳號不再是成員，而且無法編輯他之前建立的費用
  - 合併型的綁定會拒絕解除
- 測試：smoke SQL，做綁定 → 解除 → 比對前後結算的資料列。

建議順序：001a → 001b → 001c（到這裡已經能用，長輩可以先被記帳）→ 001d → 001e → 001f。

---

## 7. 不在範圍內
- 真人成員的「離開或移除帳本」（目前不存在，見 1.7）。
- 每個帳本不同的暱稱（綁定後名字會變成帳號本身的顯示名稱）。
- 方案 1 的「自己選＋核准」綁定流程。
- 通用邀請連結的重產和期限（現況就沒有，與本單無關）。

---

## 8. 需要 owner 決定的事

| # | 問題 | 選項 | 建議 |
|---|---|---|---|
| 8-1 | 誰可以新增未綁定成員 | (a) 任何成員 (b) 只有建立者 | **(a)**：家族帳本裡，常常不是建立者在幫長輩記帳 |
| 8-2 | 誰可以產生專屬綁定連結 | (a) 只有建立者 (b) 任何成員 (c) 建立者或新增這個成員的人 | **(a)**：發連結＝把一個人的帳目交給某個帳號，權限要集中。如果建立者常常不在，再改成 (c) |
| 8-3（2026-12-28 改為兩種都開放，見第 11 節） | 綁定流程 | (a) 專屬連結（方案 2） (b) 通用連結自己選＋建立者核准（方案 1） (c) 兩個都做 | **(a)**，理由見 4.1 |
| 8-4 | 專屬連結的期限 | 24 小時／7 天／不過期（可以重產） | **7 天**：長輩可能過幾天才有空操作 |
| 8-5 | 綁定後，過去的帳目要不要讓本人重新審核 | (a) 不用，維持 approved (b) 全部改回 pending 讓本人確認 | **(a)**：(b) 會讓結算突然大變動，而且長輩不太會去審核。改用活動紀錄留下記錄 |
| 8-6 | 未綁定成員的分攤要不要自動 approved | (a) 自動 approved (b) 由建立者代為審核 | **(a)**：(b) 每一筆都要建立者多按一次，家族帳本的筆數多，會很煩 |
| 8-7 | 解除綁定時，要不要把那個帳號移出帳本 | (a) 移出 (b) 留下來當新成員 | **(a)**：綁錯通常是陌生人或錯的家人，留下來反而危險 |
| 8-8 | 合併後的「自己還給自己」還款紀錄 | (a) 保留、標示（合併前） (b) 保留、不處理 (c) 合併時刪除 | **(b)** 先上線：結算數字是對的；如果有人反映看了困惑，再做 (a)。不建議 (c)，因為會刪掉已確認的歷史紀錄 |
| 8-9（2026-12-28 改為支援，見第 12 節） | 合併型綁定要不要支援解除 | (a) 不支援 (b) 支援，但要記錄每一列的來源 | **(a)**：(b) 要記錄逐列來源，成本高；合併是本人看過確認畫面才發生的，綁錯的機率低 |
| 8-10 | 綁定後顯示的名字 | (a) 帳號本身的顯示名稱 (b) 保留「媽媽」當這個帳本的暱稱 | **(a)**：(b) 要做每個帳本的暱稱，屬於方案 B 的範圍 |

---

## 9. 後續變更：SHARE-GUEST-1（2026-12-18，migration 0027）

- 對使用者的名稱改成「臨時成員」（程式識別字仍是 offline member）。
- **刪除臨時成員改成任何帳本成員都可以**（原本只有建立者，3.4、5.1）。理由：owner 12-18 要求「已加入的成員可以新增、改名、刪除」，和 tabi 的旅伴一致（tabi `015_guest_members.sql`）。有帳目時仍然拒絕（`MEMBER_HAS_EXPENSES:<n>`）。
- **`profiles_select` 收緊**：臨時成員的 profile 只有同一個帳本的成員讀得到；真人 profile 照舊（5.3 的已知限制因此解除一半，見下）。0041 起真人也一樣：只有同一個帳本的人，和帳本裡還留著他付的費用或操作紀錄的人，才讀得到。
  - 已綁定後留下的佔位 profile（`offline_trip_id` 已清空）和刪帳本後的孤兒佔位 profile 仍是 `USING (true)` 可讀，只要知道 uuid；這些列已經沒有帳目指向它們。0041 起讀不到了。
- `is_offline_member` 改成 SECURITY DEFINER，結果不受呼叫者能讀到哪些 profile 影響。
- 綁定流程不變（專屬連結，建立者產生）。tabi 讓本人自己選「這是我」就能綁定；這裡涉及金額，沒有照做，理由見 4.1 方案 1 的安全性那一列。**（2026-12-28 已改變，見第 11 節）**
- 測試：`supabase/tests/guest_members_smoke.sql`；本機沒有 Docker 時用 `supabase/tests/run_local.sh` 跑所有 smoke。

## 10. 後續變更：SHARE-APPROVAL-1（2026-12-27，migration 0028）

費用不再需要審核，新增或修改後立刻計入結算。本文件前面提到「臨時成員的份自動核准」「帳號成員的份待審核」的地方，現在一律是直接計入。

- **還款不變**：收款方有帳號就要確認收到才計入；確認後不能刪除；有一方是臨時成員時直接計入、可以刪除。
- 計不計入只看一個函式：`src/lib/utils/expenses.ts` 的 `countsTowardBalance`。永遠是整筆算或整筆不算，所以所有人的餘額加總一定是 0。
- `expense_splits.approval_status` 保留：還款要用，舊版網頁也會讀。
- 舊資料：費用的 `pending` 改成 `approved`；`rejected` 不動，不計入結算，畫面標示「曾被拒絕 · 未計入」，建立者編輯儲存後才會計入，也可以直接刪除。
- `/review` 和首頁鈴鐺只剩待確認的還款；「全部同意」已移除。

### 上線步驟

1. **先跑遷移，再合併部署網站。** 遷移會把原狀態存進 `expense_approval_backup_0028`，和轉換在同一個動作裡完成。
2. 遷移前另外存一份清單（唯讀；結果含內部 id，只存在本機，不要放進 repo）：
   ```sql
   SELECT s.expense_id, s.user_id, s.amount, s.approval_status
   FROM expense_splits s JOIN expenses e ON e.id = s.expense_id
   WHERE e.kind = 'expense' AND s.approval_status <> 'approved'
   ORDER BY 1, 2;
   ```
3. 跑 `supabase/migrations/0028_remove_expense_approval.sql`。
4. 檢查剩下的待審核費用，應該是 0；不是 0 就再跑一次同一個檔案（可以重複執行）：
   ```sql
   SELECT count(DISTINCT s.expense_id) FROM expense_splits s JOIN expenses e ON e.id = s.expense_id
   WHERE e.kind = 'expense' AND s.approval_status = 'pending'
     AND NOT EXISTS (SELECT 1 FROM expense_splits r WHERE r.expense_id = s.expense_id AND r.approval_status = 'rejected');
   ```
5. 合併，網站自動部署。

中間那段時間的金額：

| 狀態 | 結算金額 | 其他差異 |
|---|---|---|
| 遷移已跑、網站還是舊版 | 正確（資料都已是 `approved`） | 新增費用的推播還寫著「有費用等你審核」，點進去是空的 |
| 網站已是新版、遷移還沒跑 | 正確（新版把 `pending` 也算進去） | 首頁鈴鐺的數字會多算費用，點進去看不到 |

### 退回

在單一交易裡執行 `supabase/rollback/0028_remove_expense_approval.sql`，並 revert 網站的 PR，兩者先後都可以。只有 0028 轉換過、而且之後沒有被改過的份會變回 `pending`；0028 之後新增的費用維持計入。

退回前先查上線後有沒有新確認的還款。有的話，退回會讓舊費用變回不計入、還款卻還在，餘額會反過來，要先和當事人確認再決定：
```sql
SELECT count(*) FROM activity_logs
WHERE action = 'settlement.confirmed'
  AND created_at > (SELECT max(saved_at) FROM expense_approval_backup_0028);
```

## 11. 後續變更：SHARE-MERGE-2（2026-12-28，migration 0029）

**owner 12-28 決定：開放本人用一般邀請連結加入時，自己選「你是裡面的哪一位」。** 這改變了 4.1、5.2、8-3 和第 9 節「不讓本人自己選」的決定。原因：大家實際上都用一般邀請連結加入，結果帳本裡多出人來；頁面上「請向建立者要專屬連結」的小字沒有用。

### 流程
- `/join/[token]`：帳本有臨時成員時，先列出名字和筆數（不含金額），最後一項是「都不是，我是新成員」。選了名字會再確認一次才加入。沒有臨時成員、或已經是成員時，頁面和以前一樣。
- 讀不到名單時顯示「再試一次」，不會悄悄當成新成員加入。
- 加入和綁定在同一個交易完成（`join_trip_as`）。本人原本不是成員，所以其他人的餘額不會變。
- 兩人選同一位：先到的成功；後到的會看到說明，可以重選或以新成員加入。重複按同一個確認不會重做。
- 不論用哪一種連結，綁定後都會推播給帳本裡其他有帳號的成員。推播不保證送達，以活動紀錄的 `member.bound` 為準。

### 防冒領
- 邀請連結沒有期限也不能重產，拿到的人都看得到臨時成員的名字和筆數，也能選。最後的防線是通知全體，加上建立者可以解除綁定。
- 建立者解除後，**同一個帳號不能再用邀請連結選回同一位**（`REBIND_BLOCKED`），要由建立者給專屬連結。
- 已經是成員的人不能自己選（`ALREADY_MEMBER`）：合併會改變金額，只有建立者能做，見第 12 節（0030 起專屬連結也不能合併）。

### RPC
| RPC | 誰可以呼叫 | 說明 |
|---|---|---|
| `peek_trip_invite(p_invite_token)` | 登入者＋邀請碼 | 臨時成員 id、名字、筆數；呼叫者已是成員時回傳空的 |
| `join_trip_as(p_invite_token, p_offline_id)` | 登入者＋邀請碼，還不是成員 | 加入並綁定。別本帳本、已被選走、已刪除、不存在，一律回 `MEMBER_UNAVAILABLE` |
| `bind_offline_member(p_trip_id, p_offline_id, p_user_id)` | 沒有任何前端角色 | 4.3 的共用核心；`claim_offline_member` 和 `join_trip_as` 都走這裡 |

### 鎖的規則（新增會寫帳目或成員的 RPC 時要遵守）
**先鎖 `trips` 那一列，再讀其他資料。** 綁定、解除、臨時成員的新增／改名／刪除用 `FOR UPDATE`；記帳、改帳、刪帳、還款、確認、`join_trip`、產生專屬連結用 `FOR SHARE`。鎖之前讀到的整列都要重讀。

這修掉一個舊漏洞：綁定的同時有人記帳，那一份會留在已消失的臨時成員身上。測試在 `supabase/tests/bind_race.sh`（兩條真的連線）。

已知例外：直接用 API 刪費用（`expenses_delete` policy）不會先鎖帳本。單筆不會和綁定死結，也不會留下孤兒份額。一次刪多筆會：實測 30 筆、刻意放慢，刪除先開始、綁定後到，6 次有 4 次死結。每次都是綁定那邊完整退回、刪除成功，沒有孤兒份額，再按一次就能加入。

### 上線與退回
1. 先跑 `supabase/migrations/0029_join_as_offline_member.sql`，再合併（合併會自動部署網站）。中間這段時間舊網站照常可用：函式的參數和回傳都沒變。
2. 退回：先 revert 網站，再在單一交易執行 `supabase/rollback/0029_join_as_offline_member.sql`。已完成的綁定會保留，也仍可解除。
3. **要退回 0028 的話，必須先退 0029**：0028 的退回檔會還原沒有鎖的函式，所以偵測到 0029 時會拒絕執行。

## 12. 後續變更：SHARE-MERGE-3（2026-12-28，migration 0030）

**0032 起，本文件裡「只有建立者」能做的合併、復原、解除綁定、專屬連結，帳本管理者也能做；例外見 [SHARE-MANAGER-1](SHARE-MANAGER-1-trip-managers.md)。**

**owner 12-28 決定：臨時成員和已經加入的本人可以合併，只給帳本建立者用；均攤重複預設重算、每筆可改選；先預覽再確認；可以復原。** 這改變了 4.3 的合併做法、4.4 和 8-9 的決定。本節只有後端，合併畫面見第 13 節。

### 金額規則
- 只有**費用**，而且**兩人都有份額**，才需要選做法。臨時成員只是付款人、只有一人有份額、以及所有還款，都只換 id，金額不動。
- `resplit`（均攤的預設）：重算成少一個人。尾差全給**留下的人之中原本自己份額最高**的人，不算臨時成員那一份；同額時先加入的優先，再比 user id。
- `add`（自訂金額的預設）：兩份相加，其他人不動。
- 判斷均攤和編輯畫面同一套：SQL 的 `equal_split` 用和 `splitEqually` 相同的雙精度算法（17.40 四人均攤存的是 4.38＋4.34×3，用精確小數會誤判成自訂）。兩邊共用 `supabase/tests/equal_split_cases.sql` 測試。
- 編輯舊的均攤帳時，尾差留在原本份額最高的人（`splitEquallyAmong`），帳本頁的成員順序固定為加入時間、user id。重存不會把零頭換給別人。
- 任一份曾被拒絕，合併後維持不計入。待確認的還款維持待確認；兩人互相的還款留著，淨額 0；和臨時成員的已確認還款，對方有帳號時合併後不能再刪。
- 淨額按**原幣分開**列，不換匯，規則同 `countsTowardBalance`。台幣換算是逐份四捨五入，加總可能差幾分，所以不拿來驗證。

### RPC
| RPC | 誰可以呼叫 | 說明 |
|---|---|---|
| `preview_member_merge(p_trip_id, p_offline_id, p_user_id, p_choices)` | 建立者 | 只讀。回傳版本值、完整的選擇、每筆兩種做法的份額、相關還款、每人前後淨額。改選後要帶新的 `p_choices` 重新預覽 |
| `merge_offline_member(p_trip_id, p_offline_id, p_user_id, p_version, p_choices)` | 建立者 | 版本值涵蓋全部帳目、兩個人和選擇，任何一項不同就拒絕（`PREVIEW_OUTDATED`）。同一個請求重送會回 `already_done` |
| `unbind_member(p_trip_id, p_user_id)` | 建立者 | 第一次加入就綁定的，行為不變；合併的改成復原。回傳型別從 void 改為 jsonb |
| `trip_member_bindings(p_trip_id)` | 建立者 | 多一欄 `can_undo`：0030 之前的合併沒有存檔，是 false |
| `claim_offline_member(p_token)` | 登入者＋連結 | 已經是成員的人回 `MERGE_NOT_OWNER`，連結不會用掉；還沒加入的人照舊 |

一個帳號在一本帳本仍然只能綁一位（`ALREADY_BOUND_ANOTHER`），預覽時就會擋。

### 復原
- `member_merges`、`member_merge_rows` 存每筆受影響帳目合併前後的付款人、總額、幣別、各人份額與狀態，以及被改寫的活動紀錄原文。只有後端函式讀得到。
- 現在的內容和合併後相同 → 還原；不同 → 不動，列在 `changed`；已刪除 → 略過，算在 `deleted`；合併後新記的帳留給本人。本人仍留在帳本。結果也寫進 `member.unbound` 活動紀錄。
- 只改標題、備註、時間不算改過：照樣還原金額，並保留新的標題、備註、時間。
- 同一本先後合併兩位、而且動到同一筆帳時，要**先復原較晚的那次**（`UNDO_LATER_MERGE_FIRST:<名字>`），否則較早那次會被誤認成有人改過。
- 中間有別人綁定或解除綁定時，存檔裡的 id 會一起換（`bind_offline_member`、`unbind_member`），不影響復原。
- 不會恢復的只有專屬連結：合併時作廢，復原後要重新產生。

### 鎖
照第 11 節先鎖 `trips`，接著依 id 鎖住帳本全部的 `expenses`，之後才比對版本或內容，直接用 API 刪費用也插不進來。對方一次刪多筆而死結時，合併或復原會完整退回並回 `TRY_AGAIN`，再按一次即可（`bind_race.sh` 的 `deadlock-*`）。

### 上線與退回
1. 0029 要先上。先跑 `supabase/migrations/0030_merge_offline_member.sql`，再合併（合併會自動部署網站）。中間這段時間舊網站照常可用；已是成員的人按專屬連結，會看到「只有帳本建立者可以管理成員綁定」。
2. **合併畫面（單 3）上線前，沒有任何畫面可以合併已加入的人**，專屬連結這條路也關了。兩張單的上線時間要接近。
3. 退回前，**先復原所有不想留下的合併**，因為舊函式不會復原合併。列出還沒復原的（由新到舊，也就是復原的順序）：
   ```sql
   SELECT m.id, m.trip_id, m.user_id, b.offline_name, m.merged_at
   FROM member_merges m JOIN member_bindings b USING (trip_id, user_id, offline_id)
   WHERE m.undone_at IS NULL ORDER BY m.id DESC;
   ```
   復原只能由該帳本的建立者做（`unbind_member`）。
4. 退回：先 revert 網站，再在單一交易執行 `supabase/rollback/0030_merge_offline_member.sql`。留下的合併金額不變；兩張存檔表會保留，之後重跑 0030 又可以復原。
5. 要退回 0029 的話，必須先退 0030；0029 的退回檔偵測到 0030 時會拒絕執行。

## 13. 後續變更：SHARE-MERGE-4（2026-12-28，合併畫面，沒有新的 migration）

- **入口**：建立者點臨時成員 →「這位已經用自己的帳號加入了」→ 選本人 → 看差別 → 合併。帳本裡沒有還能選的帳號時不顯示。已接過別人的帳號會列出，但不能選，並寫出原因。
- **金額只用後端回傳的**：改選就重新呼叫 `preview_member_merge`，前端不加總（每個人要付、要收的金額 2026-12-31 起見第 14 節）。只有較新的預覽能改畫面，預覽還沒回來時不能按合併（`src/lib/utils/merge-session.ts`）。
- **「已經結清又出現差額」**（2026-12-31 起改用結算頁的金額，見第 14 節）：每種幣別都是 0，或混用幣別時換成台幣合計約為 0，才算已結清。換算只用來判斷，不顯示。
- **`PREVIEW_OUTDATED`**：丟掉舊金額、重新預覽，只保留使用者親手選過、而且那筆帳還在的選擇，再等他按一次。
- **合併請求不自動重送**：復原後版本值會回到合併前，舊請求再送一次會再合併一次。一次預覽合併成功後就不能再用，要合併得重新預覽。結果不明時由使用者自己再按，後端回 `already_done` 就算成功，也不會再推播。
- **復原**：從成員卡片操作，依 `can_undo` 決定顯示「復原合併」或原本的說明。結果會列出改過而沒動的帳，以及已刪除的筆數。
- **退回**：revert 這張單的網站即可，資料庫不用動。已合併的帳維持合併，舊畫面不能復原它們，所以先復原不想留下的，再 revert。

## 14. 後續變更：SHARE-MERGE-1（2026-12-31，合併預覽的金額，沒有新的 migration）

- **「原本／之後」是結算頁真正請每個人付或收的金額**，不再是精確淨額。`previewMemberMergeAction` 讀整本帳，照合併的規則改好（`src/lib/utils/merge-amounts.ts`），前後各跑一次結算頁的 `buildSettlementView`。重複分攤的份額仍然只用 `preview_member_merge` 回傳的。
- **不變**：要付或要收、還剩多少、付出和收到的待確認金額，畫面上寫的全都相同才算。外幣換成台幣；沒有匯率時和結算頁一樣顯示到分，並放同一段警告，見第 15 節。
- **讀的是同一本帳**：讀帳前後各問一次版本，不同就重來，最多三次。`nets` 不再使用。
- **匯率**：版本不含匯率，所以合併時把預覽用的匯率帶回，和現在不同就回 `PREVIEW_OUTDATED`。比對和合併之間有極短的空窗，要改資料庫才關得掉。
- **沒有人能處理的「自己還自己」**：收款人和記帳的人都已刪除帳號（或是臨時成員）時，不再說它還沒確認，歸到「已處理」。讀不到的人當成還能處理。

## 15. 後續變更：SHARE-PENDING-RATE-1（2026-12-31，缺匯率時的待確認還款和合併，沒有新的 migration）

- **缺匯率**：匯率是空的、0、不是數字，而且帳本有外幣帳。待確認的外幣還款也算；被拒絕的、自己還自己的不算（`needsRate`）。這裡只是保險，資料庫已經讓這種帳本幾乎不會出現：
  - 外幣和匯率要一起有或一起沒有：`currency_rate_pair`（0019）；匯率要大於 0（0001）。
  - 沒設外幣的帳本不能記外幣帳：記帳、改帳、還款都會檢查幣別（0029 的 80、166、472 行）。已經設了外幣又有帳的，不能再換掉或拿掉（0022 的 18-21 行）。
- **畫面**：放原本的警告，外幣照舊一比一算；但等確認的錢寫原幣，例如「付出的 ¥1,000 等確認」。多種幣別寫成「NT$200＋¥1,000」。
- **合併**：預覽可以看，不能按；後端回 `RATE_MISSING`。請求沒帶匯率（上一版的網頁）而帳本有外幣帳時回 `OLD_PAGE`，重新整理後就能合併；沒有外幣帳的照舊。
- **`PREVIEW_OUTDATED`** 的說明改成「帳目或匯率剛剛有人改過」。
- **已知限制**：已安裝的 iPhone App，結算那一行由後端寫，是對的；展開後的卡片要等下次更新才會寫原幣。
