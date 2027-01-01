# App Store Connect「App Privacy」要怎麼填

2027-01-01 對照程式和 Apple 現行文件寫成。程式改了收集的資料，這張表、`/privacy`、`PrivacyInfo.xcprivacy` 要一起改。

依據：[App privacy details](https://developer.apple.com/app-store/app-privacy-details/)。Apple 的「收集」是指資料離開手機，而且留得比處理那次請求久；第三方元件收的也要申報。

## 要勾的

全部都「連到本人」，全部都「沒有用來追蹤」。

| App Store Connect 的項目 | 誰收 | 是什麼 | 用途 | 程式 |
|---|---|---|---|---|
| Name | 我們、Google 元件 | 顯示名稱；Google 或 Apple 給的姓名 | App Functionality | `supabase/migrations/0039`（`handle_new_user`）、`ShellPlugin.swift`（`requestedScopes`） |
| Email Address | 我們、Google 元件 | 登入的信箱，含 Apple 的轉寄信箱 | App Functionality | Supabase Auth |
| Phone Number | Google 元件 | Google 的清單有寫；我們拿不到 | App Functionality | GoogleSignIn 10.1.0 的清單 |
| Other Financial Info | 我們 | 誰付了多少、誰欠誰多少 | App Functionality | `expenses`、`expense_splits` |
| Coarse Location | Google 元件 | Google 的清單有寫；我們不取位置 | App Functionality | 同上 |
| Other User Content | 我們 | 帳本和費用名稱、備註、檢舉時留下的文字 | App Functionality | `trips`、`expenses`、0039 |
| User ID | 我們、Google 元件 | 帳號編號、Apple 的使用者代碼 | App Functionality、Analytics（Google） | `profiles`、0038 |
| Device ID | 我們、Google 元件 | 推播的裝置代碼；Google 自己的裝置編號 | App Functionality（我們）、Analytics（Google） | 0037 `device_tokens` |
| Other Usage Data | Google 元件 | Google 的清單有寫 | Analytics | GoogleSignIn 的清單 |
| Other Data Types | Google 元件 | Google 的清單有寫 | App Functionality、Analytics | GoogleSignIn 的清單 |

「Analytics」只因為 Google 登入元件這樣宣告。我們沒有裝分析工具。

## 判斷過的幾項

- **Other Financial Info 要勾。** Apple 的例子直接寫了 debts（債務），這本來就是 App 記的東西。
- **Payment Info 不勾。** App 不顯示、也不能填收款帳戶；`ios-app/test/release.mjs` 會檢查。網站有，但這張表只管 App。
- **Photos or Videos 不勾（推論）。** App 裡不能選照片，也不顯示照片。用 Google 登入時，Supabase 會存 Google 頭像的網址。Apple 沒有直接寫這種情況；審查員問起，或想保守一點，就勾 App Functionality。
- **Customer Support 不勾。** 聯絡我們是開網站和寄信，不在 App 裡收。
- **Crash Data 不勾。** 沒有裝當機回報；Apple 自己收的不用申報。
- **IP 位址。** Supabase Auth 可能在登入紀錄裡存 IP（推論，後台沒看）。我們沒有拿它推算位置，只屬於登入安全，已包含在 User ID 和 Device ID。

## 沒有放進 App 的外部服務

| 服務 | 做什麼 | 要不要另外申報 |
|---|---|---|
| Supabase | 資料庫、登入 | 不用另列，它保管的就是上表「我們」那些 |
| Cloudflare | 網站主機 | 同上 |
| Apple | 推播、Apple 登入 | Apple 自己收的不用申報 |
| tw.rter.info（匯率） | 由伺服器去抓，不帶任何使用者資料 | 不用 |
| Google AdSense | 網站也還沒載入，App 沒有 | 不用 |

## PrivacyInfo.xcprivacy

- 位置：`ios-app/ios/App/App/PrivacyInfo.xcprivacy`，已加進專案的 Resources，打包後要在 `App.app` 最外層。
- 只寫**我們自己**收的六種；[Apple 說](https://developer.apple.com/documentation/bundleresources/describing-data-use-in-privacy-manifests)元件收的由元件自己的清單寫。GoogleSignIn 10.1.0 有自己的清單。
- 要給理由的介面只有一種：`UserDefaults`（`ShellPlugin.swift`，記「裝過了」）。理由 [CA92.1](https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacyaccessedapitypes/nsprivacyaccessedapitype)：只讀寫 App 自己的資料。
- `ios-app/test/privacy.test.ts` 會在 Swift 用到其他要理由的介面時失敗。它不看第三方元件。
- 送審前在 Xcode 的 Archive 上按右鍵 → **Generate Privacy Report**，和上表對一次。

## 公開網址

- Privacy Policy：`https://sharemoney.cc/privacy`
- Privacy Choices（選填）：`https://sharemoney.cc/privacy#account-deletion`
