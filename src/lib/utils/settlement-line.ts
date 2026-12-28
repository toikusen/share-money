import type { SettlementRow } from './settlement-view'

const sum = (rows: SettlementRow[], key: 'remainingTWD' | 'pendingTWD') =>
  Math.round(rows.reduce((total, r) => total + r[key], 0) * 100) / 100

export type SettlementLine = {
  text: string
  /** null = nothing to pay or receive */
  amountTWD: number | null
  tone: 'owe' | 'gain' | 'wait' | 'settled'
  /** The only other person involved, for their face; null = several, or nobody */
  person: string | null
  /** Repayments still to be confirmed next to the main text, and by whom */
  notes: { text: string; amountTWD: number }[]
}

/**
 * The balance page in one line, about me only: 「你已結清」 never says that the
 * whole trip is. A repayment nobody confirmed yet is neither settled nor still
 * to be paid; it is named together with who has to confirm it. What goes out
 * and what comes in is never added together.
 */
export function settlementLine(mine: SettlementRow[], meId: string, nameOf: (userId: string) => string): SettlementLine {
  const other = (r: SettlementRow) => (r.from === meId ? r.to : r.from)
  const people = (rows: SettlementRow[]) => [...new Set(rows.map(other))]
  const who = (rows: SettlementRow[]) => (people(rows).length === 1 ? nameOf(people(rows)[0]) : ` ${people(rows).length} 人`)

  const open = mine.filter(r => r.remainingTWD > 0)
  const toPay = open.filter(r => r.from === meId)
  const toGet = open.filter(r => r.to === meId)
  const sent = mine.filter(r => r.from === meId && r.pendingTWD > 0)
  const received = mine.filter(r => r.to === meId && r.pendingTWD > 0)

  const lines: Omit<SettlementLine, 'notes'>[] = []
  const add = (rows: SettlementRow[], text: () => string, key: 'remainingTWD' | 'pendingTWD', tone: SettlementLine['tone']) => {
    if (rows.length === 0) return
    lines.push({ text: text().trim(), amountTWD: sum(rows, key), tone, person: people(rows).length === 1 ? people(rows)[0] : null })
  }
  add(toPay, () => `你要給${who(toPay)}`, 'remainingTWD', 'owe')
  add(toGet, () => `${who(toGet)}要給你`, 'remainingTWD', 'gain')
  add(sent, () => `已付給${who(sent)}，等${people(sent).length === 1 ? '對方' : '他們'}確認`, 'pendingTWD', 'wait')
  add(received, () => `${who(received)}已付給你，等你確認`, 'pendingTWD', 'wait')

  const [main, ...rest] = lines
  if (!main) return { text: '你已結清', amountTWD: null, tone: 'settled', person: null, notes: [] }
  return { ...main, notes: rest.map(({ text, amountTWD }) => ({ text, amountTWD: amountTWD ?? 0 })) }
}
