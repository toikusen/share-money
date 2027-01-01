import { ReportButton } from '@/components/reports/ReportButton'
import { BlockButton, OriginalText, UnblockButton } from './Blocking'

/** Of somebody else with an account: what is hidden, reporting, blocking and taking that back */
export function AboutMember({ tripId, member, onDone }: { tripId: string; member: { id: string; display_name: string; hidden?: boolean; blocked?: boolean }; onDone: () => void }) {
  const { id, display_name: name, hidden, blocked } = member
  return (
    <div className="flex flex-col gap-2">
      {hidden && <OriginalText kind="member" tripId={tripId} targetId={id} about={name} />}
      {blocked ? <UnblockButton userId={id} about={name} onDone={onDone} /> : <>
        <ReportButton kind="member" tripId={tripId} targetId={id} label="檢舉這位成員" />
        <BlockButton tripId={tripId} userId={id} onDone={onDone} />
      </>}
    </div>
  )
}
