'use client'

import { useEffect, useRef } from 'react'
import { OriginalText } from '@/components/blocks/Blocking'
import { ReportButton } from '@/components/reports/ReportButton'
import { TroubleNote } from '@/components/TroubleNote'
import { useWrite } from '@/lib/use-write'
import { write } from '@/lib/write'
import { formatAmount } from '@/lib/utils/currency'
import { formatExpenseDateTime } from '@/lib/utils/datetime'
import { goneIds, isSelfRepayment, isStuckToSelf, SELF_REPAYMENT, selfRepaymentNote } from '@/lib/utils/member-merge'
import type { ApprovalStatus, Currency, ExpenseKind } from '@/types/database'

type MemberProfile = { id: string; display_name: string; created_at: string; offline_trip_id?: string | null; deleted_at?: string | null }

type Props = {
  tripId: string
  expense: {
    id: string
    title: string
    amount: number
    currency: Currency
    paid_by: string
    created_by?: string
    paid_at: string
    note: string | null
    kind: ExpenseKind
    version: number
    hidden?: boolean
    payer: MemberProfile | null
    expense_splits: Array<{ user_id: string; amount: number; approval_status: ApprovalStatus }>
  }
  members: MemberProfile[]
  currentUserId: string
  timeZone?: string
  /** Whether it counts, in words; null = an ordinary expense that does */
  status: string | null
  /** null = not mine to edit */
  onEdit: (() => void) | null
  canDelete: boolean
  onClose: () => void
  /** Only to look at, whatever else is given */
  readOnly?: boolean
}

