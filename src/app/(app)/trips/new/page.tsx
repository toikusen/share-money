import { fetchForeignRates } from '@/lib/actions/trips'
import { getAuthUser } from '@/lib/supabase/server'
import { NewTripForm } from './NewTripForm'

export default async function NewTripPage() {
  const [rates, user] = await Promise.all([fetchForeignRates(), getAuthUser()])
  return <NewTripForm rates={rates} userId={user!.id} />
}
