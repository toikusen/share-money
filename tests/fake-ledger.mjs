/**
 * The database's side of src/lib/ledger.ts, for the tests: one row of `trips`
 * with its members and expenses in pages, their numbers, and the limit (max_rows)
 * that cuts every list short without saying so.
 */

const compare = (a, b) => (a === b || a === undefined || b === undefined ? 0 : a < b ? -1 : 1)

/** `asked`: the query as URLSearchParams. `max`: the limit; also of the shares of one expense. */
export function ledgerRow(asked, { trip, members, expenses, max = Infinity }) {
  const select = asked.get('select')
  const counted = select.includes('split_count:')
  // Without a time of joining: in the order of the test
  const rows = { members: members.map((row, i) => ({ joined_at: new Date(i * 1000).toISOString(), ...row })), expenses }
  const page = (name, i) => {
    const by = (asked.get(`${name}_${i}.order`) ?? '').split(',').filter(Boolean).map(part => part.split('.'))
    const from = Number(asked.get(`${name}_${i}.offset`) ?? 0), limit = Number(asked.get(`${name}_${i}.limit`) ?? Infinity)
    return [...rows[name]]
      .sort((a, b) => by.reduce((found, [column, way]) => found || compare(a[column], b[column]) * (way === 'desc' ? -1 : 1), 0))
      .slice(from, from + Math.min(limit, max))
      .map(row => (name === 'members' ? row : {
        ...row, expense_splits: row.expense_splits.slice(0, max), ...(counted && { split_count: [{ count: row.expense_splits.length }] }),
      }))
  }
  return {
    ...trip,
    members_count: [{ count: members.length }], expenses_count: [{ count: expenses.length }],
    ...Object.fromEntries([...select.matchAll(/\b(members|expenses)_(\d+):/g)].map(([, name, i]) => [`${name}_${i}`, page(name, i)])),
  }
}

/**
 * The same as `supabase.from('trips')`. `answer` may look at the query and say something else.
 * @param {any} ledger
 * @param {(asked: URLSearchParams) => { data: any, error: any }} [answer]
 */
export function ledgerQuery(ledger, answer = asked => ({ data: ledger.trip ? ledgerRow(asked, ledger) : null, error: null })) {
  const asked = new URLSearchParams()
  const query = {
    select(columns) { asked.set('select', columns); return query },
    eq: () => query,
    order(column, { referencedTable, ascending = true }) {
      const key = `${referencedTable}.order`, before = asked.get(key)
      asked.set(key, `${before ? `${before},` : ''}${column}.${ascending ? 'asc' : 'desc'}`)
      return query
    },
    range(from, to, { referencedTable }) {
      asked.set(`${referencedTable}.offset`, String(from)); asked.set(`${referencedTable}.limit`, String(to - from + 1))
      return query
    },
    maybeSingle: async () => answer(asked),
  }
  return query
}

/**
 * For the stand-in databases of the browser tests: `answer(table)` gives whole
 * tables; a query for a ledger gets them in one row, any other what it always got.
 */
export function restAnswer({ pathname, searchParams }, answer) {
  const table = pathname.replace('/rest/v1/', '')
  const result = answer(table)
  if (table !== 'trips' || !searchParams.get('select')?.includes('expenses_count:')) return result
  const [trip] = [result].flat()
  // Everybody joined at once there, which would sort them by id
  const members = answer('trip_members').map((row, i) => ({ ...row, joined_at: new Date(i * 1000).toISOString() }))
  return ledgerRow(searchParams, { trip, members, expenses: answer('expenses') })
}

/** How many there were, which the pages ask for next to a list that may be cut short */
export const countOf = result => (Array.isArray(result) ? { 'content-range': `${result.length ? `0-${result.length - 1}` : '*'}/${result.length}` } : {})
