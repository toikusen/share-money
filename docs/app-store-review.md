# 給 App Review 的備註

貼到版本頁的 App Review Information → Notes（上限 4000 bytes）。帳號和密碼由 owner 填在 Sign-in required，不寫進這裡。第二個帳號不用給審查員。

```
ShareMoney records shared expenses and works out who owes whom. It does not move money, hold funds, or connect to any bank or payment service. People settle up outside the app.

SIGN IN
On the first screen tap "用信箱登入" (sign in with email), then enter the demo account above. It is an ordinary account with no special treatment in the app. You can also use "使用 Apple 登入" with your own Apple ID.
New accounts are made with Apple or Google. Email sign-in is only for accounts that already exist.
The demo account shares the ledger "宜蘭兩天一夜" with a second, fictional member who has written titles and notes. All names and expenses are made up.

WHAT THE APP HAS
- Native navigation bar, swipe back from the left edge, pull to refresh, and the iOS share sheet
- Sign in with Apple
- System notifications (Settings in the app > 開啟通知)
- Invitation links that open in the app
- Offline viewing: the ledger list and the ledgers opened recently can be read without a network, for up to 7 days
- A short vibration after an expense is recorded

USER-GENERATED CONTENT (GUIDELINE 1.2)
Ledgers are private. Only people who were given the invitation link can join. There is no public feed, search, chat, or photo upload in the app.

1. Filter. Open the ledger, add an expense, and use this title: bullshit
   Saving is refused and a message asks for other words. The same check covers names, ledger titles and notes.
2. Report. Open an expense recorded by the other member, tap "檢舉這筆費用", then "送出檢舉". The text is hidden from you at once. We handle reports within 24 hours and can remove the content or suspend the account.
3. Block. In the ledger open "成員", tap the other member, tap "封鎖這位成員", then "確定封鎖". Their name, titles and notes are hidden from you. Amounts stay, so the balance stays correct. To undo: 設定 > 已封鎖的人.
4. Contact. "聯絡我們" is on the sign-in screen and at the bottom of 設定. It opens https://sharemoney.cc/contact

ACCOUNT DELETION
設定 > 刪除帳號. This really deletes the account. Please try it last, or with an account made with your own Apple ID, because the demo account cannot sign in afterwards.
For accounts that used Sign in with Apple, we also revoke the Apple token.
```

## 中文對照（給 owner 看）

- **這是什麼**：記共同花費、算誰欠誰。不轉帳、不保管錢、不連銀行。
- **登入**：第一個畫面按「用信箱登入」，填上面的帳號；也可以用審查員自己的 Apple 帳號。新帳號只能用 Apple 或 Google 建。示範帳號是普通帳號，App 沒有特別對待它。
- **App 有的功能**：原生導覽列、左緣返回、下拉更新、分享選單、Apple 登入、系統通知、邀請連結直接開 App、沒網路時看最近打開的帳本（最多 7 天）、記好一筆會震動。
- **使用者內容四項**：
  1. 過濾：記一筆，名稱填 `bullshit`，會存不進去。
  2. 檢舉：打開對方記的費用 →「檢舉這筆費用」→「送出檢舉」，馬上對自己收起來，24 小時內處理。
  3. 封鎖：「成員」→ 點對方 →「封鎖這位成員」→「確定封鎖」。金額不變，可以到設定解除。
  4. 聯絡：登入畫面和設定最下面的「聯絡我們」。
- **刪除帳號**：真的會刪，請審查員最後再試。

「24 小時內」含假日（`REPORTS_WITHIN`），送審期間要真的有人看檢舉。

## 審查帳號怎麼建、怎麼重建

`scripts/review-accounts.mjs` 建兩個帳號和一本共用的帳。

**每次審查後要重來，照這個順序：**

1. 在 App 用審查帳號登入，設定 → 刪除帳號。審查員已經刪掉的話，這步跳過。
2. 再用第二個帳號登入，一樣刪除。
3. 換新密碼，重跑腳本。帳號和帳本都會是全新的。

不先刪就重跑，只會換密碼、補上被刪掉的帳號，和做完上次中斷的部分。審查員刪掉的費用不會回來，封鎖和檢舉也不會解除，腳本還是會印 Ready，下一位審查員一進去就會看到收起來的內容。

- 一定要用 `--target` 說明連到哪裡。不是這台 Mac 或區網的話，還要加 `--real-site <網域>`，而且要和網址一樣，否則不會連線。
- 金鑰和密碼只從環境變數讀，不會印出來。
- 只會改它自己建的帳號。信箱已經有別人在用，或兩個信箱填成同一個，就停下來，什麼都不改。
- 對方的帳號只用來寫內容，不給審查員。

本機試用環境（先在 `ios-app` 跑 `npm run trial`；試用環境所有人共用一組密碼）：

```sh
read -rs P   # npm run trial 印出來的密碼
SUPABASE_ANON_KEY=trial SUPABASE_SERVICE_ROLE_KEY="$(cat ios-app/.trial/service-key)" REVIEW_PASSWORD="$P" FRIEND_PASSWORD="$P" \
  node scripts/review-accounts.mjs --target http://localhost:54377 \
  --reviewer review@trial.test --friend review-friend@trial.test
```

正式站由 owner 決定什麼時候跑，把 `--target` 換成 Supabase 的網址，再加 `--real-site`。密碼用密碼管理程式產生 20 個字以上，填到 App Store Connect。

## 正式站：登出後舊憑證要失效（寫好，還沒執行）

登入那版上線後做一次，用審查帳號，不要用真人的帳號。憑證不要貼給任何人。指令把密碼和憑證留在變數裡，不會印出來。

```sh
AUTH=…   # wrangler.toml 的 NEXT_PUBLIC_SUPABASE_URL
KEY=…    # wrangler.toml 的 NEXT_PUBLIC_SUPABASE_ANON_KEY
read -r EMAIL; read -rs PASSWORD
TOKEN=$(jq -n --arg e "$EMAIL" --arg p "$PASSWORD" '{email:$e,password:$p}' |
  curl -s "$AUTH/auth/v1/token?grant_type=password" -H "apikey: $KEY" -H 'content-type: application/json' -d @- | jq -r .access_token)
trips() { curl -s -o /dev/null -w '%{http_code}\n' https://sharemoney.cc/api/app/trips -H "authorization: Bearer $TOKEN"; }
trips   # 要 200
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$AUTH/auth/v1/logout?scope=local" -H "apikey: $KEY" -H "authorization: Bearer $TOKEN"   # 要 204
trips   # 要 401
unset PASSWORD TOKEN
```

第一次不是 200 就不算驗過：先查登入為什麼失敗。最後一次還是 200，就是登出沒有讓舊憑證失效，先不要送審。
