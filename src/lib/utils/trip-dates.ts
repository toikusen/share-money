type Dated = { start_date: string | null; end_date: string | null }

/** "2026-06-01" → its year and "6/1". Read off the text: a Date would shift it with the time zone. */
function read(isoDate: string) {
  const [year, month, day] = isoDate.split('-').map(Number)
  return { year, day: `${month}/${day}` }
}

/** The year a ledger is filed under: that of its start, or of its end without one. */
export function tripYear({ start_date, end_date }: Dated): number | null {
  const date = start_date || end_date
  return date ? read(date).year : null
}

/** Ledgers by year, the newest first and those without dates last. Within a year they keep their order. */
export function groupTripsByYear<T extends Dated>(trips: T[]): { year: number | null; trips: T[] }[] {
  const byYear = new Map<number | null, T[]>()
  for (const trip of trips) {
    const year = tripYear(trip)
    byYear.set(year, [...(byYear.get(year) ?? []), trip])
  }
  return [...byYear]
    .map(([year, trips]) => ({ year, trips }))
    .sort((a, b) => (b.year ?? -Infinity) - (a.year ?? -Infinity))
}

/**
 * The dates of a ledger in words, in one or two pieces that each stay on one
 * line: ["6/1", "至 6/7"], ["6/1"], ["6/1 起"], ["至 6/7"], or [] without dates.
 * An end in another year always says which; `withYear` says the first one too.
 */
export function tripDateParts(start: string | null, end: string | null, withYear: boolean): string[] {
  const words = (date: string, year: boolean) => (year ? `${read(date).year} 年 ${read(date).day}` : read(date).day)
  if (!start) return end ? [`至 ${words(end, withYear)}`] : []
  if (!end) return [`${words(start, withYear)} 起`]
  if (start === end) return [words(start, withYear)]
  return [words(start, withYear), `至 ${words(end, read(start).year !== read(end).year)}`]
}
