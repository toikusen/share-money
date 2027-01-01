# SHARE-IOS-2C：iPhone App 的外殼、帳本頁、記一筆

狀態：審查後的定案。程式在 `ios-app/`，接 2A 的讀寫入口（`/api/app`、`/api/write`）和 2B 的推播識別碼。

## 做法

- **自己的套件和打包。** `ios-app/` 有自己的 `package.json`、`vite.config.ts`、`index.html`。React、Tailwind、TypeScript 用上一層的，Capacitor 和 Vite 只裝在 `ios-app/`。`src/app` 不在 App 裡，也不在打包時調換。App 載入的是包在裡面的檔案，不用 `server.url`。
- **元件用網站的，五個模組換替身**（`ios-app/src/stand-ins/`）：`next/link`、`next/navigation`、`next/image`、`@/lib/app-update`、`@/lib/site-fetch`。
- **網站只抽出共用的部分，畫面和行為不變**：送出請求的 `siteFetch`、結算結果 `SettlementResult`、一行結算文字 `SettlementLineText`；`ExpenseList` 多了 `keepRepayments`、`MyTransfer` 多了 `confirm`，網站不傳。
- **存完重新查資料。** 網站問「能不能重新整理」是問版本號；App 的替身在這一步就把資料查回來，拿到才算「可以」。所以網站原本的「已經記到了，但畫面還沒更新」、再試、回到前景補查，全部照用。
- **登入只有一個地方管**（`session.ts`）：存 Keychain（只限這台手機、解鎖過才讀得到），要 token 的都問它，同時要換新時共用同一次。等 token 的時候登入換了人，那個請求拿到的是「要登入」，不會拿到新的人的 token。
- **還沒通知伺服器的登出是一份清單**，也在 Keychain。同時間只通知一輪，途中加進來的接著處理；每一筆各自成功才拿掉。清單上有的登入一律當成已登出，就算 Keychain 裡還刪不掉。
- **推播歸屬**（`device.ts`）：要先向 Apple 註冊才拿得到識別碼，拿到才能告訴伺服器，所以伺服器回答之前手機已經註冊了。伺服器拒絕或沒有回答時取消註冊；同一次登入再存一次失敗時才保留原本的。**剩下的空檔**：前一個人的登出還沒通知到伺服器時，從註冊到伺服器回答的這段時間（每次重試也有一次），給前一個人的通知還是可能送到；App 沒開或在背景時 iOS 會直接顯示。App 自己不處理這些通知。
- **點通知**（`taps.ts`）：App 關著時點通知，點擊會比登入資料早到，先留著；登入讀好、而且伺服器確認過這支手機屬於這次登入才打開。「確認過」包括上次開 App 時確認的，所以離線也能打開。被拒絕、沒開通知權限、登出、換人、使用者已經去了別的畫面、或等了超過 15 秒，就丟掉。正在填東西或有視窗開著時不跳走，下方出現「打開」（見 [3D 第一段](SHARE-IOS-3D-1-notices.md)）。
- **原生部分是一個自己的外掛**（`ShellPlugin.swift`）：導覽列、Keychain、推播、Google 登入。網站的彈出視窗在 App 裡是整頁，標題和「取消」搬到原生導覽列。從左緣滑回上一頁也是自己接的：WebKit 內建的手勢遇到只差 `#` 的網址，會把頁面滑走卻不返回（iOS 27.0 模擬器實測）。
- **帳本清單按年份分段，和網站是同一個元件**（`TripList`、`TripDates`，規則在 `src/lib/utils/trip-dates.ts`）。帳本名稱長到原生導覽列放不下時，帳本頁最上面會再完整寫一次。
- **試用版和正式版是兩份打包**：Debug 放 `dist/trial`、用 `Info-Trial.plist`（本機網路例外只在這裡）；Release 放 `dist/release`、用 `Info.plist`。位址不對就不打包：試用版只收 `localhost`、`.local` 和私人網段（10、172.16～172.31、192.168），正式版只收 https。試用版沒有推播權限，所以不顯示通知那一塊。

## 失敗時怎麼辦

測試名稱：`browser` 是 `ios-app/test/browser.mjs`（WebKit、真的 Postgres 和網站），`session`、`device`、`taps`、`address` 是同資料夾的 vitest，`release` 是 `test/release.mjs`。

