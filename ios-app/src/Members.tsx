import { TripMembers } from '@/components/trips/TripMembers'
import type { AppMembers } from '@/lib/app-ledger'
import { native } from './native'

/** The link as this app knows the website; what it does not know it does not open either (invite.ts). */
const share = (url: string) => native.share({ url: __SITE__ + new URL(url).pathname }).then(() => true, () => false)

/** 成員: who is in the ledger, and what the caller may do about it. */
export function Members({ data }: { data: AppMembers }) {
  return (
    <main className="mx-auto max-w-lg px-[20px] pt-4 pb-[max(2rem,env(safe-area-inset-bottom))] text-ink">
      <TripMembers
        tripId={data.trip.id}
        members={data.members}
        currentUserId={data.me}
        inviteUrl={data.inviteUrl}
        creatorId={data.trip.created_by}
        canManage={data.canManage}
        pendingReceivers={data.pendingReceivers}
        photos={data.photos}
        bindings={data.bindings}
        share={share}
      />
    </main>
  )
}
