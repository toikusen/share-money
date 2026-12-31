import { describe, expect, it } from 'vitest'
import { settlementLine } from '@/lib/utils/settlement-line'
import type { SettlementRow } from '@/lib/utils/settlement-view'

const row = (from: string, to: string, remainingTWD: number, pendingTWD = 0): SettlementRow =>
  ({ from, to, amountTWD: remainingTWD + pendingTWD, remainingTWD, pendingTWD, overTWD: 0, waitFor: [], recount: false })
const line = (...rows: SettlementRow[]) => {
  const { text, amountTWD, notes } = settlementLine({ mine: rows, payments: [] }, 'me', id => ({ mei: '張小美', fen: '王淑芬' })[id] ?? id)
  return [`${text} ${amountTWD}`, ...notes.map(n => `${n.text} ${n.amountTWD}`)]
}

describe('settlementLine', () => {
  it('names one person, counts several', () => {
    expect(line(row('me', 'mei', 2000))).toEqual(['你要給張小美 2000'])
    expect(line(row('me', 'mei', 0.1), row('me', 'fen', 0.2))).toEqual(['你要給 2 人 0.3'])
    expect(line(row('mei', 'me', 50))).toEqual(['張小美要給你 50'])
    expect(line(row('mei', 'me', 50), row('fen', 'me', 70))).toEqual(['2 人要給你 120'])
  })
  it('without anything of mine it is about me only', () => {
    expect(line()).toEqual(['你已結清 null'])
  })
  it('pending is neither settled nor still to pay, and says who confirms', () => {
    expect(line(row('me', 'mei', 0, 300))).toEqual(['已付給張小美，等對方確認 300'])
    expect(line(row('mei', 'me', 0, 200))).toEqual(['張小美已付給你，等你確認 200'])
    expect(line(row('me', 'mei', 700, 300))).toEqual(['你要給張小美 700', '已付給張小美，等對方確認 300'])
  })
  it('never adds up what goes out and what comes in', () => {
    expect(line(row('me', 'mei', 0, 300), row('fen', 'me', 0, 200))).toEqual(['已付給張小美，等對方確認 300', '王淑芬已付給你，等你確認 200'])
    expect(line(row('me', 'mei', 500), row('fen', 'me', 0, 200))).toEqual(['你要給張小美 500', '王淑芬已付給你，等你確認 200'])
  })
})
