import { beforeEach, expect, it } from 'vitest'
import { createPlaces } from '../src/places'

/** The history of a browser and one page that is as long as its content */
function phone() {
  const entries: { state: unknown }[] = [{ state: 'first' }]
  let now = 0, y = 0, longest = 2_000, hide = () => {}
  const history = {
    scrollRestoration: 'auto' as ScrollRestoration,
    get state() { return entries[now].state },
    replaceState(state: unknown) { entries[now].state = state },
  }
  const scroll = (to: number) => { y = Math.min(to, longest) }
  const places = createPlaces({ history, at: () => y, to: scroll })
  return {
    places, history, scroll,
    get y() { return y },
    /** The content is drawn, `length` is how far it can be scrolled */
    show(length = 2_000) { hide(); longest = length; scroll(y); hide = places.shown() },
    hide() { hide(); hide = () => {}; longest = 0; scroll(y) },
    open() { entries.splice(++now, Infinity, { state: null }); places.moved() },
    replace() { entries[now] = { state: null }; places.moved() },
    back() { now--; places.moved() },
    /** The address is another one, and nobody was told yet */
    openUntold() { entries.splice(++now, Infinity, { state: null }) },
  }
}
let app: ReturnType<typeof phone>
beforeEach(() => { app = phone(); app.show() })

it('a page that is opened starts at the top, and going back leads to where it was left', () => {
  app.scroll(700); app.open(); app.show()
  expect(app.y).toBe(0)
  app.scroll(300); app.open(); app.show()
  expect(app.y).toBe(0)
  app.scroll(50); app.back(); app.show()
  expect(app.y).toBe(300)
  app.back(); app.show()
  expect(app.y).toBe(700)
})
it('the same page opened again starts at the top', () => {
  app.open(); app.show(); app.scroll(300); app.back(); app.show(); app.open(); app.show()
  expect(app.y).toBe(0)
})
it('a page in place of another starts at the top, and the one before is still known', () => {
  app.scroll(700); app.open(); app.show(); app.scroll(300); app.replace(); app.show()
  expect(app.y).toBe(0)
  app.back(); app.show()
  expect(app.y).toBe(700)
})
it('waits for the content, also when it is left again before that', () => {
  app.scroll(700); app.open(); app.show(); app.back()
  app.hide()
  expect(app.y).toBe(0)
  app.open(); app.show(); app.back(); app.hide(); app.show()
  expect(app.y).toBe(700)
})
it('content that goes and comes back, as on the page without a connection, stays where it was', () => {
  app.scroll(700); app.hide(); app.show()
  expect(app.y).toBe(700)
})
it('ends at the end of what has become shorter', () => {
  app.scroll(700); app.open(); app.show(); app.back(); app.show(200)
  expect(app.y).toBe(200)
})
it('pulled down further than the top is the top', () => {
  app.scroll(-60); app.open(); app.show(); app.back(); app.show()
  expect(app.y).toBe(0)
})
it('is forgotten for whoever comes next, also by what is still on the screen', () => {
  app.scroll(700); app.open(); app.show(); app.back(); app.show()
  app.places.forget()
  app.hide(); app.show()
  expect(app.y).toBe(0)
  app.scroll(400); app.open(); app.show(); app.places.forget(); app.back(); app.show()
  expect(app.y).toBe(0)
})
it('the browser never scrolls by itself, and the first page stays the first', () => {
  expect([app.history.state, app.history.scrollRestoration]).toEqual(['first', 'manual'])
  app.history.scrollRestoration = 'auto'
  app.open()
  expect([typeof app.history.state, app.history.scrollRestoration]).toEqual(['string', 'manual'])
  expect(app.history.state).not.toBe('first')
})
it('a page that is drawn before the browser says that it was opened starts at the top, and both are found again', () => {
  app.scroll(700); app.openUntold(); app.show()
  expect(app.y).toBe(0)
  app.scroll(120); app.places.moved()
  expect(app.y).toBe(120)
  app.open(); app.show(); app.back(); app.show()
  expect(app.y).toBe(120)
  app.back(); app.show()
  expect(app.y).toBe(700)
})
