import type { AppActivity, AppClaim, AppJoin, AppLedger, AppMembers, AppNewTrip, AppReview, AppSettings, AppTrips, AppTripSettings } from '@/lib/app-ledger'

/** `gone`: deleted, or no longer mine to see */
export type Page = { gone: string } | { trips: AppTrips } | { ledger: AppLedger } | { activity: AppActivity } | { review: AppReview }
  | { newTrip: AppNewTrip } | { join: AppJoin } | { claim: AppClaim } | { settings: AppSettings } | { members: AppMembers } | { tripSettings: AppTripSettings }

type Route = {
  path: RegExp
  /** Where its data comes from, below /api/app; the settlement is part of its ledger */
  data: (path: string) => string
  /** Where 返回 leads when there is nothing to go back to */
  parent: (path: string) => string
  /** What the server sent, or null when something is missing: half a page is none */
  read: (result: Record<string, unknown>) => Page | null
}

const same = (path: string) => path
const ledgerOf = (path: string) => path.split('/').slice(0, 3).join('/')
const toTrips = () => '/trips'
const readLedger: Route['read'] = r => r.trip && Array.isArray(r.expenses) && Array.isArray(r.members) && 'settlement' in r ? { ledger: r as AppLedger } : null

/** Every screen of the app, by the address it has on the website. */
const ROUTES: Route[] = [
  { path: /^\/trips$/, data: same, parent: toTrips, read: r => Array.isArray(r.trips) && typeof r.pending === 'number' ? { trips: r as AppTrips } : null },
  // Before the ledgers, or it would be one called `new`
  { path: /^\/trips\/new$/, data: same, parent: toTrips, read: r => r.rates ? { newTrip: r as AppNewTrip } : null },
  { path: /^\/trips\/[\w-]+$/, data: same, parent: toTrips, read: readLedger },
  { path: /^\/trips\/[\w-]+\/balance$/, data: ledgerOf, parent: ledgerOf, read: readLedger },
  { path: /^\/trips\/[\w-]+\/activity$/, data: same, parent: ledgerOf, read: r => r.trip && r.names && Array.isArray(r.rows) ? { activity: r as AppActivity } : null },
  { path: /^\/trips\/[\w-]+\/members$/, data: same, parent: ledgerOf, read: r => r.trip && Array.isArray(r.members) && Array.isArray(r.bindings) && typeof r.inviteUrl === 'string' ? { members: r as AppMembers } : null },
  { path: /^\/trips\/[\w-]+\/settings$/, data: same, parent: ledgerOf, read: r => r.trip && r.versions && Array.isArray(r.accounts) && 'rates' in r ? { tripSettings: r as AppTripSettings } : null },
  { path: /^\/review$/, data: same, parent: toTrips, read: r => Array.isArray(r.settlements) ? { review: r as AppReview } : null },
  { path: /^\/settings$/, data: same, parent: toTrips, read: r => r.deleted === true || (typeof r.name === 'string' && r.versions) ? { settings: r as AppSettings } : null },
  { path: /^\/join\/[\w-]+$/, data: same, parent: toTrips, read: r => Array.isArray(r.candidates) && 'joined' in r ? { join: r as AppJoin } : null },
  { path: /^\/claim\/[\w-]+$/, data: same, parent: toTrips, read: r => typeof r.member_name === 'string' && 'current_name' in r ? { claim: r as AppClaim } : null },
]

const routeOf = (path: string) => ROUTES.find(route => route.path.test(path))
/** Everything else is on the website only. */
export const isInApp = (path: string): boolean => routeOf(path) !== undefined
export const dataOf = (path: string): string => routeOf(path)?.data(path) ?? path
export const parentOf = (path: string): string => routeOf(path)?.parent(path) ?? '/trips'
export const readPage = (path: string, result: Record<string, unknown>): Page | null => routeOf(path)?.read(result) ?? null
