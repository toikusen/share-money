import { describe, it, expect } from 'vitest'
import { formatActivityText } from '@/lib/utils/activity'
import type { ActivityEvent } from '@/types/database'

const names: Record<string, string> = { u1: '小明', u2: '小華' }
const nameOf = (id: string) => names[id] ?? '未知成員'

function fmt(event: ActivityEvent, actor = '小明') {
  return formatActivityText(event, actor, nameOf)
}

describe('formatActivityText', () => {
  it('trip.created', () => {
    expect(fmt({ action: 'trip.created', details: {} })).toBe('小明 建立了帳本')
  })

  it('member.joined', () => {
    expect(fmt({ action: 'member.joined', details: {} }, '小美')).toBe('小美 加入了帳本')
  })

  it('trip.rate_updated', () => {
    expect(fmt({ action: 'trip.rate_updated', details: { old_rate: 0.218, new_rate: 0.22 } }))
      .toBe('小明 將匯率從 0.218 改為 0.22')
  })

  it('expense.created formats JPY amount', () => {
    expect(fmt({ action: 'expense.created', details: { title: '晚餐', amount: 1500, currency: 'JPY' } }))
      .toBe('小明 新增了『晚餐』 ¥1,500')
  })

  it('expense.deleted formats TWD amount', () => {
    expect(fmt({ action: 'expense.deleted', details: { title: '車票', amount: 120, currency: 'TWD' } }))
      .toBe('小明 刪除了『車票』 NT$120.00')
  })

  it('expense.approved', () => {
    expect(fmt({ action: 'expense.approved', details: { title: '晚餐', amount: 1500, currency: 'JPY' } }, '小華'))
      .toBe('小華 確認了『晚餐』 ¥1,500')
  })

  it('expense.rejected', () => {
    expect(fmt({ action: 'expense.rejected', details: { title: '晚餐', amount: 1500, currency: 'JPY' } }, '小華'))
      .toBe('小華 拒絕了『晚餐』 ¥1,500')
  })

  describe('expense.updated', () => {
    it('amount change (currency always included alongside amount)', () => {
      expect(fmt({
        action: 'expense.updated',
        details: {
          title: '晚餐',
          old: { amount: 1200, currency: 'JPY' },
          new: { amount: 1500, currency: 'JPY' },
        },
      }, '小華')).toBe('小華 編輯了『晚餐』：金額從 ¥1,200 改為 ¥1,500')
    })

    it('title change', () => {
      expect(fmt({
        action: 'expense.updated',
        details: { title: '晚餐', old: { title: '晚飯' }, new: { title: '晚餐' } },
      })).toBe('小明 編輯了『晚餐』：名稱從『晚飯』改為『晚餐』')
    })

    it('paid_by change resolves member names', () => {
      expect(fmt({
        action: 'expense.updated',
        details: { title: '晚餐', old: { paid_by: 'u1' }, new: { paid_by: 'u2' } },
      })).toBe('小明 編輯了『晚餐』：付款人從 小明 改為 小華')
    })

    it('paid_at change uses expense datetime formatting', () => {
      expect(fmt({
        action: 'expense.updated',
        details: {
          title: '晚餐',
          old: { paid_at: '2026-06-10T10:00:00+00:00' },
          new: { paid_at: '2026-06-11T11:30:00+00:00' },
        },
      })).toBe('小明 編輯了『晚餐』：付款時間從 2026/06/10 18:00 改為 2026/06/11 19:30')
    })

    it('splits change renders a generic message', () => {
      expect(fmt({
        action: 'expense.updated',
        details: {
          title: '晚餐',
          old: { splits: [{ user_id: 'u1', amount: 1500 }] },
          new: { splits: [{ user_id: 'u1', amount: 750 }, { user_id: 'u2', amount: 750 }] },
        },
      })).toBe('小明 編輯了『晚餐』：調整了分擔方式')
    })

    it('multiple changes joined with 、', () => {
      expect(fmt({
        action: 'expense.updated',
        details: {
          title: '晚餐',
          old: { amount: 1200, currency: 'JPY', splits: [{ user_id: 'u1', amount: 1200 }] },
          new: { amount: 1500, currency: 'JPY', splits: [{ user_id: 'u2', amount: 1500 }] },
        },
      })).toBe('小明 編輯了『晚餐』：金額從 ¥1,200 改為 ¥1,500、調整了分擔方式')
    })
  })

  describe('settlement activity', () => {
    const nameOf = (id: string) => (id === 'u2' ? '小華' : id)

    it('formats settlement.created', () => {
      const text = formatActivityText(
        { action: 'settlement.created', details: { amount: 500, currency: 'TWD', to_user: 'u2' } },
        '小明',
        nameOf,
      )
      expect(text).toBe('小明 記錄了還款 NT$500.00 給 小華')
    })

    it('formats settlement.confirmed', () => {
      const text = formatActivityText(
        { action: 'settlement.confirmed', details: { amount: 500, currency: 'TWD', from_user: 'u2' } },
        '小明',
        nameOf,
      )
      expect(text).toBe('小明 確認了 小華 的還款 NT$500.00')
    })

    it('formats settlement.rejected', () => {
      const text = formatActivityText(
        { action: 'settlement.rejected', details: { amount: 500, currency: 'TWD', from_user: 'u2' } },
        '小明',
        nameOf,
      )
      expect(text).toBe('小明 拒絕了 小華 的還款 NT$500.00')
    })

    it('formats settlement.deleted', () => {
      const text = formatActivityText(
        { action: 'settlement.deleted', details: { title: '還款', amount: 1000, currency: 'JPY', to_user: 'u2' } },
        '小明',
        nameOf,
      )
      expect(text).toBe('小明 刪除了給 小華 的還款 ¥1,000')
    })
  })

  describe('offline member activity', () => {
    const nameOf = () => 'unused'
    const names = (id: string) => ({ me: '小明', mom: '媽媽', bob: '小華' })[id] ?? '未知成員'

    it('settlement.created names the offline payer when it is not the actor', () => {
      expect(formatActivityText(
        { action: 'settlement.created', details: { amount: 500, currency: 'TWD', to_user: 'me', from_user: 'mom' } },
        '小明', names, 'me',
      )).toBe('小明 記錄了 媽媽 還款 NT$500.00 給 小明')
    })

    it('settlement.created keeps the old sentence when the actor paid (or from_user is absent)', () => {
      expect(formatActivityText(
        { action: 'settlement.created', details: { amount: 500, currency: 'TWD', to_user: 'mom', from_user: 'me' } },
        '小明', names, 'me',
      )).toBe('小明 記錄了還款 NT$500.00 給 媽媽')
      expect(formatActivityText(
        { action: 'settlement.created', details: { amount: 500, currency: 'TWD', to_user: 'bob' } },
        '小明', names, 'me',
      )).toBe('小明 記錄了還款 NT$500.00 給 小華')
    })

    it('settlement.deleted names the offline payer', () => {
      expect(formatActivityText(
        { action: 'settlement.deleted', details: { title: '還款', amount: 500, currency: 'TWD', to_user: 'me', from_user: 'mom' } },
        '小明', names, 'me',
      )).toBe('小明 刪除了 媽媽 給 小明 的還款 NT$500.00')
    })

    it('formats member.added_offline from the name snapshot', () => {
      expect(formatActivityText(
        { action: 'member.added_offline', details: { offline_id: 'o1', name: '媽媽' } }, '小明', nameOf,
      )).toBe('小明 新增了臨時成員「媽媽」')
    })

    it('formats member.renamed_offline with old and new names', () => {
      expect(formatActivityText(
        { action: 'member.renamed_offline', details: { offline_id: 'o1', old_name: '媽媽', name: '媽媽（台中）' } }, '小明', nameOf,
      )).toBe('小明 將「媽媽」改名為「媽媽（台中）」')
    })

    it('formats member.removed_offline', () => {
      expect(formatActivityText(
        { action: 'member.removed_offline', details: { offline_id: 'o1', name: '媽媽' } }, '小明', nameOf,
      )).toBe('小明 刪除了臨時成員「媽媽」')
    })

    it('formats member.bound for a fresh bind and a merge', () => {
      expect(formatActivityText(
        { action: 'member.bound', details: { offline_name: '媽媽', user_id: 'u1', merged: false } }, '王小明', nameOf,
      )).toBe('王小明 綁定為「媽媽」')
      expect(formatActivityText(
        { action: 'member.bound', details: { offline_name: '媽媽', user_id: 'u1', merged: true } }, '王小明', nameOf,
      )).toBe('王小明 合併了「媽媽」的帳目')
    })

    it('names who became a manager and who no longer is', () => {
      expect(fmt({ action: 'member.manager_added', details: { user_id: 'u2' } })).toBe('小明 把 小華 設為管理者')
      expect(fmt({ action: 'member.manager_removed', details: { user_id: 'u2' } })).toBe('小明 取消了 小華 的管理者身分')
    })
    it('formats member.unbound from the name snapshot', () => {
      expect(formatActivityText(
        { action: 'member.unbound', details: { offline_name: '媽媽', user_id: 'u1' } }, '王小美', nameOf,
      )).toBe('王小美 解除了「媽媽」的綁定')
    })

    it('names the account when the creator merged someone else, not when it is the actor', () => {
      const event = { action: 'member.bound', details: { offline_name: '媽媽', user_id: 'u1', merged: true } } as const
      expect(formatActivityText(event, '王小美', nameOf, 'creator')).toBe(`王小美 把「媽媽」的帳目合併到 ${nameOf()}`)
      expect(formatActivityText(event, '王小明', nameOf, 'u1')).toBe('王小明 合併了「媽媽」的帳目')
    })

    it('says what an undone merge left alone', () => {
      const details = { offline_name: '媽媽', user_id: 'u1', offline_id: 'o', merged: true, restored: 3 } as const
      expect(formatActivityText(
        { action: 'member.unbound', details: { ...details, changed: [{ expense_id: 'e', title: '晚餐' }], deleted: 2 } }, '王小美', nameOf, 'creator',
      )).toBe(`王小美 復原了合併，「媽媽」和 ${nameOf()} 分開記帳；1 筆改過的帳沒有動：『晚餐』；2 筆已經刪除`)
      expect(formatActivityText(
        { action: 'member.unbound', details: { ...details, changed: [], deleted: 0 } }, '王小美', nameOf, 'u1',
      )).toBe('王小美 復原了合併，「媽媽」和 自己 分開記帳')
    })
  })
})
