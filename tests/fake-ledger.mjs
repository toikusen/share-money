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
 * What one person reported and whom they blocked, with the functions of 0039 and 0040 that the
 * website calls. Whatever it is asked to hide, it is asked for by `me`; refusals are not in here
 * (supabase/tests/blocking.sh). `answer(table)` as in restAnswer, for the texts.
 */
export function newHiding(me = 'me') {
  /** id → since when */
  const blocked = new Map()
  /** `${kind} ${id}` of what is still hidden */
  const reported = new Set()
  const ids = kind => [...reported].filter(key => key.startsWith(`${kind} `)).map(key => key.slice(kind.length + 1))
  const count = () => reported.size - ids('member').filter(id => blocked.has(id)).length
  const report = (kind, id) => {
    const known = reported.has(`${kind} ${id}`)
    reported.add(`${kind} ${id}`)
    return { status: known ? 'already' : 'received', tell: false }
  }
  const functions = {
    my_hidden: () => ({
      blocked: [...blocked].map(([id, since]) => ({ id, since })),
      members: ids('member'), expenses: ids('expense'), trips: ids('trip'), entries: ids('activity'), reported: count(),
    }),
    who_hides: a => a.p_user_ids.filter(id => id === me && (blocked.size > 0 || reported.size > 0)),
    send_report: a => report(a.p_kind, a.p_target_id),
    reports_waiting: () => ({ waiting: 0, oldest: null }),
    block_member: a => {
      if (blocked.has(a.p_user_id)) return { status: 'already' }
      blocked.set(a.p_user_id, new Date().toISOString())
      return report('member', a.p_user_id)
    },
    unblock_member: a => { blocked.delete(a.p_user_id); reported.delete(`member ${a.p_user_id}`); return null },
    show_member: a => { if (!blocked.has(a.p_user_id)) reported.delete(`member ${a.p_user_id}`); return null },
    show_reported: () => { reported.clear(); return null },
    blocked_in_link: (_, answer) => answer('trip_members').some(row => blocked.has(row.user_id)),
    // Nobody in here took over an offline member, so there are no names from before. An account
    // that was reported is in `offline` as well: no entry has it as one.
    known_texts: (a, answer) => ({
      titles: a.p_titles.filter(title => answer('expenses').some(row => row.title === title && (row.created_by === me || !(blocked.has(row.created_by) || reported.has(`expense ${row.id}`))))),
      offline: ids('member'),
      names: [],
    }),
    original_text: ({ p_kind: kind, p_target_id: id }, answer) => {
      if (kind === 'member') {
        const row = answer('trip_members').find(m => m.user_id === id)
        return row ? { name: row.profiles.display_name } : null
      }
      if (kind === 'trip') return { name: [answer('trips')].flat()[0].name }
      const row = kind === 'expense' && answer('expenses').find(e => e.id === id)
      return row ? { title: row.title, ...(row.note && { note: row.note }) } : null
    },
  }
  return {
    has: table => table.startsWith('rpc/') && Object.hasOwn(functions, table.slice(4)),
    call: (table, args, answer) => functions[table.slice(4)](args, answer),
  }
}

/**
 * For the stand-in databases of the browser tests: `answer(table)` gives whole
 * tables; a query for a ledger gets them in one row, any other what it always got.
 * Without `hiding` nothing is hidden. With it, `args` is what the function was called with.
 */
export function restAnswer({ pathname, searchParams }, answer, hiding = newHiding(), args = {}) {
  const table = pathname.replace('/rest/v1/', '')
  if (hiding.has(table)) return hiding.call(table, { p_user_ids: [], p_titles: [], ...args }, answer)
  const result = answer(table)
  if (table !== 'trips' || !searchParams.get('select')?.includes('expenses_count:')) return result
  const [trip] = [result].flat()
  // Everybody joined at once there, which would sort them by id
  const members = answer('trip_members').map((row, i) => ({ ...row, joined_at: new Date(i * 1000).toISOString() }))
  return ledgerRow(searchParams, { trip, members, expenses: answer('expenses') })
}

/** How many there were, which the pages ask for next to a list that may be cut short */
export const countOf = result => (Array.isArray(result) ? { 'content-range': `${result.length ? `0-${result.length - 1}` : '*'}/${result.length}` } : {})
