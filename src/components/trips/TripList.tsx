import { TripCard, type TripCardData } from '@/components/trips/TripCard'
import { groupTripsByYear } from '@/lib/utils/trip-dates'

/** The ledgers by year. The heading of the year on screen stays at the top until the next one pushes it out. */
export function TripList({ trips }: { trips: TripCardData[] }) {
  return (
    <div className="-mt-2 flex flex-col gap-2">
      {groupTripsByYear(trips).map(({ year, trips }) => (
        <section key={year}>
          {/* As wide as the page, or the shadows of the cards show beside it */}
          <h2 className="sticky top-0 z-10 mx-[-20px] bg-surface px-[20px] py-2 text-base font-semibold text-accent-deep">
            {year === null ? '沒有日期' : `${year} 年`}
          </h2>
          <div className="flex flex-col gap-2.5">
            {trips.map(trip => <TripCard key={trip.id} trip={trip} />)}
          </div>
        </section>
      ))}
    </div>
  )
}
