import { NewTripForm } from '@/app/(app)/trips/new/NewTripForm'
import type { AppNewTrip } from '@/lib/app-ledger'
import { useRouter } from 'next/navigation'

export function NewTrip({ data }: { data: AppNewTrip }) {
  // In place of the form: going back must not lead to an empty one.
  const { replace } = useRouter()
  return (
    <main className="mx-auto max-w-lg px-[20px] pt-4 pb-[max(2rem,env(safe-area-inset-bottom))]">
      <NewTripForm rates={data.rates} userId={data.me} goTo={replace} />
    </main>
  )
}
