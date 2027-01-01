import { readFileSync } from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'

const read = (file: string) => readFileSync(path.resolve(import.meta.dirname, '../ios/App', file), 'utf8')

it('links of the website open the released app, and not the trial', () => {
  const domains = /<key>com\.apple\.developer\.associated-domains<\/key>\s*<array>([^]*?)<\/array>/.exec(read('App/App.entitlements'))?.[1] ?? ''
  expect([...domains.matchAll(/<string>(.*?)<\/string>/g)].map(([, domain]) => domain)).toEqual(['applinks:sharemoney.cc'])
  const configurations = [...read('App.xcodeproj/project.pbxproj').matchAll(/isa = XCBuildConfiguration;([^]*?)\n\t\t\tname = (\w+);/g)]
  expect(configurations.filter(([, settings]) => settings.includes('CODE_SIGN_ENTITLEMENTS = App/App.entitlements;')).map(([, , name]) => name)).toEqual(['Release'])
})
