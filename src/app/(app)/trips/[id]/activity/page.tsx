import { createClient, getAuthUser } from '@/lib/supabase/server'
import { hideActivity, loadHidden } from '@/lib/hidden'
import { nameSeen, tripSeen } from '@/lib/utils/hide'
import { notFound } from 'next/navigation'
import Link from 'next/link'
import { ActivityTimeline, type ActivityRow } from '@/components/trips/ActivityTimeline'

export default async function ActivityPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const [supabase, user] = await Promise.all([createClient(), getAuthUser()])

  const [hidden, { data: trip, error: tripError }, { data: memberships, error: membershipsError }, { data: logs, error: logsError }] =
    await Promise.all([
      loadHidden(),
      supabase.from('trips').select('id, name, created_by').eq('id', id).single(),
      supabase.from('trip_members').select('user_id, profiles(id, display_name)').eq('trip_id', id),
      supabase
        .from('activity_logs')
        .select('id, action, details, created_at, actor_id, actor:profiles!actor_id(display_name)')
        .eq('trip_id', id)
        .order('created_at', { ascending: false })
        .limit(50),
    ])

  if (tripError && tripError.code !== 'PGRST116') {
    console.error('Failed to load trip for activity', { tripId: id, error: tripError })
    throw new Error('無法載入帳本')
  }
  if (!trip) notFound()

  if (membershipsError) {
    console.error('Failed to load trip members for activity', { tripId: id, error: membershipsError })
    throw new Error('無法載入帳本成員')
  }

  const profileMap = new Map(
    memberships?.map(m => {
      const profile = m.profiles as unknown as { id: string; display_name: string }
      return [profile.id, nameSeen(hidden, profile.id, profile.display_name)]
    }) ?? []
  )
  const nameOf = (userId: string) => profileMap.get(userId) ?? '未知成員'

  if (logsError) {
    console.error('Failed to load activity logs', { tripId: id, error: logsError })
    throw new Error('無法載入活動紀錄')
  }

  const rows = await hideActivity(id, (logs ?? []) as unknown as ActivityRow[])

  return (
    <main className="max-w-lg mx-auto px-5 py-7">
      <div className="flex items-center gap-2.5 mb-1">
        <Link
          href={`/trips/${id}`}
          aria-label="返回帳本"
          className="p-2 -ml-2 rounded-lg text-ink-3 hover:text-ink-2 transition-colors"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </Link>
        <h1 className="text-base font-bold text-ink">操作紀錄</h1>
      </div>
      <p className="text-xs text-ink-4 mb-6 ml-[26px]">
        {tripSeen(hidden, trip).name} · 最近 {rows.length} 筆異動
      </p>

      <ActivityTimeline rows={rows} tripId={id} me={user?.id ?? ''} nameOf={nameOf} />
    </main>
  )
}
