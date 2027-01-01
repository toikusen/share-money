import { ReportButton } from '@/components/reports/ReportButton'
import { BlockButton, OriginalText, UnblockButton } from './Blocking'

type Props = { tripId: string; member: { id: string; display_name: string; hidden?: boolean; blocked?: boolean }; onDone: () => void }

/** The name that is hidden, and for who was only reported the way back. Unblocking is a button of its own. */
export function HiddenName({ tripId, member: { id, display_name: name, blocked }, onDone }: Props) {
  return (
    <div className="flex flex-wrap gap-x-2">
      <OriginalText kind="member" tripId={tripId} targetId={id} about={name} />
      {!blocked && <UnblockButton userId={id} about={name} reported onDone={onDone} />}
    </div>
  )
}

/** Of somebody else with an account: what is hidden, reporting, blocking and taking that back */
export function AboutMember({ tripId, member, onDone }: Props) {
  const { id, display_name: name, hidden, blocked } = member
  return (
    <div className="flex flex-col gap-2">
      {hidden && <HiddenName tripId={tripId} member={member} onDone={onDone} />}
      {blocked ? <UnblockButton userId={id} about={name} onDone={onDone} /> : <>
        <ReportButton kind="member" tripId={tripId} targetId={id} label="檢舉這位成員" />
        <BlockButton tripId={tripId} userId={id} onDone={onDone} />
      </>}
    </div>
  )
}
