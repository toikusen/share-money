import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'

const at = (file: string) => path.resolve(import.meta.dirname, '../ios/App', file)
const read = (file: string) => readFileSync(at(file), 'utf8')
const swift = readdirSync(at('App')).filter(file => file.endsWith('.swift')).map(file => read(`App/${file}`)).join('\n')
const manifest = read('App/PrivacyInfo.xcprivacy')

/** Apple's list, 2027-01: developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api */
const NEED_A_REASON = {
  UserDefaults: /\bUserDefaults\b/,
  FileTimestamp: /creationDate|modificationDate|contentModificationDateKey|creationDateKey|\b[fl]?stat(at)?\(|getattrlist/,
  SystemBootTime: /systemUptime|mach_absolute_time/,
  DiskSpace: /volumeAvailableCapacity|volumeTotalCapacity|systemFreeSize|systemSize|statv?fs\(/,
  ActiveKeyboards: /activeInputModes/,
}

it('gives Apple a reason for every interface of the iPhone that needs one, and for no other', () => {
  const used = Object.entries(NEED_A_REASON).filter(([, uses]) => uses.test(swift)).map(([name]) => `NSPrivacyAccessedAPICategory${name}`)
  expect([...manifest.matchAll(/<string>(NSPrivacyAccessedAPICategory\w+)<\/string>/g)].map(m => m[1])).toEqual(used)
  expect(manifest).toContain('<string>CA92.1</string>')
})

it('goes into the app itself, not only into the folder', () => {
  const resources = /Begin PBXResourcesBuildPhase section([^]*?)End PBXResourcesBuildPhase/.exec(read('App.xcodeproj/project.pbxproj'))?.[1]
  expect(resources).toContain('PrivacyInfo.xcprivacy in Resources')
})

it('asks for no camera, as there is no place in the app to choose a photo', () => {
  for (const file of ['App/Info.plist', 'App/Info-Trial.plist']) expect(read(file)).not.toMatch(/NS(Camera|PhotoLibrary\w*|Microphone)UsageDescription/)
  // The only place with a photo is on the website: the app always hands over `share`.
  expect(readFileSync(path.resolve(import.meta.dirname, '../src/Members.tsx'), 'utf8')).toContain('share={share}')
  expect(readFileSync(path.resolve(import.meta.dirname, '../../src/components/trips/TripMembers.tsx'), 'utf8')).toMatch(/!share && \(\s*<AvatarEditor/)
})
