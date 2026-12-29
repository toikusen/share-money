'use client'

import { useState } from 'react'
import { TroubleNote } from '@/components/TroubleNote'
import { useAttempt } from '@/lib/use-attempt'
import { useWrite } from '@/lib/use-write'
import { write } from '@/lib/write'
import { BANKS, bankName, resolveBankCode } from '@/lib/utils/banks'
import { ACCOUNT_HOLDER_MAX_LENGTH } from '@/lib/utils/payment-account'
import type { Versions } from '@/lib/utils/setting'

type Props = {
  userId: string
  initial: { bank_code: string; account_number: string; account_holder: string | null } | null
  versions: Versions | undefined
}

const inputClass =
  'w-full bg-fill border-0 rounded-[10px] px-3 py-2.5 text-sm text-ink placeholder:text-ink-4 focus:outline-none focus:ring-2 focus:ring-accent/35'

export function PaymentAccountForm({ userId, initial, versions }: Props) {
  const { run, busy: isPending, trouble, setTrouble } = useWrite()
  const attempt = useAttempt(versions)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [deleted, setDeleted] = useState(false)

  // onSubmit instead of form action: React 19 auto-resets uncontrolled
  // fields after a form action completes, wiping what the user just typed.
  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const formData = new FormData(e.currentTarget)
    setError(null)
    setSaved(false)
    setDeleted(false)
    const code = resolveBankCode(String(formData.get('bank') ?? ''))
    if (!code) { setError('找不到符合的銀行,請輸入代號或名稱後從清單選擇'); return }
    formData.set('bank_code', code)
    void run(() => attempt([...formData], stamp => write('upsertPaymentAccount', stamp, userId, formData)), () => setSaved(true))
  }

  function handleDelete() {
    setError(null)
    setSaved(false)
    void run(() => attempt('delete', stamp => write('deletePaymentAccount', stamp, userId)), () => setDeleted(true))
  }

  if (deleted) {
    return <p className="text-sm text-ink-3">已刪除收款帳戶</p>
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-3">
      <div className="flex gap-2.5">
        <div className="w-[45%]">
          <label htmlFor="bank" className="block text-xs font-medium text-ink-3 mb-1.5">銀行</label>
          <input
            id="bank"
            name="bank"
            type="text"
            list="bank-options"
            required
            autoComplete="off"
            defaultValue={initial ? `${initial.bank_code} ${bankName(initial.bank_code)}` : ''}
            placeholder="代號或名稱"
            className={inputClass}
          />
          <datalist id="bank-options">
            {BANKS.map(b => (
              <option key={b.code} value={`${b.code} ${b.name}`} />
            ))}
          </datalist>
        </div>
        <div className="flex-1">
          <label htmlFor="account_number" className="block text-xs font-medium text-ink-3 mb-1.5">帳號</label>
          <input
            id="account_number"
            name="account_number"
            type="text"
            inputMode="numeric"
            autoComplete="off"
            required
            minLength={6}
            maxLength={19}
            pattern="[0-9\s-]{6,19}"
            defaultValue={initial?.account_number ?? ''}
            placeholder="6–16 位數字"
            className={`${inputClass} font-mono tabular-nums`}
          />
        </div>
      </div>

      <div>
        <label htmlFor="account_holder" className="block text-xs font-medium text-ink-3 mb-1.5">戶名（選填）</label>
        <input
          id="account_holder"
          name="account_holder"
          type="text"
          maxLength={ACCOUNT_HOLDER_MAX_LENGTH}
          defaultValue={initial?.account_holder ?? ''}
          placeholder="與銀行帳戶相同的姓名，方便對方確認"
          className={inputClass}
        />
      </div>

      <p className="text-xs text-ink-4">與你同帳本的成員在結算時可以看到這個帳戶，方便轉帳給你。</p>

      {error && <p role="alert" className="text-sm text-owe">{error}</p>}
      <TroubleNote trouble={trouble} onChange={setTrouble} />
      {saved && <p className="text-sm text-gain">已更新</p>}

      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={isPending}
          className="bg-accent text-white text-sm font-semibold px-4 py-2 rounded-[10px] hover:bg-accent-deep transition-colors disabled:opacity-50"
        >
          {isPending ? '儲存中…' : '儲存'}
        </button>
        {initial && (
          <button
            type="button"
            onClick={handleDelete}
            disabled={isPending}
            className="text-sm text-owe hover:underline disabled:opacity-50"
          >
            刪除帳戶
          </button>
        )}
      </div>
    </form>
  )
}
