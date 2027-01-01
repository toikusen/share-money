'use client'

import { useState } from 'react'
import { bankLabel } from '@/lib/utils/banks'
import { maskAccountNumber } from '@/lib/utils/payment-account'

export type RecipientAccount = {
  bank_code: string
  account_number: string
  account_holder: string | null
}

/** 複製到剪貼簿的小按鈕,按下後短暫顯示「已複製」 */
function CopyChip({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      onClick={() => {
        navigator.clipboard.writeText(value).then(() => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        }).catch(() => {})
      }}
      className="min-h-11 rounded-full bg-accent/10 px-4 py-1 text-[11.5px] font-semibold text-accent hover:bg-accent/15 transition-colors"
    >
      {copied ? '已複製 ✓' : label}
    </button>
  )
}

/** Where to send the money. The iPhone app has a stand-in without a word of this (App Store 5.1.1(ix)). */
export function RecipientAccountNote({ name, account }: { name: string; account: RecipientAccount | null }) {
  if (!account) {
    return (
      <p className="text-xs text-ink-4 bg-fill rounded-xl px-3.5 py-2.5">
        {name} 尚未提供收款帳戶，請直接聯絡對方。
      </p>
    )
  }
  return (
    <div className="bg-fill rounded-xl p-3.5 flex flex-col gap-2">
      <p className="text-xs font-medium text-ink-3">{name} 的收款帳戶</p>
      <p className="text-sm text-ink">
        {bankLabel(account.bank_code)}
        <span className="font-mono tabular-nums ml-2">{maskAccountNumber(account.account_number)}</span>
        {account.account_holder && (
          <span className="text-ink-3 ml-2">戶名 {account.account_holder}</span>
        )}
      </p>
      <div className="flex gap-2">
        <CopyChip label="複製代碼" value={account.bank_code} />
        <CopyChip label="複製帳號" value={account.account_number} />
      </div>
    </div>
  )
}
