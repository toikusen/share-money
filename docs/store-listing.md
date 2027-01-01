# Store Listing — ShareMoney

上架用素材與表單答案。上半部是 Play Store，App Store 的欄位和文案在最後一節。

## 基本資訊

| 欄位 | 值 |
|---|---|
| App 名稱（30 字內） | ShareMoney 分帳 |
| 簡短說明（80 字內） | 旅遊、聚餐、社團、合租都能用的分帳神器：記帳、分帳、結算一次搞定，即時同步、推播提醒。 |
| 類別 | 財經 |
| 隱私政策 URL | https://sharemoney.cc/privacy |
| 帳號刪除 URL（Play 必填） | https://sharemoney.cc/privacy#account-deletion |
| 聯絡 email | tuyucheng0407@gmail.com（和網站 `/contact` 相同，來源 `src/lib/site.ts`） |

## 完整說明（4000 字內）

```
一起出遊、週五聚餐、社團活動、和室友分攤水電——誰付了錢、誰還沒還，事後算起來總是一團亂？
ShareMoney 讓分帳變簡單：

📒 一件事一本帳
旅遊、聚餐、社團活動、公司活動、日常合租，各自開一本帳本，邀請成員，所有費用集中在一起。
選好帳本類型，日期與外幣欄位會自動帶上適合的預設值，也可以隨時自己改。

💸 彈性分帳
每筆費用可指定付款人與分攤成員，金額不平均也能各自輸入。
需要時開啟外幣記帳，自動帶入即時匯率換算台幣。

📊 一鍵結算
自動計算每個人該收該付的金額，用最少的轉帳次數結清。

🔔 即時同步與推播
成員新增費用立即同步，重要變動推播提醒。

🔒 資料安全
用 Google 帳號登入，iPhone 也可以用 Apple 登入。資料加密傳輸，可隨時刪除帳號。
```

## Data safety form（Google Play）

| 問題 | 答案 |
|---|---|
| 是否蒐集或分享使用者資料 | 蒐集，不分享 |
| 個人資訊 | Email、姓名（Google 登入）— 帳號管理必要，非廣告用途 |
| 財務資訊 | 「使用者付款資訊」不蒐集；費用紀錄屬使用者自行輸入內容 → 申報為「其他使用者產生內容」 |
| App 活動 | 我們不蒐集（無 analytics SDK）；Google AdSense 會蒐集 app 內互動用於放送廣告 → 需申報 |
| 裝置識別碼 | 我們不蒐集；Google AdSense 會蒐集廣告識別碼 → 需申報（用途：廣告或行銷） |
| 位置 | 不蒐集 |
| 資料加密傳輸 | 是（HTTPS） |
| 使用者可要求刪除資料 | 是（app 內設定 → 刪除帳號；或帳號刪除 URL） |

## 截圖需求

Play Store：手機截圖至少 2 張（16:9 或 9:16，最短邊 ≥ 320px、最長邊 ≤ 3840px）。

建議畫面（皆用示範資料，避免真實 email／姓名入鏡）：

1. 帳本列表（多種類型的帳本卡片）
2. 帳本明細 — 費用列表
3. 新增費用（分帳成員選擇）
4. 結算頁（誰付誰多少）
5. 紀錄

✅ 已重拍（2026-07-22，去旅遊化），檔案在 `docs/store-assets/`：

| 檔案 | 內容 | 尺寸 |
|---|---|---|
| `screenshot-1-ledgers.png` | 帳本列表（社團／合租／聚餐／旅遊混合） | 1080×2400 |
| `screenshot-2-new-ledger.png` | 新帳本設定頁（六種帳本類型＋日期／外幣預設） | 1080×2400 |
| `screenshot-3-ledger-detail.png` | 帳本明細（室友公費，純台幣） | 1080×2400 |
| `screenshot-4-balance.png` | 結算頁（建議轉帳） | 1080×2400 |
| `screenshot-5-add-expense.png` | 記一筆（均攤） | 1080×2400 |
| `screenshot-6-travel-detail.png` | 旅遊帳本明細＋每日支出圖＋外幣 | 1080×2400 |
| `feature-graphic.png` | 主題圖片（原始檔 `feature-graphic.html`，Chrome 1024×500 DPR1 截圖重產） | 1024×500 |

截圖用的示範資料（王小明／林小華／張小美；東京五日遊、週五燒肉聚餐、室友公費、攝影社迎新）
存在正式 Supabase，帳號為 `demo-*@sharemoney.demo`（見 twa-android.md）。

另需：
- 應用程式圖示 512×512 PNG（已有 `public/icon-512.png`）

## App Store（iPhone）

