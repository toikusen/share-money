/**
 * Backports facebook/react#36134 into the React build bundled with Next 16.2.x.
 *
 * Without it, data that arrives while React is rendering can leave a router
 * update suspended forever: a server action succeeds but the page keeps showing
 * the old amounts until some other update happens. Next ships the fix from
 * 16.3.0, so delete this script and the postinstall hook once we are on it.
 *
 * Runs on postinstall. Throws when the code is neither broken nor fixed in the
 * way we know, so a Next upgrade cannot silently ship without the fix.
 */
import { createRequire } from 'node:module'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const nextDir = path.dirname(createRequire(import.meta.url).resolve('next/package.json'))
const file = path.join(nextDir, 'dist/compiled/react-dom/cjs/react-dom-client.production.js')

const BROKEN = '0 === (executionContext & 2) && prepareFreshStack(root, 0)'
const FIXED = `0 === (executionContext & 2)
        ? prepareFreshStack(root, 0)
        : (workInProgressRootPingedLanes |= pingedLanes)`

const source = readFileSync(file, 'utf8')
if (source.includes(FIXED)) {
  console.log('patch-next-react: fix already present')
} else if (source.split(BROKEN).length === 2) {
  // Replace the file instead of writing into it: pnpm may hard-link it to its shared store.
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, source.replace(BROKEN, FIXED))
  renameSync(temp, file)
  console.log('patch-next-react: applied facebook/react#36134')
} else {
  throw new Error(`patch-next-react: unexpected code in ${file}. Check whether this Next version still needs facebook/react#36134.`)
}
