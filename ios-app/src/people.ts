import type { Person } from '@/components/balance/SettlementCards'
import type { AppLedger } from '@/lib/app-ledger'

export const personIn = ({ me, members, photos }: AppLedger) => (id: string): Person => {
  const member = members.find(m => m.id === id)
  return { id, name: member?.display_name ?? '未知成員', guest: !!member?.offline_trip_id, self: id === me, photo: photos[id] ?? null }
}
