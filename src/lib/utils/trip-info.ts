/** Name, type and dates of a ledger, the way the form and the database both write them. */
export type TripInfo = { name: string; type: string; dates: { start: string | null; end: string | null } }
export type TripInfoField = keyof TripInfo

const FIELDS: TripInfoField[] = ['name', 'type', 'dates']

export function readTripInfo(form: FormData): TripInfo {
  const text = (name: string) => String(form.get(name) ?? '')
  const mode = text('date_mode')
  const start = mode === 'none' ? null : text('start_date') || null
  const end = mode === 'none' ? null : mode === 'single' ? start : text('end_date') || null
  return { name: text('name').trim(), type: text('type'), dates: { start, end } }
}

/**
 * What to send: only what is no longer as the form was opened, so that a change
 * of another field elsewhere stays. `sent` earlier counts as well: put back to
 * what it was, it has to replace that. With nothing changed, all of it is what
 * the user wants.
 */
export function fieldsToSend(opened: TripInfo, now: TripInfo, sent: ReadonlySet<TripInfoField>): TripInfoField[] {
  const fields = FIELDS.filter(field => sent.has(field) || JSON.stringify(opened[field]) !== JSON.stringify(now[field]))
  return fields.length > 0 ? fields : FIELDS
}

export const isFields = (fields: unknown): fields is TripInfoField[] =>
  Array.isArray(fields) && fields.length > 0 && fields.every(field => FIELDS.includes(field))
