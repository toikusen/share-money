'use client'

import { useState } from 'react'
import { unstable_rethrow } from 'next/navigation'
import { UNSURE } from '@/lib/utils/rpc-outcome'
import { GIVE_UP_AFTER_MS } from '@/lib/write'

/**
 * A form for a server action that ends in a redirect. Without an answer the page
 * stays and says so; all of these may be sent again safely.
 */
export function SafeForm({ action, className, children }: { action: () => Promise<void>; className?: string; children: React.ReactNode }) {
  const [error, setError] = useState<string | null>(null)

  async function submit() {
    setError(null)
    if (!navigator.onLine) { setError('現在沒有網路，沒有送出。連上網路後可以再試一次。'); return }
    const timer = setTimeout(() => setError(`等太久沒有回應，${UNSURE}`), GIVE_UP_AFTER_MS)
    try {
      await action()
    } catch (error) {
      unstable_rethrow(error)
      setError(UNSURE)
    } finally {
      clearTimeout(timer)
    }
  }

  return (
    <form onSubmit={e => { e.preventDefault(); void submit() }} className={className}>
      {error && (
        <div role="alert" className="mb-3 rounded-xl bg-owe/5 px-3.5 py-3 text-base text-ink">
          <p className="text-pretty">{error}</p>
          <button type="button" onClick={() => window.location.reload()} className="mt-1 min-h-11 px-3 font-semibold text-accent-deep">重新整理</button>
        </div>
      )}
      {children}
    </form>
  )
}
