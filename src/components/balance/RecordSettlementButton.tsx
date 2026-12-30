'use client'

import { useRef, useState } from 'react'
import { StaleNoteInForm } from '@/components/pwa/StaleNote'
import { TroubleNote } from '@/components/TroubleNote'
import { forget, useForgetRecorded, useSubmission, readKept } from '@/lib/submission'
import { write } from '@/lib/write'
import { CURRENCIES, formatTWD } from '@/lib/utils/currency'
import { toDateTimeLocalValue } from '@/lib/utils/datetime'
import { bankLabel } from '@/lib/utils/banks'
import { maskAccountNumber } from '@/lib/utils/payment-account'
import type { Currency } from '@/types/database'

type RecipientAccount = {
  bank_code: string
  account_number: string
  account_holder: string | null
}

type Props = {
  tripId: string
  currentUserId: string
  toUserId: string
  toName: string
  suggestedTWD: number
  /** null = 純 TWD 帳本:幣別切換隱藏,一律 TWD */
  foreignCurrency: Currency | null
  exchangeRate: number
  recipientAccount: RecipientAccount | null
  /** 付款人不是我:臨時成員還給我(toUserId = 我)。省略 = 我付款 */
  fromUserId?: string
  fromName?: string
  /** 有一方是臨時成員:不需對方確認,送出即計入 */
  autoApproved?: boolean
  /** 結算頁同一句「先等某某確認」;只提醒,不擋。null = 沒有要等的人 */
  waitFirst: string | null
  /** 觸發按鈕的樣式 */
  className: string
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

const inputClass =
  'w-full bg-fill border-0 rounded-[10px] px-3 py-2.5 text-sm text-ink placeholder:text-ink-4 focus:outline-none focus:ring-2 focus:ring-accent/35'

/** 依幣別小數位把建議金額轉成輸入框預設值字串 */
function suggestedFor(currency: Currency, suggestedTWD: number, exchangeRate: number): string {
  const raw = currency === 'TWD' ? suggestedTWD : suggestedTWD / exchangeRate
  if (currency === 'TWD' && Number.isInteger(raw)) return String(raw)
  return CURRENCIES[currency].decimals === 0 ? String(Math.round(raw)) : raw.toFixed(2)
}

type Values = { amount: number; currency: Currency; paidAt: string }

const actionLabelFor = (fromUserId?: string) => fromUserId ? '記錄收款' : '記錄我已付款'

export function RecordSettlementButton({ className, ...props }: Props) {
  const [open, setOpen] = useState(false)
  /** Counts the forms, so that 另外記一筆 starts afresh */
  const [round, setRound] = useState(0)
  const storageKey = `settlement:${props.currentUserId}:${props.tripId}:${props.fromUserId ?? props.currentUserId}:${props.toUserId}`
  useForgetRecorded(storageKey)

  if (!open) {
    return <button type="button" onClick={() => setOpen(true)} className={className}>{actionLabelFor(props.fromUserId)}</button>
  }
  return (
    <SettlementForm
      key={round}
      {...props}
      storageKey={storageKey}
      onClose={() => setOpen(false)}
      onStartOver={() => {
        const kept = readKept(storageKey)
        if (kept) forget(storageKey, kept)
        setRound(r => r + 1)
      }}
    />
  )
}

type FormProps = Omit<Props, 'className'> & { storageKey: string; onClose: () => void; onStartOver: () => void }

/** The open dialog; exported for the tests. */
export function SettlementForm({ tripId, currentUserId, toUserId, toName, suggestedTWD, foreignCurrency, exchangeRate, recipientAccount, fromUserId, fromName, autoApproved = false, waitFirst, storageKey, onClose, onStartOver }: FormProps) {
  const { restored, submit, refresh, busy, trouble, setTrouble } = useSubmission<Values>({
    storageKey,
    send: (requestId, values) => write('createSettlement', { requestId, userId: currentUserId, tripId, toUser: toUserId, fromUser: fromUserId, ...values }),
    onDone: onClose,
  })
  const edited = useRef(false)
  const [currency, setCurrency] = useState<Currency>(restored?.sent.currency ?? 'TWD')
  const [amount, setAmount] = useState(() => restored ? String(restored.sent.amount) : suggestedFor('TWD', suggestedTWD, exchangeRate))
  const [paidAt, setPaidAt] = useState(() => toDateTimeLocalValue(restored?.sent.paidAt))

  function switchCurrency(next: Currency) {
    setCurrency(next)
    setAmount(suggestedFor(next, suggestedTWD, exchangeRate))
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const changed = edited.current
    edited.current = false
    void submit({ amount: parseFloat(amount), currency, paidAt: new Date(paidAt).toISOString() }, changed)
  }

  return (
    <div
      className="fixed inset-0 bg-ink/40 flex items-end sm:items-center justify-center z-50 sm:p-4"
      onClick={onClose}
    >
      <form
        onSubmit={handleSubmit}
        onChange={() => { edited.current = true }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settle-form-title"
        className="bg-white text-left text-ink rounded-t-2xl sm:rounded-2xl w-full max-w-md p-5 sm:p-6 flex flex-col gap-4"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 id="settle-form-title" className="font-bold text-[17px]">
            {fromUserId ? `${fromName} 還款給你` : `還款給 ${toName}`}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="text-[13px] text-ink-4 hover:text-ink-2 min-h-11 -my-2 px-2 transition-colors"
          >
            取消
          </button>
        </div>

        <StaleNoteInForm />

        {waitFirst && <p className="text-base font-semibold text-amber-800 text-pretty wrap-anywhere">{waitFirst}現在付可能會多付。</p>}

        {autoApproved ? null : recipientAccount ? (
          <div className="bg-fill rounded-xl p-3.5 flex flex-col gap-2">
            <p className="text-xs font-medium text-ink-3">{toName} 的收款帳戶</p>
            <p className="text-sm text-ink">
              {bankLabel(recipientAccount.bank_code)}
              <span className="font-mono tabular-nums ml-2">{maskAccountNumber(recipientAccount.account_number)}</span>
              {recipientAccount.account_holder && (
                <span className="text-ink-3 ml-2">戶名 {recipientAccount.account_holder}</span>
              )}
            </p>
            <div className="flex gap-2">
              <CopyChip label="複製代碼" value={recipientAccount.bank_code} />
              <CopyChip label="複製帳號" value={recipientAccount.account_number} />
            </div>
          </div>
        ) : (
          <p className="text-xs text-ink-4 bg-fill rounded-xl px-3.5 py-2.5">
            {toName} 尚未提供收款帳戶，請直接聯絡對方。
          </p>
        )}

        <div className="flex gap-2.5">
          <div className="flex-1">
            <label htmlFor="settle-amount" className="block text-xs font-medium text-ink-3 mb-1.5">金額</label>
            <input
              id="settle-amount"
              value={amount} onChange={e => setAmount(e.target.value)}
              type="number" min="0" step={CURRENCIES[currency].decimals === 0 ? '1' : '0.01'} required
              className={`${inputClass} font-mono tabular-nums`}
            />
          </div>
          {foreignCurrency && (
            <div>
              <label htmlFor="settle-currency" className="block text-xs font-medium text-ink-3 mb-1.5">幣別</label>
              <select
                id="settle-currency"
                value={currency} onChange={e => switchCurrency(e.target.value as Currency)}
                className="bg-fill border-0 rounded-[10px] px-3 py-2.5 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-accent/35"
              >
                <option value="TWD">TWD</option>
                <option value={foreignCurrency}>{foreignCurrency}</option>
              </select>
            </div>
          )}
        </div>

        <div>
          <label htmlFor="settle-paid-at" className="block text-xs font-medium text-ink-3 mb-1.5">還款時間</label>
          <input
            id="settle-paid-at"
            value={paidAt} onChange={e => setPaidAt(e.target.value)}
            type="datetime-local" required
            className={inputClass}
          />
        </div>

        <p className="text-xs text-ink-4">
          建議金額 {formatTWD(suggestedTWD)},可改少(部分還款)。
          {autoApproved
            ? `${fromUserId ? fromName : toName} 是臨時成員,送出後直接計入結算。`
            : `送出後待 ${toName} 確認才計入結算。`}
        </p>

        <TroubleNote trouble={trouble} onChange={setTrouble} refresh={() => refresh(edited.current)} />
        {restored && (
          <button type="button" onClick={onStartOver} disabled={busy}
            className="min-h-11 w-full rounded-xl text-sm font-semibold text-accent-deep transition-colors hover:bg-fill disabled:opacity-50">
            不管這筆，另外記一筆
          </button>
        )}

        <button
          type="submit"
          disabled={busy}
          className="w-full rounded-xl bg-accent text-white text-sm font-semibold py-3 hover:bg-accent-deep transition-colors disabled:opacity-50"
        >
          {busy ? '送出中…' : actionLabelFor(fromUserId)}
        </button>
      </form>
    </div>
  )
}
