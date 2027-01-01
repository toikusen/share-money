/**
 * screenshots.mjs <udid> <derived data> <empty folder>
 * The pictures for the App Store, from the trial app and its made-up people, on a simulator prepared as for run.mjs.
 * JPEG, as Apple takes none with transparency. Which sizes: docs/store-listing.md.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** iPhone with Dynamic Island, medium and large, upright; App Store Connect Help, 2027-01-01 */
const SIZES = ['1179x2556', '1206x2622', '1260x2736', '1290x2796', '1320x2868']
const [udid, derived, folder] = process.argv.slice(2)
if (!folder) { console.error('screenshots.mjs <udid> <derived data> <empty folder>'); process.exit(2) }
mkdirSync(folder, { recursive: true })
if (readdirSync(folder).length) { console.error(`${folder} is not empty`); process.exit(2) }

const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { stdio: 'ignore' })
simctl('status_bar', udid, 'override', '--time', '9:41', '--batteryState', 'charged', '--batteryLevel', '100', '--cellularBars', '4', '--wifiBars', '3')
let run
try {
  run = spawnSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'run.mjs'), udid, derived, folder], { stdio: 'inherit', env: { ...process.env, LOOK: 'light', ONLY: 'testStorePictures', STORE: '1' } })
} finally { simctl('status_bar', udid, 'clear') }

const pictures = readdirSync(folder).filter(file => /^\d-.*\.png$/.test(file)).sort()
let wrong = run.status !== 0 || pictures.length !== 6
for (const file of pictures) {
  const from = path.join(folder, file), to = from.replace(/-light\.png$/, '.jpg')
  execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', 'best', from, '--out', to], { stdio: 'ignore' })
  rmSync(from)
  const [width, height] = ['pixelWidth', 'pixelHeight'].map(what => /: (\d+)/.exec(execFileSync('sips', ['-g', what, to], { encoding: 'utf8' }))[1])
  const good = SIZES.includes(`${width}x${height}`)
  wrong ||= !good
  console.log(`${good ? 'ok   ' : 'WRONG'} ${to} ${width}x${height}`)
}
if (wrong) console.error(`Not complete: ${pictures.length} of 6 pictures`)
process.exit(wrong ? 1 : 0)