| 狀況 | 處理 | 測試 |
|---|---|---|
| 一打開就沒有網路 | 有上次存的資料就顯示那份，只能看（[SHARE-IOS-3D-3-offline.md](SHARE-IOS-3D-3-offline.md)）；沒有就說「現在連不上，還沒有載入」加「再試一次」，不是白畫面 | browser「without a connection from the start」 |
| 送出後沒有回答 | 沿用網站「不確定有沒有存到」；內容和編號留在手機，App 被關掉再打開也在，再送是同一筆 | browser「no answer, the app is ended, sent again」 |
| 存到了，但查不回資料 | 說已經記到、畫面還沒更新，之後自己補查 | browser「saved, but the page cannot be loaded」 |
| 存檔前發出的查詢比較晚回來 | 只用最新一次查詢的資料，舊的等它 | browser「data from before saving…」 |
| 怪回應：不是 JSON、缺欄位、不是我的資料 | 當成沒查到，不顯示、不猜 | `load()` 逐項檢查；沒有單獨的測試 |
| token 到期 | 先換新再送，使用者看不到 | browser「a token that runs out…」 |
| 換新遇到 500、逾時、怪回應 | 不算登出；這次沒送出，照實說，可以再送 | session「that cannot…」一組、browser「no new token to be had」 |
| 登入真的失效 | 留住畫面和打到一半的內容，蓋上登入頁；手機取消註冊推播；同一個人登回來繼續 | browser「the login ends while typing」、session「ends the login」 |
| 幾個地方同時要換 token | 共用同一次換新 | session「renewed once for everybody」 |
| 換新的途中登出 | 晚到的 token 不會變回登入，只用來結束那次登入 | session「renewed after signing out」、「signing out while the token is being renewed」 |
| 等 token 的途中換了人 | 當成要登入，不送出；被拒後要再拿一次時也一樣 | session「of somebody who signed in meanwhile」、browser「a request of the one before」 |
| 換新只收到標頭，內容一直沒來 | 內容也算進 10 秒；之後可以再換 | session「whose answer begins but never ends」 |
| 登出時沒有網路 | 手機上一定登出；記著還沒通知伺服器，下一個人登入前先補 | session「without a connection signs out here」 |
| 好幾個人都離線登出 | 每一筆都留著；一筆失敗不擋別筆，晚到的回答只拿掉自己那一筆 | session「two people without a connection」「a late answer about one」 |
| 登出清單的內容壞了，或是舊格式 | 壞的當成沒有，舊的單一筆讀得進來 | session「a damaged list」「reads the one login」 |
| 登出時 Keychain 刪不掉登入 | 清單上留著這筆，重開還是登出，之後再刪 | session「does not let go of the login」 |
| 登出時清單寫不進 Keychain | 直接用記憶體裡的登入通知伺服器；如果這時也沒有網路，App 關掉後就不會再通知 | session「does not take the list」 |
| App 關著時點通知 | 見上面「點通知」 | taps、browser「a tap on a notice that started the app」 |
| 換人登入 | 清掉頁面、圖片，前一個人的內容不出現 | browser「somebody else on the same phone」 |
| 換人後存推播識別碼失敗 | 取消向 Apple 註冊，5 秒、15 秒、1 分、5 分鐘再試，直到成功或登出；這段時間到的通知不處理 | device「after somebody else signed in」 |
| 伺服器說不用再試（新的登入已經接手、格式不對） | 停止並取消註冊 | device「is not asked for again」 |
| Keychain 讀不到（手機還沒解鎖） | 說讀不到、可再試；不當成登出 | session「a Keychain that cannot be read」 |
| Keychain 只有半份登入 | 當成沒有登入 | session「half a login」兩項 |
| 伺服器沒有這個動作（App 太舊） | 說沒有送出、請更新 App | 沒有單獨的測試 |
| 帳本刪掉了或被移出 | 顯示伺服器的說法和「回到帳本清單」 | 沒有單獨的測試 |
| 匯率沒設，算不出結算 | 沿用網站的說法，不當成 0 或已結清 | 網站的 `settlement` 測試 |
| 正式版混進試用的東西 | 不交 | release |

## 這一段沒有

- 還款的新增、確認、刪除：帳本頁只能看，刪除還款的按鈕在 App 不出現。
- 即時同步和下拉更新：回到前景時會重新查。
- 離線看帳、其餘畫面、邀請連結開 App、Apple 登入。
