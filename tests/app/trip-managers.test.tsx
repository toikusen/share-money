import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }) }))
vi.mock('@/lib/actions/members', () => ({}))

import { ManagerSettings } from '@/components/trips/ManagerSettings'
import { AskToMerge, whoCanMerge } from '@/components/trips/MergeStart'
import { isFinalError, mergeError, releaseBlock } from '@/lib/utils/member-merge'

describe('whoCanMerge', () => {
  it('names the creator, and never sends anyone to a creator who is gone', () => {
    expect(whoCanMerge('小華', false)).toBe('請帳本建立者（小華）或管理者處理')
    expect(whoCanMerge(null, true)).toBe('請管理者處理')
    expect(whoCanMerge(null, false)).toContain('現在沒有人能處理')
    expect(renderToStaticMarkup(<AskToMerge creatorName="小華" managerNames={['小美']} onClose={() => {}} />)).toContain('目前的管理者：小美')
  })
})

describe('releaseBlock', () => {
  const open = { creatorGone: false, targetIsManager: false, self: false, hasPending: false }
  it('lets a manager release an ordinary member, or themselves', () => {
    expect(releaseBlock(open)).toBeNull()
    expect(releaseBlock({ ...open, self: true, targetIsManager: true })).toBeNull()
  })
  it('says why not and whom to ask', () => {
    expect(releaseBlock({ ...open, targetIsManager: true })).toMatch(/也是管理者.*請找建立者/)
    expect(releaseBlock({ ...open, hasPending: true })).toMatch(/請等他確認，或請帳本建立者解除/)
    expect(releaseBlock({ ...open, self: true, hasPending: true })).toContain('請先確認')
    const gone = releaseBlock({ creatorGone: true, targetIsManager: true, self: false, hasPending: true })
    expect(gone).toContain('不能解除')
    expect(gone).not.toMatch(/請/)
  })
  it('knows the database refusals, and does not offer to press again', () => {
    for (const message of ['TARGET_IS_MANAGER', 'TARGET_HAS_PENDING', 'OWNER_GONE']) {
      const { code, error } = mergeError({ message }, true)
      expect(code).toBe(message)
      expect(error).not.toContain('再按一次')
      expect(isFinalError(code)).toBe(true)
    }
  })
})

describe('ManagerSettings', () => {
  const html = (members: { id: string; name: string; manager: boolean }[]) =>
    renderToStaticMarkup(<ManagerSettings tripId="t1" members={members} onClose={() => {}} />)
  it('has one switch per person, on for managers', () => {
    const page = html([{ id: 'a', name: '小美', manager: true }, { id: 'b', name: '小明', manager: false }])
    expect(page.match(/role="switch"/g)).toHaveLength(2)
    expect(page.match(/checked=""/g)).toHaveLength(1)
  })
  it('explains an empty list', () => {
    expect(html([])).toContain('還沒有可以設定的人')
  })
})
