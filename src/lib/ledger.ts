import { loadHidden } from '@/lib/hidden'
import type { createClient } from '@/lib/supabase/server'
import { ledgerSeen, type Hidden } from '@/lib/utils/hide'

type SupabaseClient = Awaited<ReturnType<typeof createClient>>

/**
 * In the order of joining: the first one pays the odd cents of a new equal split.
 * Both orders end with the key: no two rows are equal, so every page starts
 * exactly where the one before ended.
 */
const LISTS = {
  members: { table: 'trip_members', key: 'user_id', order: [['joined_at', true], ['user_id', true]] },
  expenses: { table: 'expenses', key: 'id', order: [['paid_at', false], ['created_at', false], ['id', true]] },
} as const
type Name = keyof typeof LISTS
const NAMES = Object.keys(LISTS) as Name[]

/** As it is, with the pages that the first one asked for, and once more when it grew in between */
const MAX_ASKS = 3

type Count = { count: number }[]
type Row = Record<string, unknown>
type Expense = Row & { expense_splits: unknown[]; split_count?: Count }
/** `size`: how many rows the database gives at most, known once it cut a list short */
type Pages = { count: number; size: number | null }

const upTo = (count: number) => Array.from({ length: count }, (_, i) => i)

/**
 * A ledger with all its members (in the order of joining) and all its expenses
 * (newest first); null when there is none or the caller is not in it. Throws
 * when any of it cannot be read: a sum of what did arrive would be wrong.
 *
 * The database cuts every long list short without an error (max_rows), and how
 * long that is can be changed there. So the lists come with their number of
 * rows, and one that was cut is asked for again in pages. Those are all in one
 * query, which sees one moment: nobody can add or remove a row between two
 * pages. See docs/design/SHARE-LIMIT-1-whole-ledgers.md.
 *
 * Texts and photos that the caller does not want to see are replaced in here, so
 * every screen and answer made from it has them replaced (src/lib/utils/hide.ts).
 *
 * `columns`: of each member with user_id; of each expense with id and expense_splits,
 * and with created_by when a title or a note is asked for. Of the ledger with id and
 * created_by when its name is. `hidden`: for a caller that says with which list it was done.
 */
export async function readLedger<Trip, MemberRow, ExpenseRow>(
  supabase: SupabaseClient, tripId: string, columns: { trip: string; members: string; expenses: string }, hidden?: Hidden,
): Promise<{ trip: Trip; members: MemberRow[]; expenses: ExpenseRow[] } | null> {
  hidden ??= await loadHidden()
  const pages: Record<Name, Pages> = { members: { count: 1, size: null }, expenses: { count: 1, size: null } }
  // Counting the shares of every expense takes as long as reading them
  let countShares = true

  for (let ask = 0; ask < MAX_ASKS; ask++) {
    const data = await askFor(supabase, tripId, { ...columns, expenses: countShares ? `${columns.expenses}, split_count:expense_splits(count)` : columns.expenses }, pages)
    if (!data) return null

    const parts = (name: Name) => upTo(pages[name].count).map(i => data[`${name}_${i}`] as Row[])
    const totals = NAMES.map(name => ({ name, total: (data[`${name}_count`] as Count)[0].count, read: parts(name) }))
    const whole = totals.every(({ name, total, read }) => {
      const keys = new Set(read.flat().map(row => row[LISTS[name].key]))
      return keys.size === total && read.flat().length === total
    })
    // Whatever list has this many rows, the limit is not lower
    const longest = Math.max(...totals.flatMap(({ read }) => read.map(rows => rows.length)))
    const expenses = parts('expenses').flat() as Expense[]
    const sharesWhole = expenses.every(e => (countShares ? e.expense_splits.length === e.split_count?.[0]?.count : e.expense_splits.length < longest))

    if (whole && sharesWhole) {
      const trip = Object.fromEntries(Object.entries(data).filter(([key]) => !/^(members|expenses)_/.test(key)))
      expenses.forEach(e => { delete e.split_count })
      return ledgerSeen(hidden, { trip: trip as Trip, members: parts('members').flat() as MemberRow[], expenses: expenses as ExpenseRow[] })
    }
    if (whole && countShares) throw new Error('Got only some of the shares of an expense')

    countShares = whole || expenses.some(e => e.expense_splits.length >= longest)
    for (const { name, total, read } of totals) {
      if (read.flat().length === total) continue
      const size = read[0].length
      if (size === 0) throw new Error(`Got none of ${total} ${name}`)
      pages[name] = { count: Math.ceil(total / size), size }
    }
  }
  throw new Error(`Could not read a whole ledger in ${MAX_ASKS} attempts`)
}

async function askFor(supabase: SupabaseClient, tripId: string, columns: { trip: string } & Record<Name, string>, pages: Record<Name, Pages>): Promise<Row | null> {
  const lists = NAMES.flatMap(name => [
    `${name}_count:${LISTS[name].table}(count)`,
    ...upTo(pages[name].count).map(i => `${name}_${i}:${LISTS[name].table}(${columns[name]})`),
  ])
  let query = supabase.from('trips').select([columns.trip, ...lists].join(', ')).eq('id', tripId)
  for (const name of NAMES) {
    const { count, size } = pages[name]
    for (const i of upTo(count)) {
      const page = { referencedTable: `${name}_${i}` }
      for (const [column, ascending] of LISTS[name].order) query = query.order(column, { ...page, ascending })
      if (size) query = query.range(i * size, (i + 1) * size - 1, page)
    }
  }
  const { data, error } = await query.maybeSingle()
  if (error) throw error
  return data as unknown as Row | null
}