export function ExpenseDetailModal({ tripId, expense, members, currentUserId, timeZone, status, onEdit, canDelete, onClose, readOnly = false }: Props) {
  const memberMap = Object.fromEntries(members.map(m => [m.id, m.id === currentUserId ? '你' : m.display_name]))
  const isSettlement = expense.kind === 'settlement'
  const receiverId = expense.expense_splits[0]?.user_id
  const self = isSettlement && isSelfRepayment(expense.paid_by, receiverId)
  // Reads the same as its row in ExpenseList
  const payerName = memberMap[expense.paid_by] ?? expense.payer?.display_name ?? '成員'
  const title = isSettlement ? `${payerName}還給${self ? '自己' : memberMap[receiverId ?? ''] ?? '成員'}` : expense.title
  const { run, busy: isDeleting, trouble, setTrouble } = useWrite()
  /** What it was called to be now, when deleting was refused because of a change */
  const told = useRef(0)
  const panelRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  useEffect(() => { onCloseRef.current = onClose })

  useEffect(() => {
    const panel = panelRef.current
    if (!panel) return

    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    // Asked for again with every Tab: reporting replaces its button with others
    const ends = () => {
      const focusable = panel.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
      return { first: focusable[0], last: focusable[focusable.length - 1] }
    }
    ends().first?.focus()

    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') { onCloseRef.current(); return }
      if (e.key !== 'Tab') return
      const { first, last } = ends()
      if (!panel!.contains(document.activeElement)) { e.preventDefault(); first?.focus(); return }
      if (e.shiftKey) {
        if (document.activeElement === first) { e.preventDefault(); last?.focus() }
      } else {
        if (document.activeElement === last) { e.preventDefault(); first?.focus() }
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.body.style.overflow = prev
    }
  }, [])

  function remove() {
    if (!confirm(isSettlement ? '確定要刪除這筆還款嗎？刪除後會重新計算結算金額。' : '確定要刪除這筆費用嗎？分帳資料會一併刪除。')) return
    void run(async () => {
      const reply = await write('deleteExpense', expense.id, tripId, Math.max(expense.version, told.current))
      if ('version' in reply && reply.version) told.current = reply.version
      return reply
    }, () => onCloseRef.current())
  }

  return (
    <div
      className="fixed inset-0 bg-ink/40 flex items-end sm:items-center justify-center z-50 sm:p-4"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="expense-detail-title"
        className="bg-white text-ink rounded-t-2xl sm:rounded-2xl w-full max-w-md p-5 sm:p-6 flex flex-col gap-4 max-h-[80vh] overflow-y-auto"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <h2 id="expense-detail-title" className="min-w-0 wrap-anywhere text-lg font-bold">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            className="-my-2 -mr-2 min-h-11 min-w-11 shrink-0 rounded-lg px-2 text-base text-ink-2 hover:bg-fill transition-colors"
          >
            關閉
          </button>
        </div>

        <div className="flex flex-col gap-2.5">
          <Row label="金額" value={formatAmount(expense.amount, expense.currency)} mono />
          <Row label="由誰付款" value={payerName} />
          <Row
            label="付款時間"
            value={formatExpenseDateTime(expense.paid_at, timeZone)}
          />
          {status && <Row label="狀態" value={status} />}
          {self && <p className="text-[.9375rem] text-ink-2 text-pretty">{isStuckToSelf(expense, goneIds(members)) ? SELF_REPAYMENT : selfRepaymentNote(expense.expense_splits[0].approval_status)}</p>}
        </div>

        {expense.note && (
          <div>
            <p className="text-xs font-medium text-ink-3 mb-1.5">備註</p>
            <p className="text-[13.5px] text-ink whitespace-pre-wrap break-words bg-fill rounded-[10px] px-3 py-2.5">{expense.note}</p>
          </div>
        )}

        {isSettlement ? (
          <div>
            <p className="text-xs font-medium text-ink-3 mb-2">收款人</p>
            <div className="flex items-center justify-between gap-3 bg-fill rounded-[10px] px-3 py-2">
              <span className="min-w-0 wrap-anywhere text-[.9375rem] text-ink">{memberMap[receiverId ?? ''] ?? receiverId}</span>
              <span className="min-w-0 wrap-anywhere text-right text-[.9375rem] font-semibold font-mono tabular-nums text-ink">
                {formatAmount(expense.expense_splits[0]?.amount ?? 0, expense.currency)}
              </span>
            </div>
          </div>
        ) : (
          <div>
            <p className="text-xs font-medium text-ink-3 mb-2">分帳明細</p>
            <div className="flex flex-col gap-1.5">
              {expense.expense_splits.map(split => (
                <div key={split.user_id} className="flex items-center justify-between gap-3 bg-fill rounded-[10px] px-3 py-2">
                  <span className="min-w-0 wrap-anywhere text-[.9375rem] text-ink">{memberMap[split.user_id] ?? split.user_id}</span>
                  <span className="min-w-0 wrap-anywhere text-right text-[.9375rem] font-semibold font-mono tabular-nums text-ink">
                    {formatAmount(split.amount, expense.currency)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {expense.hidden && !readOnly && <OriginalText kind="expense" tripId={tripId} targetId={expense.id} about={title} />}

        {expense.created_by !== currentUserId && !readOnly && <ReportButton kind="expense" tripId={tripId} targetId={expense.id} label={isSettlement ? '檢舉這筆還款' : '檢舉這筆費用'} />}

        <TroubleNote trouble={trouble} onChange={setTrouble} />

        {(onEdit || canDelete) && !readOnly && (
          <div className="flex flex-wrap gap-2 border-t border-edge pt-4">
            {canDelete && (
              <button type="button" onClick={remove} disabled={isDeleting}
                className="min-h-11 flex-1 rounded-xl px-3 text-base font-semibold text-owe transition-colors hover:bg-owe/5 disabled:opacity-50">
                {isDeleting ? '刪除中…' : isSettlement ? '刪除還款' : '刪除費用'}
              </button>
            )}
            {onEdit && (
              <button type="button" onClick={onEdit} disabled={isDeleting}
                className="min-h-11 flex-1 rounded-xl bg-accent/10 px-3 text-base font-semibold text-accent-deep transition-colors hover:bg-accent/15 disabled:opacity-50">
                編輯費用
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-sm text-ink-2 shrink-0">{label}</span>
      <span className={`min-w-0 wrap-anywhere text-[.9375rem] text-ink text-right ${mono ? 'font-mono tabular-nums font-semibold' : ''}`}>
        {value}
      </span>
    </div>
  )
}
