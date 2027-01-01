/** What the server and the website say about themselves, as it is done in the app. Longer ones first. */
const INSTEAD: [RegExp, string][] = [
  [/網站剛剛更新/g, '這個版本的 App 太舊了'],
  [/請重新整理後再試一次/g, '請更新 App 後再試一次'],
  [/請先重新整理看看/g, '請先按「重新載入」看看'],
  [/重新整理就會看到/g, '重新打開這一頁就會看到'],
  [/請重新整理(看看)?/g, '請回到上一頁再打開一次'],
  // On the page 帳本設定, which has no such button here
  [/請按「關閉」/g, '請回到上一頁'],
  [/請關閉後重新打開「設定」/g, '請回到上一頁，再打開「設定」'],
  [/重新整理/g, '重新載入'],
  [/這個瀏覽器打不開/g, '這裡打不開'],
]
export const inWords = (text: string): string => INSTEAD.reduce((said, [from, to]) => said.replace(from, to), text)
