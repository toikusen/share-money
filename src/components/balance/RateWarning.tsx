/** On both pages, wherever foreign amounts are being counted 1:1. */
export function RateWarning() {
  return (
    <p role="alert" className="my-3 rounded-xl bg-owe/5 px-3.5 py-3 text-ink text-pretty">
      這本帳的匯率沒有填好，外幣暫時當成一比一計算，金額不準。請先到帳本的「設定」更新匯率，再付款。
    </p>
  )
}
