import { describe, it, expect } from 'vitest'
import { mapRpcError } from '@/lib/utils/rpc-error'

// Messages as Postgres 17 raises them (captured from a local run of the migrations).
const SPLIT_FK = 'insert or update on table "expense_splits" violates foreign key constraint "expense_splits_user_id_fkey"'
const PAYER_FK = 'insert or update on table "expenses" violates foreign key constraint "expenses_paid_by_fkey"'

describe('mapRpcError', () => {
  it('maps known RPC codes', () => {
    expect(mapRpcError({ message: 'SPLIT_SUM_MISMATCH' })).toBe('分擔金額總和不等於費用金額')
  })

  // A form still open from before someone joined as that 臨時成員. Used to say
  // 「你不是此帳本成員」, because NOT_MEMBER matched first.
  it('tells a vanished payer or split member apart from NOT_MEMBER', () => {
    expect(mapRpcError({ message: 'PAID_BY_NOT_MEMBER' })).toMatch(/^付款人.*請重新整理$/)
    expect(mapRpcError({ message: 'SPLIT_USER_NOT_MEMBER' })).toMatch(/^有分擔成員.*請重新整理$/)
    expect(mapRpcError({ message: 'NOT_MEMBER' })).toBe('你不是此帳本成員')
  })

  // A 臨時成員 deleted between opening the form and saving: the RPC passed its
  // membership check, then the insert hit the foreign key on the gone profile.
  it('tells the user a member was just deleted when a split hits the FK', () => {
    expect(mapRpcError({ code: '23503', message: SPLIT_FK })).toBe('這位成員已被刪除，請重新整理')
  })

  it('does the same when the payer was just deleted', () => {
    expect(mapRpcError({ code: '23503', message: PAYER_FK })).toBe('這位成員已被刪除，請重新整理')
  })

  it('leaves other foreign key errors alone', () => {
    const other = 'insert or update on table "expenses" violates foreign key constraint "expenses_trip_id_fkey"'
    expect(mapRpcError({ code: '23503', message: other })).toBe(other)
  })

  it('passes unknown messages through', () => {
    expect(mapRpcError({ message: 'boom' })).toBe('boom')
  })
})
