# SHARE-IOS-3A：iPhone App 其餘畫面

狀態：第 0 步審查後的做法。接在 `SHARE-IOS-2C-app.md` 後面，那份的規則照用。分兩個 PR：

1. 結算、活動紀錄、待確認還款、新帳本、加入、認領、連結失效、設定（含刪除帳號），和不適用的提示。
2. 帳本頁上的「帳本設定」和「成員」（含邀請連結）。

## 做法

- **一張路由表**（`ios-app/src/routes.ts`）：每個畫面的網址、資料從哪裡來、返回到哪裡、怎樣的回應才算完整。連結、通知、標題和讀資料都看這張表；不在表裡的網址才開網站。
- **結算和帳本頁用同一份回應**（`/api/app/trips/<id>` 已經有 `settlement.view`），兩頁不會顯示不同時間的金額。
- **頁面的主體抽成共用元件**，網站和 App 用同一個：`BalanceBody`、`ActivityTimeline`。網站的畫面不變。
- **帳本設定和成員**各是一頁，從帳本頁進去，元件是網站的 `TripSettingsForms`、`TripMembers`、`MemberSheet`。資料各有一個端點（`/api/app/trips/<id>/settings`、`/members`），只給成員；邀請連結只在 `members` 裡，不和帳目一起回傳。能做什麼由資料庫決定，畫面只決定要不要列出來。
- **連結用分享選單送出**（原生 `share`）。打不開時把連結顯示出來讓人自己複製。
- **收款帳戶**：App 的端點不查，`RecipientAccountNote` 在 App 的打包裡換成空的替身，`test:release` 會檢查打包裡沒有這些字。
- **送出任何寫入之後，丟掉其他頁的舊資料**（`forgetOtherPages`），結果不明也一樣。不然剛付過款，回到舊的結算頁又看到「記錄我已付款」，再按會是另一筆。
- **加入和認領**：網站的動作用 `redirect()` 結束，App 不能直接呼叫。核心抽成 `joinLedgerAction`、`claimMemberAction`，回傳 `{ tripId }` 或錯誤代碼；網站的動作照舊導頁。入口是帳本清單的「貼上邀請連結」，只收自己網站的 `/join/`、`/claim/`；點連結直接開 App 見 [3D](SHARE-IOS-3D-2-invite-links.md)。貼過的連結留到成功為止，登入自己失效也在，重新登入後接著用；自己按登出就清掉，下一個人看不到。還在等回答就離開那一頁或換了人，回答到了不換頁、不動連結。
- **認領連結只能用一次**：送出前記下畫面上的帳本、成員名字和伺服器讀這條連結的時間，三個來自同一次回應。沒收到回答時，再問一次會附上這三個，伺服器從呼叫者看得到的操作紀錄找自己在那之後的接手（留 1 分鐘給時鐘誤差）；沒有合法的時間就不找，以前同名的舊帳本不會被打開。帳本在這中間改了名字就找不到，會說連結失效。
- **刪除帳號**：請求真的送出那一刻才在手機記下「這個人送過刪除」；沒有 token 而沒送出，就說帳號沒有刪除。之後在設定頁讀到帳號還在，就清掉這個記號。之後登入被拒，說「帳號可能已經刪除」，不叫人用同一個帳號再登入（那會建立新的空帳號）。成功後清掉這支手機的登入和沒送完的內容；沒收到回答而登入又失效時也清。下一次登入後就不再提。
- **「請重新整理」**：文字來自網站和伺服器共用的程式，網站測試也釘住。只在 App 顯示時換字（`ios-app/src/stand-ins/words.ts`，經過 `TroubleNote`），網站不動。

## 失敗時怎麼辦

| 狀況 | 處理 | 測試 |
|---|---|---|
| 登記還款沒有回答，再按一次 | 同一個編號，只有一筆 | browser「a repayment without an answer」 |
| 付款後回到先前看過的頁 | 舊資料已丟掉，重新查；查不到就說連不上 | browser「a repayment is confirmed once」 |
| 算不出結算 | 說算不出來、不代表結清，不顯示付款按鈕 | `app-login`「an amount that cannot be read」（端點） |
| 不是成員讀活動紀錄 | 404 | `app-login`「nothing for somebody who is not in the ledger」 |
| token 失效、Auth 沒有回答 | 401、503，不看 cookie | `app-login`「refused」「Auth does not answer」 |
| 活動紀錄、待確認還款查詢失敗 | 500，不當成「沒有紀錄」 | `app-login`「cannot be read」 |
| 認領成功但沒收到回答，再按一次 | 伺服器會說連結無效；要先看是不是已經在帳本裡，不直接說失效 | browser「a link of one member」、`app-login`「a link used without an answer」 |
| 讀邀請時連不上 | 和「連結無效」分開說 | browser「an invite link」、`app-login`「a link that is none」 |
| 匯率網站很慢 | 短時限，逾時就空白讓人自己填 | `app-login`「the rates, or none」 |
| 刪除帳號沒有回答 | 見上面「刪除帳號」 | browser「deleted without an answer」 |
| 刪除帳號做到一半（資料已匿名、登入還在） | 設定端點回 `deleted`，畫面只給「再按一次」刪完 | browser「deleted halfway」、`app-login`「deleted halfway」 |
| 建立新帳本沒有回答，再按一次 | 同一個編號，只有一本 | browser「a new ledger without an answer」 |
| 加入沒有回答，再按一次 | 伺服器說已經在裡面，直接打開 | browser「an invite link」 |
| 存照片時按左上角 | 不關 | browser「the settings」 |
| 產生專屬連結沒有回答 | 新連結可能已經讓舊的失效：不顯示任何連結，要先按「重新載入」查現況才能再產生；那位已經不在就不給產生。網站照舊 | browser「a link of one member without an answer」 |
| 合併、復原合併沒有回答 | 不自動重送、不說完成。自己再按一次：合併由伺服器認出已經做過，復原說「已經復原過了」 | browser「merged and undone without an answer」、`app-login`「without an answer of the database」 |
| 刪帳本沒有回答 | 不自動重送、不說完成；重新載入後說找不到這本帳本 | browser「a ledger is deleted without an answer」 |
| 改匯率時別人先改了 | 和網站一樣：說現在是多少，再按一次才蓋過去 | browser「the ledger itself」 |
| 查不到誰接手過誰 | 端點回錯誤，不然接手過的人看起來像沒接過 | `app-login`「a part that is missing」 |
| 少了 `setting_versions` | 端點回錯誤，不給一張存不了的表單 | `app-login`「no versions」 |
