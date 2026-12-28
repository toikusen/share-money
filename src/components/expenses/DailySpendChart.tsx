'use client'

import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { Amount } from '@/components/Amount'
import { readLedgerView, saveRail, type LedgerView } from '@/lib/ledger-view'
import type { ChartDay, DailyChart } from '@/lib/utils/daily-spend'
import { longDay, shortDay } from '@/lib/utils/datetime'

type Props = {
  tripId: string
  chart: DailyChart
  selected: string
  today: string
  /** The browser took over: time zone and saved view are known */
  ready: boolean
  onSelect: (day: string) => void
}

/** Narrowest bar that fits "12/31" and a finger, whatever the text size */
const MIN_BAR_REM = 3.25
const MIN_BAR_PX = 44
const BAR_AREA_PX = 70

const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

function barHeight(day: ChartDay, peak: ChartDay | null): number {
  if (!peak || day.spend.value <= 0) return 2
  return Math.max(5, Math.round((day.spend.value / peak.spend.value) * BAR_AREA_PX))
}

/**
 * One row of bars, one scale. When the days do not fit it scrolls sideways,
 * with half a bar at the edge to show there is more. Scrolling only looks
 * around; pressing a bar picks the day. Dark bar = most spent, filled date =
 * picked. Arrow keys move between bars, Enter picks.
 */