欄位限制查自 2027-01-01 的 [App information](https://developer.apple.com/help/app-store-connect/reference/app-information/app-information/) 和 [Platform version information](https://developer.apple.com/help/app-store-connect/reference/app-information/platform-version-information/)。標「要他決定」的是 owner 的決定，這裡只是建議。

| 欄位 | 填什麼 | 限制 |
|---|---|---|
| Name（要他決定） | ShareMoney 分帳 | 2～30 字 |
| Subtitle | 一起花的錢，算得清楚 | 30 字 |
| Promotional Text | 出去玩、聚餐、合租，誰先付了都記下來。沒有網路時，也看得到最近打開的帳本。 | 170 字，隨時可改 |
| Keywords | 旅遊記帳,出國記帳,室友公費,聚餐平分,共同記帳,拆帳工具,AA制,代墊款 | 100 bytes；目前 93。每個詞要超過兩個字元，不能放別的 App 名 |
| Support URL | https://sharemoney.cc/contact | 必填，頁面要有真的聯絡方式 |
| Marketing URL | https://sharemoney.cc | 選填 |
| Privacy Policy URL | https://sharemoney.cc/privacy | 必填 |
| Copyright | 2026 ＋ 權利人的姓名（owner 填） | 必填；年份是取得權利那年，© 會自動加 |
| Category（要他決定） | 主：財經；次：旅遊 | |
| Price（要他決定） | 免費 | |
| Availability（要他決定） | 第一版只上台灣 | |
| Version Release | Manually release this version | 過審後自己按上架 |
| What's New | 第一版沒有這一欄 | |

### Description（4000 字內）

```
一起出遊、聚餐、合租，總有人先付錢。ShareMoney 幫你們記下來，再算出誰該給誰多少。

一件事一本帳
旅遊、聚餐、室友、社團，各開一本。把邀請連結傳給朋友，他們加入後就能一起記。
朋友不想註冊也沒關係，可以先加成臨時成員。

每一筆都能分得剛好
可以均攤，也可以自己填每個人的金額。
出國記外幣，會帶入參考匯率，也可以自己改。

轉帳次數少一點
自動算出每個人該收、該付多少，並整理成建議的轉帳方式。
還了錢就記一筆，收到的人確認後才算數。

朋友記了帳，你會知道
開啟通知後，有新的費用或還款會提醒你。

沒有網路也能看
最近打開的帳本會留在手機上，最多看 7 天。

看到不適當的內容
可以檢舉或封鎖，帳目的金額不會因此改變。

ShareMoney 只幫你們記帳和計算，不會代收、代付或轉帳，也不會連到你的銀行。
用 Apple 或 Google 帳號登入。想離開時，可以在設定裡刪除帳號。
```

### 年齡分級問卷

項目和分級依 [Age ratings values and definitions](https://developer.apple.com/help/app-store-connect/reference/app-information/age-ratings-values-and-definitions/)。照下面填，推論會是 **4+**；實際以問卷算出來的為準（要他決定）。

| 問題 | 答案 | 理由 |
|---|---|---|
| Parental Controls、Age Assurance | No | 沒有這些功能 |
| Unrestricted Web Access | No | 只有固定的網站連結，用瀏覽器開，不能在 App 裡自由上網 |
| User-Generated Content | **Yes** | Apple 的定義是「廣泛散布」，我們只給同一本帳的人看，嚴格說可能不算。但審查備註有說明檢舉和封鎖，選 Yes 才一致；4+ 允許這項 |
| Social Media | No | 沒有動態牆、按讚或分享給多數人 |
| Messaging and Chat | No | 備註是寫在費用上的，不是對話 |
| Shared Location | No | 不取位置 |
| Advertising | No | App 沒有廣告 |
| 粗話、恐怖、菸酒藥物、交友、醫療、健康、性、暴力、武器 | None／No | App 本身沒有這些內容，使用者寫的粗話會擋 |
| 賭博、模擬賭博、比賽、戰利品箱 | None／No | 沒有 |

隱私政策寫「不以未滿 13 歲兒童為對象」，和 4+ 不衝突：分級講的是內容，不是適用對象。

### 截圖

依 2027-01-01 的 [Screenshot specifications](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/)：

- 必填的是 **iPhone with Dynamic Island (medium display)**：1179×2556 或 1206×2622。
- 我們另外準備 large（1320×2868），大螢幕手機就不用縮放。
- 1～10 張，PNG 或 JPEG，**不能有透明**。App 只支援 iPhone，不用 iPad 的圖。
- 2027 年 4 月起，用 iOS 27.1 SDK 以後版本打包的 App，還要附 iPhone Duo 的截圖。在那之後送審要再查一次。

| 順序 | 畫面 |
|---|---|
| 1 | 帳本清單 |
| 2 | 一本旅遊帳（外幣） |
| 3 | 記一筆 |
| 4 | 結算和建議轉帳 |
| 5 | 成員和邀請 |
| 6 | 沒有網路時看上次的帳 |

用 `ios-app/ios/UITests/screenshots.mjs <udid> <derived data> <資料夾>` 產生：先照 `ios-app/README.md` 把試用版裝到模擬器，medium 用 iPhone 17 Pro，large 用 iPhone 17 Pro Max，各跑一次。資料是試用環境的虛構人物。**還沒跑過**，第一次跑完要一張一張看。

隱私標示見 `docs/app-store-privacy.md`，審查備註和審查帳號見 `docs/app-store-review.md`。
