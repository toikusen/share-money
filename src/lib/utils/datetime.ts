const DEFAULT_TIME_ZONE = 'Asia/Taipei'

function formatter(options: Intl.DateTimeFormatOptions, timeZone?: string) {
  return new Intl.DateTimeFormat('zh-TW', {
    ...options,
    hour12: false,
    timeZone: timeZone ?? DEFAULT_TIME_ZONE,
  })
}

export function formatExpenseDateTime(value: string, timeZone?: string): string {
  return formatter(
    { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' },
    timeZone,
  ).format(new Date(value))
}

export function formatExpenseDate(value: string, timeZone?: string): string {
  return formatter(
    { year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' },
    timeZone,
  ).format(new Date(value))
}

export function formatExpenseTime(value: string, timeZone?: string): string {
  return formatter({ hour: '2-digit', minute: '2-digit' }, timeZone).format(new Date(value))
}

const dayFormatters = new Map<string, Intl.DateTimeFormat>()

/** The calendar day in the given time zone, as YYYY-MM-DD: sorts and compares as text. */
export function dayKey(value: string | Date, timeZone: string = DEFAULT_TIME_ZONE): string {
  let format = dayFormatters.get(timeZone)
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone })
    dayFormatters.set(timeZone, format)
  }
  const part = Object.fromEntries(format.formatToParts(new Date(value)).map(p => [p.type, p.value]))
  return `${part.year.padStart(4, '0')}-${part.month}-${part.day}`
}

/** "2026-06-12" → "6/12" */
export function shortDay(key: string): string {
  const [, month, day] = key.split('-').map(Number)
  return `${month}/${day}`
}

/** "2026-06-12" → "6/12（五）", with the year when it is not `today`'s */
export function longDay(key: string, today: string): string {
  const weekday = new Intl.DateTimeFormat('zh-TW', { weekday: 'narrow', timeZone: 'UTC' }).format(new Date(`${key}T00:00:00Z`))
  const year = key.slice(0, 4)
  return `${year === today.slice(0, 4) ? '' : `${year}/`}${shortDay(key)}（${weekday}）`
}

/** Format a YYYY-MM-DD date string as locale month/day, avoiding UTC offset issues. */
function formatLocalDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number)
  return new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric' }).format(
    new Date(y, m - 1, d),
  )
}

/** Returns a human-readable trip date range, e.g. "6/1 – 6/7", "6/1"(單日) or "6/1 起". */
export function formatTripDateRange(startDate: string | null, endDate: string | null): string {
  if (!startDate && !endDate) return ''
  if (startDate && endDate && startDate === endDate) return formatLocalDate(startDate)
  if (startDate && endDate) return `${formatLocalDate(startDate)} – ${formatLocalDate(endDate)}`
  if (startDate) return `${formatLocalDate(startDate)} 起`
  return `– ${formatLocalDate(endDate!)}`
}

export type DateGroup<T> = { date: string; items: T[] }

/**
 * Groups rows (already sorted by paid_at) into consecutive same-day buckets,
 * where "day" (YYYY-MM-DD) is evaluated in the given IANA time zone.
 */
export function groupByPaidDate<T extends { paid_at: string }>(
  rows: T[],
  timeZone?: string,
): DateGroup<T>[] {
  return rows.reduce<DateGroup<T>[]>((groups, row) => {
    const date = dayKey(row.paid_at, timeZone)
    const lastGroup = groups.at(-1)
    if (lastGroup?.date === date) {
      lastGroup.items.push(row)
    } else {
      groups.push({ date, items: [row] })
    }
    return groups
  }, [])
}

/** Formats an ISO string (default: now) as an <input type="datetime-local"> value in device-local time. */
export function toDateTimeLocalValue(value?: string) {
  const date = value ? new Date(value) : new Date()
  if (Number.isNaN(date.getTime())) return ''

  const localDate = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
  return localDate.toISOString().slice(0, 16)
}
