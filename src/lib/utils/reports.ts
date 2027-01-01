export type ReportKind = 'member' | 'expense' | 'trip' | 'activity'

/** `hours`: how long the oldest one has been waiting; null = there is none */
export type Waiting = { waiting: number; hours: number | null }

/** What whoever handles reports reads in their settings; null = it could not be read. */
export function waitingText(reports: Waiting | null): string {
  if (!reports) return '現在讀不到有幾件檢舉，請稍後再看。'
  const { waiting, hours } = reports
  if (waiting === 0) return '沒有未處理的檢舉。'
  if (hours === null) return `未處理 ${waiting} 件。`
  return `未處理 ${waiting} 件，最久的已經等了${hours < 1 ? '不到 1 小時' : hours < 48 ? ` ${hours} 小時` : ` ${Math.floor(hours / 24)} 天`}。`
}
