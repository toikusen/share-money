import type { Person } from '@/components/balance/SettlementCards'
import type { AppLedger } from '@/lib/app-ledger'

export const personIn = ({ me, members, photos }: AppLedger) => (id: string): Person => {
  const member = members.find(m => m.id === id)
  return { id, name: member?.display_name ?? '未知成員', guest: !!member?.offline_trip_id, self: id === me, photo: photos[id] ?? null }
}

/** The name somebody new gets when they gave none (migration 0038) */
export const isUnnamed = (id: string, name: string | null | undefined): boolean => name === `新成員 ${id.slice(0, 4)}`
