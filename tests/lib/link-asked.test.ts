import { beforeEach, expect, it, vi } from 'vitest'

beforeEach(() => vi.resetModules())
/** As the page finds it after it was loaded again */
async function loaded() {
  vi.resetModules()
  return (await import('@/lib/link-asked')).linkAsked
}
function storage(refuses = false) {
  const kept: Record<string, string> = {}
  const no = () => { throw new Error('refused') }
  // The methods cannot be listed, as in a browser
  Object.defineProperties(kept, {
    getItem: { value: refuses ? no : (key: string) => kept[key] ?? null },
    setItem: { value: refuses ? no : (key: string, value: string) => { kept[key] = value } },
    removeItem: { value: refuses ? no : (key: string) => { delete kept[key] } },
  })
  vi.stubGlobal('sessionStorage', kept)
  return kept
}

it('remembers every member on their own, for whoever asked, also after loading again', async () => {
  storage()
  const first = await loaded()
  first.add('me', 'mom')
  first.add('me', 'dad')
  const again = await loaded()
  expect([again.has('me', 'mom'), again.has('me', 'dad'), again.has('me', 'aunt'), again.has('other', 'mom')]).toEqual([true, true, false, false])
  again.drop('me', 'dad')
  expect([again.has('me', 'mom'), again.has('me', 'dad')]).toEqual([true, false])
})
it('forgets all of them, and nothing else', async () => {
  const kept = storage()
  kept['sent:trip:x'] = '{}'
  const asked = await loaded()
  asked.add('me', 'mom')
  asked.add('me', 'dad')
  asked.forgetAll()
  expect([asked.has('me', 'mom'), asked.has('me', 'dad')]).toEqual([false, false])
  expect(Object.keys(kept)).toEqual(['sent:trip:x'])
})
it('still knows where storage is refused', async () => {
  storage(true)
  const asked = await loaded()
  asked.add('me', 'mom')
  expect(asked.has('me', 'mom')).toBe(true)
  asked.forgetAll()
  expect(asked.has('me', 'mom')).toBe(false)
})
