type Cents = ReadonlyMap<string, number>

/** Below this someone who repaid, or was repaid, is done. In cents. */
const DONE_BELOW = 100

const floorTWD = (cents: number) => Math.floor(cents / 100)

/**
 * Whole TWD everybody is asked to pay (below 0) or gets, adding up to 0.
 * `expenses` and `repaid` are exact nets in cents.
 *
 * The nets of the expenses are made whole first and repayments come off those,
 * so a whole repayment changes nobody else's amount. Each result is the exact
 * net rounded up or down, never further away; what that leaves stays in the
 * exact net and is counted again with the next expense.
 */
export function wholeNets(expenses: Cents, repaid: Cents): Map<string, number> {
  const ids = [...new Set([...expenses.keys(), ...repaid.keys()])].sort()
  const owed = spreadDrift(ids, expenses)
  const paid = (id: string) => repaid.get(id) ?? 0
  const net = (id: string) => owed.get(id)! + paid(id)
  const fraction = (cents: number) => cents - 100 * floorTWD(cents)

  /** Rounds down, then up for whoever `order` puts first until the sum is 0. */
  const round = (value: (id: string) => number, weight: (id: string) => number, pick = firstOf) => {
    const order = ids.filter(id => value(id) % 100 !== 0).sort((a, b) =>
      weight(b) - weight(a) || fraction(value(b)) - fraction(value(a)) || Number(owed.get(b)! > 0) - Number(owed.get(a)! > 0) || (a < b ? -1 : 1))
    const missing = -ids.reduce((sum, id) => sum + floorTWD(value(id)), 0)
    const up = new Set(pick(order, missing))
    return new Map(ids.map(id => [id, floorTWD(value(id)) + (up.has(id) ? 1 : 0)]))
  }

  /** People with the same net get the same amount if somebody else can take the difference. */
  const keepingEqualsTogether = (order: string[], count: number) => {
    const [last, next] = [owed.get(order[count - 1]), owed.get(order[count])]
    if (last === undefined || last !== next) return firstOf(order, count)
    const others = order.filter(id => owed.get(id) !== last)
    const splitsAgain = others.length > count && owed.get(others[count - 1]) === owed.get(others[count])
    return firstOf(others.length < count || splitsAgain ? order : others, count)
  }

  const target = round(id => owed.get(id)!, id => fraction(owed.get(id)!), keepingEqualsTogether)
  return round(net, id => {
    // Done comes first; if not all of them can be, those closest to even are
    if (repaid.has(id) && Math.abs(net(id)) < DONE_BELOW) return Math.sign(-net(id)) * (1e6 - Math.abs(net(id)))
    return 100 * target.get(id)! + paid(id) - 100 * floorTWD(net(id))
  })
}

const firstOf = (order: string[], count: number) => order.slice(0, count)

/**
 * Each converted share is rounded to a cent, so hundreds of foreign expenses can
 * add up to a dollar or more that nobody owes. Then it is shared by everybody
 * with a balance; below that the rounding itself absorbs it.
 */
function spreadDrift(ids: string[], expenses: Cents): Map<string, number> {
  const nets = new Map(ids.map(id => [id, expenses.get(id) ?? 0]))
  let drift = ids.reduce((sum, id) => sum + nets.get(id)!, 0)
  if (Math.abs(drift) < 100) return nets
  const sharing = ids.filter(id => nets.get(id) !== 0)
  sharing.forEach((id, i) => {
    const part = Math.trunc(drift / (sharing.length - i))
    nets.set(id, nets.get(id)! - part)
    drift -= part
  })
  return nets
}
