import { sumPendingIn, waitingText } from './currency'
import { selfWaitingText } from './member-merge'
import { selfWaiting, type SettlementRow, type SettlementView } from './settlement-view'

const sum = (rows: SettlementRow[], key: 'remainingTWD' | 'pendingTWD') =>
  Math.round(rows.reduce((total, r) => total + r[key], 0) * 100) / 100

export type SettlementLine = {
  text: string
  /** null = nothing to pay or receive, or `text` already says how much */
  amountTWD: number | null
  tone: 'owe' | 'gain' | 'wait' | 'settled'
  /** The only other person involved, for their face; null = several, or nobody */
  person: string | null
  /** Repayments still to be confirmed next to the main text, and by whom */
  notes: { text: string; amountTWD: number | null }[]
}

/**
 * The balance page in one line, about me only: 「你已結清」 never says that the
 * whole trip is. A repayment nobody confirmed yet is neither settled nor still
 * to be paid; it is named together with who has to confirm it. What goes out
 * and what comes in is never added together. While a repayment that changes the
 * pairing is waiting (SettlementRow.waitFor, recount), it asks for no payment
 * and names no total that will turn out wrong. Only when I am the one who sent
 * it, and nobody sent me one, does it still say what others owe me, with a note
 * that it will change. What waits in a foreign currency without a rate is part
 * of the text, as recorded: every page that draws this line then has it right.
 * My repayments to myself that wait are a note of their own.
 */
export function settlementLine({ mine, payments }: Pick<SettlementView, 'mine' | 'payments'>, meId: string, nameOf: (userId: string) => string): SettlementLine {
  const other = (r: SettlementRow) => (r.from === meId ? r.to : r.from)
  const people = (rows: SettlementRow[]) => [...new Set(rows.map(other))]
  const who = (rows: SettlementRow[]) => (people(rows).length === 1 ? nameOf(people(rows)[0]) : ` ${people(rows).length} 人`)

  /** Whom to ask for the confirmation: two still fit by name */
  const whom = (rows: SettlementRow[]) => (people(rows).length === 2 ? people(rows).map(nameOf).join('、') : who(rows))

  const open = mine.filter(r => r.remainingTWD > 0)
  const toPay = open.filter(r => r.from === meId && r.waitFor.length === 0)
  const blocked = open.filter(r => r.from === meId && r.waitFor.length > 0)
  // Confirming is up to somebody else then, and may take long; what I was sent I can confirm now
  const onlyISentMore = mine.some(r => r.from === meId && r.overTWD > 0) && !mine.some(r => r.to === meId && r.overTWD > 0)
  const recount = mine.some(r => r.to === meId && r.recount)
  const toGet = open.filter(r => r.to === meId && (!r.recount || onlyISentMore))
  const sent = mine.filter(r => r.from === meId && r.pendingTWD > 0)
  const received = mine.filter(r => r.to === meId && r.pendingTWD > 0)

  const lines: Omit<SettlementLine, 'notes'>[] = []
  const add = (rows: SettlementRow[], text: () => string, key: 'remainingTWD' | 'pendingTWD', tone: SettlementLine['tone']) => {
    if (rows.length === 0) return
    const { pendingIn } = key === 'pendingTWD' ? sumPendingIn(rows) : {}
    lines.push({
      ...(pendingIn ? { text: `${text().trim()}（${waitingText({ pendingTWD: 0, pendingIn })}）`, amountTWD: null } : { text: text().trim(), amountTWD: sum(rows, key) }),
      tone, person: people(rows).length === 1 ? people(rows)[0] : null,
    })
  }
  add(toPay, () => `你要給${who(toPay)}`, 'remainingTWD', 'owe')
  add(toGet, () => `${who(toGet)}要給你`, 'remainingTWD', 'gain')
  add(sent, () => blocked.length > 0
    ? `先等${whom(sent)}確認你付的錢`
    : `已付給${whom(sent)}，等${people(sent).length === 1 ? '對方' : '他們'}確認`, 'pendingTWD', 'wait')
  add(received, () => `${who(received)}已付給你，等你確認`, 'pendingTWD', 'wait')

  const toMyself = selfWaiting(payments, meId).mine
  const selfNotes = toMyself > 0 ? [{ text: selfWaitingText(toMyself, true), amountTWD: null }] : []

  const [main, ...rest] = lines
  if (!main) return { text: '你已結清', amountTWD: null, tone: 'settled', person: null, notes: selfNotes }
  const later = blocked.length > 0 ? '確認後，付款對象和金額可能會變'
    : recount && open.some(r => r.to === meId) ? '確認後會重新計算'
      : toGet.some(r => r.waitFor.length > 0) ? '付款的人可能會變' : null
  return { ...main, notes: [...rest.map(({ text, amountTWD }) => ({ text, amountTWD })), ...(later ? [{ text: later, amountTWD: null }] : []), ...selfNotes] }
}
