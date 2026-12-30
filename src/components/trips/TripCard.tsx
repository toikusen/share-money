import Link from 'next/link'
import type { Trip } from '@/types/database'
import { LedgerTypeIcon } from '@/components/trips/LedgerTypeIcon'
import { TripDates } from '@/components/trips/TripDates'

export type TripCardData = Omit<Trip, 'invite_token' | 'setting_versions'> & { members: Array<{ count: number }> }

// ponytail: 設計稿的「應收/應付」淨額欄位先跳過 —— 需要對每個帳本多查一次
// stats;等列表頁有彙總查詢再加。
export function TripCard({ trip }: { trip: TripCardData }) {
  const hasDates = !!(trip.start_date || trip.end_date)
  const memberCount = trip.members[0]?.count ?? 0

  // 有值才顯示,用 · 串接;年份由清單的分段標題寫(TripList)
  const meta = [
    hasDates ? <TripDates start={trip.start_date} end={trip.end_date} /> : trip.type === 'household' ? '長期' : '未設定日期',
    memberCount > 0 ? `${memberCount} 人` : '',
    trip.foreign_currency ?? '',
  ].filter(Boolean)

  return (
    <Link
      href={`/trips/${trip.id}`}
      className="scroll-mt-12 flex items-center gap-[12px] bg-white rounded-2xl shadow-card hover:shadow-card-hover transition-shadow p-[16px]"
    >
      <LedgerTypeIcon type={trip.type} size={38} />
      <div className="min-w-0 flex-1">
        <div className="font-semibold text-[15px] text-ink wrap-anywhere">{trip.name}</div>
        <div className="text-xs text-ink-4 mt-1">
          {meta.map((part, i) => (
            <span key={i}>
              {i > 0 && <span aria-hidden="true"> · </span>}
              {typeof part === 'string' ? <span className="whitespace-nowrap">{part}</span> : part}
            </span>
          ))}
        </div>
      </div>
      <span className="text-ink-4 shrink-0" aria-hidden="true">›</span>
    </Link>
  )
}
