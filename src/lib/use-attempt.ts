import { useState } from 'react'
import type { Stamp, Versions } from '@/lib/utils/setting'

/** Sends one content of a form; `post` hands the stamp to the write. */
export type Attempt = <Reply extends object>(content: unknown, post: (stamp: Stamp) => Promise<Reply>) => Promise<Reply>

/** Keeps the numbers of everything one form sends, from the versions it was opened with. */
export function newAttempt(opened: Versions | undefined): Attempt {
  let versions = opened
  let requestId = ''
  let last = ''
  let earlier: string[] = []

  return async (content, post) => {
    const sent = JSON.stringify(content)
    // The same again keeps its number, so that it is known to be saved already.
    if (!requestId || sent !== last) {
      if (requestId) earlier = [...earlier, requestId]
      requestId = crypto.randomUUID()
      last = sent
    }
    // Without versions (a database from before 0036) the server refuses.
    const reply = await post({ requestId, versions: versions as Versions, earlier })
    // Saved, or blocked by something the user now knows about: the next one is
    // new and starts from there.
    if ('versions' in reply && reply.versions) {
      versions = { ...versions, ...reply.versions }
      earlier = [...earlier, requestId]
      requestId = ''
    }
    return reply
  }
}

/** One for as long as the form is open: refreshed data does not change what it was opened with. */
export function useAttempt(versions: Versions | undefined): Attempt {
  const [attempt] = useState(() => newAttempt(versions))
  return attempt
}
