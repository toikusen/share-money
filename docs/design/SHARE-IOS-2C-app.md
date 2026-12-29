# SHARE-IOS-2C：iPhone App 的外殼、帳本頁、記一筆

狀態：審查後的定案。程式在 `ios-app/`，接 2A 的讀寫入口（`/api/app`、`/api/write`）和 2B 的推播識別碼。

## 做法

- **自己的套件和打包。** `ios-app/` 有自己的 `package.json`、`vite.config.ts`、`index.html`。React、Tailwind、TypeScript 用上一層的，Capacitor 和 Vite 只裝在 `ios-app/`。`src/app` 不在 App 裡，也不在打包時調換。App 載入的是包在裡面的檔案，不用 `server.url`。
- **元件用網站的，五個模組換替身**（`ios-app/src/stand-ins/`）：`next/link`、`next/navigation`、`next/image`、`@/lib/app-update`、`@/lib/site-fetch`。
- **網站只抽出共用的部分，畫面和行為不變**：送出請求的 `siteFetch`、結算結果 `SettlementResult`、一行結算文字 `SettlementLineText`；`ExpenseList` 多了 `keepRepayments`、`MyTransfer` 多了 `confirm`，網站不傳。
- **存完重新查資料。** 網站問「能不能重新整理」是問版本號；App 的替身在這一步就把資料查回來，拿到才算「可以」。所以網站原本的「已經記到了，但畫面還沒更新」、再試、回到前景補查，全部照用。
- **登入只有一個地方管**（`session.ts`）：存 Keychain（只限這台手機、解鎖過才讀得到），要 token 的都問它，同時要換新時共用同一次。
- **推播歸屬**（`device.ts`）：伺服器回答「這台是這次登入的」之前，手機不向 Apple 註冊；同一次登入再存一次失敗時才保留原本的。
- **原生部分是一個自己的外掛**（`ShellPlugin.swift`）：導覽列、Keychain、推播、Google 登入。網站的彈出視窗在 App 裡是整頁，標題和「取消」搬到原生導覽列。從左緣滑回上一頁也是自己接的：WebKit 內建的手勢遇到只差 `#` 的網址，會把頁面滑走卻不返回（iOS 27.0 模擬器實測）。
- **試用版和正式版是兩份打包**：Debug 放 `dist/trial`、用 `Info-Trial.plist`（本機網路例外只在這裡）；Release 放 `dist/release`、用 `Info.plist`。位址不對就不打包：試用版只收本機位址，正式版只收 https。

## 失敗時怎麼辦

測試名稱：`browser` 是 `ios-app/test/browser.mjs`（WebKit、真的 Postgres 和網站），`session`、`device` 是同資料夾的 vitest，`release` 是 `test/release.mjs`。

| 狀況 | 處理 | 測試 |
|---|---|---|
| 一打開就沒有網路 | 說「現在連不上，還沒有載入」加「再試一次」，不是白畫面 | browser「without a connection from the start」 |
| 送出後沒有回答 | 沿用網站「不確定有沒有存到」；內容和編號留在手機，App 被關掉再打開也在，再送是同一筆 | browser「no answer, the app is ended, sent again」 |
| 存到了，但查不回資料 | 說已經記到、畫面還沒更新，之後自己補查 | browser「saved, but the page cannot be loaded」 |
| 存檔前發出的查詢比較晚回來 | 只用最新一次查詢的資料，舊的等它 | browser「data from before saving…」 |
| 怪回應：不是 JSON、缺欄位、不是我的資料 | 當成沒查到，不顯示、不猜 | `load()` 逐項檢查；沒有單獨的測試 |
| token 到期 | 先換新再送，使用者看不到 | browser「a token that runs out…」 |
| 換新遇到 500、逾時、怪回應 | 不算登出；這次沒送出，照實說，可以再送 | session「that cannot…」一組、browser「no new token to be had」 |
| 登入真的失效 | 留住畫面和打到一半的內容，蓋上登入頁；手機取消註冊推播；同一個人登回來繼續 | browser「the login ends while typing」、session「ends the login」 |
| 幾個地方同時要換 token | 共用同一次換新 | session「renewed once for everybody」 |
| 換新的途中登出 | 晚到的 token 不採用 | session「renewed after signing out」 |
| 登出時沒有網路 | 手機上一定登出；記著還沒通知伺服器，下一個人登入前先補 | session「without a connection signs out here」 |
| 換人登入 | 清掉頁面、圖片，前一個人的內容不出現 | browser「somebody else on the same phone」 |
| 換人後存推播識別碼失敗 | 取消向 Apple 註冊，5 秒、15 秒、1 分、5 分鐘再試，直到成功或登出；這段時間到的通知不處理 | device「after somebody else signed in」 |
| 伺服器說不用再試（新的登入已經接手、格式不對） | 停止並取消註冊 | device「is not asked for again」 |
| Keychain 讀不到（手機還沒解鎖） | 說讀不到、可再試；不當成登出 | session「a Keychain that cannot be read」 |
| Keychain 只有半份登入 | 當成沒有登入 | session「half a login is none」 |
| 伺服器沒有這個動作（App 太舊） | 說沒有送出、請更新 App | 沒有單獨的測試 |
| 帳本刪掉了或被移出 | 顯示伺服器的說法和「回到帳本清單」 | 沒有單獨的測試 |
| 匯率沒設，算不出結算 | 沿用網站的說法，不當成 0 或已結清 | 網站的 `settlement` 測試 |
| 正式版混進試用的東西 | 不交 | release |

## 這一段沒有

- 還款的新增、確認、刪除：帳本頁只能看，刪除還款的按鈕在 App 不出現。
- 即時同步和下拉更新：回到前景時會重新查。
- 離線看帳、其餘畫面、邀請連結開 App、Apple 登入。