export function DailySpendChart({ tripId, chart, selected, today, ready, onSelect }: Props) {
  const { days, peak, tooLong, backwards } = chart
  const rail = useRef<HTMLDivElement>(null)
  /** undefined = not placed yet */
  const anchor = useRef<LedgerView['rail'] | undefined>(undefined)
  const [scrolls, setScrolls] = useState(false)
  const [focused, setFocused] = useState<string | null>(null)
  const dayKeys = days.map(d => d.key).join()

  const scrollTo = useCallback((left: number, smooth: boolean) => {
    rail.current?.scrollTo({ left, behavior: smooth && !calm() ? 'smooth' : 'instant' })
  }, [])

  const latest = useRef({ selected, today })
  useLayoutEffect(() => { latest.current = { selected, today } })

  // Runs again when bars come or go and when the width or text size changes:
  // whatever bar was at the left edge stays there.
  useLayoutEffect(() => {
    const el = rail.current
    if (!el || !ready) return
    const keys = dayKeys.split(',')

    function fit() {
      if (!el || el.clientWidth === 0) return
      const width = el.clientWidth
      const min = Math.max(MIN_BAR_PX, MIN_BAR_REM * parseFloat(getComputedStyle(document.documentElement).fontSize))
      const overflows = keys.length * min > width
      const whole = Math.max(1, Math.floor(width / min - 0.5))
      el.style.setProperty('--bar', overflows ? `${width / (whole + 0.5)}px` : '0px')
      setScrolls(overflows)
      if (!overflows) return

      const bar = el.scrollWidth / keys.length
      const { selected, today } = latest.current
      if (anchor.current === undefined) {
        const saved = readLedgerView(tripId)
        anchor.current = saved?.today === today ? saved.rail : null
      }
      const at = anchor.current ? keys.findIndex(key => key >= anchor.current!.day) : -1
      if (at >= 0) {
        scrollTo((at + anchor.current!.by) * bar, false)
        return
      }
      const index = Math.max(0, keys.indexOf(selected))
      // Today goes to the right edge, so the days before it show; others to the middle
      scrollTo(selected === today ? (index + 1) * bar - width : (index + 0.5) * bar - width / 2, false)
    }

    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(el)
    return () => observer.disconnect()
  }, [dayKeys, tripId, ready, scrollTo])

  function onScroll() {
    const el = rail.current
    if (!el || el.scrollWidth <= el.clientWidth) return
    const position = Math.max(0, el.scrollLeft / (el.scrollWidth / days.length))
    const at = Math.min(days.length - 1, Math.floor(position))
    anchor.current = { day: days[at].key, by: position - at }
    saveRail(tripId, anchor.current)
  }

  /** Scrolls only as far as needed; `center` for a bar that may be far away */
  function reveal(index: number, center = false) {
    const el = rail.current
    if (!el || el.scrollWidth <= el.clientWidth) return
    const bar = el.scrollWidth / days.length
    if (center) scrollTo((index + 0.5) * bar - el.clientWidth / 2, true)
    else if (index * bar < el.scrollLeft) scrollTo(index * bar, true)
    else if ((index + 1) * bar > el.scrollLeft + el.clientWidth) scrollTo((index + 1) * bar - el.clientWidth, true)
  }

  function onKeyDown(event: React.KeyboardEvent, index: number) {
    const to = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: days.length - 1 }[event.key]
    if (to === undefined || !days[to]) return
    event.preventDefault()
    setFocused(days[to].key)
    rail.current?.querySelectorAll('button')[to]?.focus({ preventScroll: true })
    reveal(to)
  }

  const tabStop = focused && days.some(d => d.key === focused) ? focused : selected

  return (
    <section aria-label="每日支出" className="mb-1.5">
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <h3 className="text-base text-ink">
          每日支出
          {scrolls && <span className="ml-1.5 text-sm text-ink-2">左右滑</span>}
        </h3>
        {peak && (
          <button
            type="button"
            suppressHydrationWarning
            onClick={() => { onSelect(peak.key); reveal(days.indexOf(peak), true) }}
            className="flex min-h-11 flex-wrap items-center gap-x-3 rounded-lg text-left font-semibold text-accent-deep focus-visible:outline-2 focus-visible:outline-accent"
          >
            <span className="whitespace-nowrap">{shortDay(peak.key)} 最高</span>
            <Amount rem={1}>{peak.spend.text}</Amount>
          </button>
        )}
      </div>
      {backwards && <p className="pb-1 text-sm text-ink-2 text-pretty">結束日期在開始日期之前，圖上只列有花費的日子。</p>}
      {tooLong && <p className="pb-1 text-sm text-ink-2 text-pretty">日期範圍超過一年，圖上只列有花費的日子。</p>}
      <div
        ref={rail}
        role="group"
        aria-label="選一天看明細，用左右鍵移動"
        onScroll={onScroll}
        onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(null) }}
        className="relative flex overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:thin] pointer-coarse:[scrollbar-width:none] pointer-coarse:[&::-webkit-scrollbar]:hidden"
      >
        {days.map((day, index) => {
          const isPeak = day.key === peak?.key
          const picked = day.key === selected
          return (
            <button
              key={day.key}
              type="button"
              suppressHydrationWarning
              data-day={day.key}
              data-peak={isPeak || undefined}
              tabIndex={day.key === tabStop ? 0 : -1}
              aria-pressed={picked}
              aria-label={`${day.key === today ? '今天 ' : ''}${longDay(day.key, today)}，${day.spend.text}${isPeak ? '，花最多' : ''}`}
              onClick={() => { onSelect(day.key); reveal(index) }}
              onKeyDown={event => onKeyDown(event, index)}
              className="flex min-w-11 flex-col items-center justify-end gap-1 rounded-lg focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
              // Without a measured width yet, the narrowest one: fills the row when all fit
              style={{ flex: `1 0 max(var(--bar, 0px), ${MIN_BAR_REM}rem)`, paddingTop: 2 }}
            >
              <span
                aria-hidden="true"
                className={`w-[56%] rounded-t ${isPeak ? 'bg-accent-deep' : day.spend.value > 0 ? 'bg-accent-soft' : 'bg-edge'}`}
                style={{ height: barHeight(day, peak), marginTop: BAR_AREA_PX - barHeight(day, peak) }}
              />
              <span
                aria-hidden="true"
                className={`flex min-h-[1.625rem] items-center whitespace-nowrap rounded-md px-1 text-[.9375rem] tabular-nums ${
                  picked ? 'bg-accent font-semibold text-white' : day.spend.value > 0 ? 'font-semibold text-ink-2' : 'text-ink-3'
                }`}
              >
                {shortDay(day.key)}
              </span>
            </button>
          )
        })}
      </div>
    </section>
  )
}
