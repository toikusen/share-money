import { hostname } from 'node:os'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { UserConfig } from 'vite'
import tailwind from '@tailwindcss/postcss'

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url))

/** The public addresses the website itself is deployed with. */
function released() {
  const toml = readFileSync(here('../wrangler.toml'), 'utf8')
  const value = (name: string) => new RegExp(`^${name} = "([^"]+)"`, 'm').exec(toml)?.[1] ?? ''
  return { site: value('NEXT_PUBLIC_SITE_URL'), auth: value('NEXT_PUBLIC_SUPABASE_URL'), key: value('NEXT_PUBLIC_SUPABASE_ANON_KEY') }
}

/** This Mac, as an iPhone on the same Wi-Fi finds it; see trial/server.mjs. */
function onThisMac() {
  const host = process.env.TRIAL_HOST ?? `${hostname().replace(/\.local$/, '')}.local`
  return { site: `http://${host}:3377`, auth: `http://${host}:54377`, key: 'trial' }
}

/** Names and addresses that only exist on a local network; an iPhone's hotspot gives out 172.20.10.x. */
const LOCAL = /^http:\/\/(localhost|[\w-]+\.local|10(\.\d+){3}|172\.(1[6-9]|2\d|3[01])(\.\d+){2}|192\.168(\.\d+){2}):\d+$/

export default function config({ mode }: { mode: string }): UserConfig {
  if (mode !== 'trial' && mode !== 'release') throw new Error('Build with --mode trial or --mode release')
  const trial = mode === 'trial'
  // For test/browser.mjs: what the trial leaves out, as the released app has it, and still nothing but this Mac.
  const whole = trial && process.env.TRIAL_WHOLE === '1'
  const { site, auth, key } = trial ? onThisMac() : released()
  // A trial must never reach real ledgers, and the released app nothing but them.
  for (const address of [site, auth]) {
    if (trial ? !LOCAL.test(address) : !address.startsWith('https://')) throw new Error(`Not an address for ${mode}: ${address}`)
  }
  if (!key) throw new Error('No public key')
  const csp = `default-src 'self'; connect-src 'self' ${site} ${auth}; img-src 'self' blob: data: https://*.googleusercontent.com; style-src 'self' 'unsafe-inline'`

  return {
    root: here('.'),
    build: { outDir: here(`dist/${mode}${whole ? '-whole' : ''}`), emptyOutDir: true, target: 'safari16' },
    define: {
      __TRIAL__: String(trial && !whole),
      __SITE__: JSON.stringify(site),
      __AUTH__: JSON.stringify(auth),
      __KEY__: JSON.stringify(key),
    },
    css: { postcss: { plugins: [tailwind({ base: here('.') }) as never] } },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: [
        { find: 'next/link', replacement: here('src/stand-ins/next-link.tsx') },
        { find: 'next/navigation', replacement: here('src/stand-ins/next-navigation.ts') },
        { find: 'next/image', replacement: here('src/stand-ins/next-image.tsx') },
        { find: '@/components/balance/RecipientAccountNote', replacement: here('src/stand-ins/recipient-account-note.ts') },
        { find: '@/lib/app-update', replacement: here('src/stand-ins/app-update.ts') },
        { find: '@/lib/push-client', replacement: here('src/stand-ins/push-client.ts') },
        { find: '@/lib/recorded', replacement: here('src/stand-ins/recorded.ts') },
        { find: '@/lib/words', replacement: here('src/stand-ins/words.ts') },
        { find: '@/lib/site-fetch', replacement: here('src/stand-ins/site-fetch.ts') },
        { find: /^@app\//, replacement: here('src/') },
        { find: /^@\//, replacement: here('../src/') },
      ],
    },
    plugins: [{ name: 'csp', transformIndexHtml: html => html.replace('<!--csp-->', `<meta http-equiv="Content-Security-Policy" content="${csp}" />`) }],
  }
}
