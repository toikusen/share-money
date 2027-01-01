import Link from 'next/link'
import { fetchForeignRates } from '@/lib/actions/trips'
import { getAuthUser } from '@/lib/supabase/server'
import { NewTripForm } from './NewTripForm'

export default async function NewTripPage() {
  const [rates, user] = await Promise.all([fetchForeignRates(), getAuthUser()])
  return (
    <main className="max-w-lg mx-auto px-5 py-7">
      <div className="flex items-center gap-2.5 mb-6">
        <Link href="/trips" aria-label="返回帳本" className="p-2 -ml-2 rounded-lg text-ink-3 hover:text-ink-2 transition-colors">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </Link>
        <h1 className="text-base font-bold text-ink">新帳本</h1>
      </div>
      <NewTripForm rates={rates} userId={user!.id} />
    </main>
  )
}
