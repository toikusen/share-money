import { vi } from 'vitest'
import type { Hidden } from '@/lib/utils/hide'

// Nobody hides anything, unless a test says so. What is replaced: tests/utils/hide.test.ts;
// that the lists ask for it, and fail when they cannot: tests/lib/hidden.test.ts.
vi.mock('@/lib/hidden', async () => {
  const { activitySeen, toHidden } = await import('@/lib/utils/hide')
  const nothing: Hidden = toHidden({ blocked: [], members: [], expenses: [], trips: [], entries: [] })
  return {
    loadHidden: async () => nothing,
    loadBlocked: async () => ({ people: [], reported: 0 }),
    blockedInLink: async () => false,
    hideBindings: async (_trip: string, bindings: unknown[]) => bindings,
    hideActivity: async (_trip: string, rows: Parameters<typeof activitySeen>[1]) => activitySeen(nothing, rows, { titles: [], offline: [], names: [] }),
  }
})
