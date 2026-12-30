import { Fragment } from 'react'
import { tripDateParts } from '@/lib/utils/trip-dates'

type Props = { start: string | null; end: string | null; withYear?: boolean }

/** The dates of a ledger, years in bold. May break before 「至」, never inside a date. */
export function TripDates({ start, end, withYear = false }: Props) {
  return tripDateParts(start, end, withYear).map((part, i) => (
    <Fragment key={part}>
      {i > 0 && ' '}
      <span className="whitespace-nowrap">
        {part.split(/(\d+ 年)/).map((text, j) => (j % 2 ? <b key={j} className="font-semibold text-ink">{text}</b> : text))}
      </span>
    </Fragment>
  ))
}
