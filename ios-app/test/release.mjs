/**
 * Nothing of the trial may be in the released app, and nothing real in the trial.
 *
 *   node test/release.mjs                    # builds both and looks through them
 *   node test/release.mjs <path to App.app>  # looks through what Xcode built for Release
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const [app] = process.argv.slice(2)
const mac = hostname().replace(/\.local$/, '')
const TRIAL = ['trial.test', '試用', 'http://', 'localhost', '127.0.0.1', '.local:', mac, ':3377', ':54377']
const PLIST = ['NSAppTransportSecurity', 'NSAllowsLocalNetworking', 'NSAllowsArbitraryLoads', 'NSLocalNetworkUsageDescription']
/** React and SVG name their standards by address; nothing is ever loaded from there. */
const NAMES = /http:\/\/www\.w3\.org\/[\w/]+/g

const files = dir => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => path.join(e.parentPath, e.name))
const found = (dir, words) => files(dir).flatMap(file => {
  const text = readFileSync(file, 'utf8').replace(NAMES, '')
  return words.filter(word => text.includes(word)).map(word => `${path.relative(dir, file)}: ${word}`)
})
let failures = 0
function report(name, bad) { console.log(`${bad.length ? 'FAIL' : 'PASS'} ${name}${bad.map(b => `\n     ${b}`).join('')}`); failures += bad.length }

if (app) {
  const plist = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', path.join(app, 'Info.plist')], { encoding: 'utf8' }))
  report('the page in the app has nothing of the trial', found(path.join(app, 'public'), TRIAL))
  report('its settings neither', [...PLIST.filter(key => key in plist), ...['試用'].filter(word => JSON.stringify(plist).includes(word))])
  // At the top: the manifests of the packages lie in bundles of their own and do not count
  report('it has its privacy manifest', ['PrivacyInfo.xcprivacy'].filter(name => !existsSync(path.join(app, name))).map(name => `${name} is missing`))
  const config = readFileSync(path.join(app, 'capacitor.config.json'), 'utf8')
  report('it shows its own page, not a website', JSON.parse(config).server ? [config] : [])
} else {
  for (const mode of ['trial', 'release']) execFileSync('npx', ['vite', 'build', '--mode', mode, '--logLevel', 'error'], { cwd: HERE, stdio: 'inherit' })
  report('the released page has nothing of the trial', found(path.join(HERE, 'dist/release'), TRIAL))
  const inTrial = found(path.join(HERE, 'dist/trial'), TRIAL)
  report('and the words looked for are the right ones', ['trial.test', '試用', ':3377', ':54377'].filter(word => !inTrial.some(f => f.endsWith(word))))
  report('signing in with a password is in both', ['trial', 'release'].filter(mode => !found(path.join(HERE, 'dist', mode), ['grant_type=password']).length))
  const notices = dir => ['開啟通知', '通知已開啟'].filter(word => found(path.join(HERE, dir), [word]).length)
  report('the trial, which may not get notices, does not offer them', notices('dist/trial'))
  report('the released app does', notices('dist/release').length === 2 ? [] : ['開啟通知'])
  report('the trial knows no real address', found(path.join(HERE, 'dist/trial'), ['https://sharemoney.cc', 'supabase.co']))
  report('neither knows about bank accounts', ['trial', 'release'].flatMap(mode => found(path.join(HERE, 'dist', mode), ['PaymentAccount', 'payment_account', '收款帳戶', '銀行'])))
}
process.exit(failures ? 1 : 0)
