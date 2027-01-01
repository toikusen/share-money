import { registerPlugin, type PluginListenerHandle } from '@capacitor/core'

export type Bar = {
  title: string
  /** What the button on the left says; empty = none */
  left: string
  /** The left button is an arrow back, not a word like 取消 */
  arrow: boolean
  /** Swiping from the edge goes back */
  swipe: boolean
  /** Pulling the page down reads it again */
  pull: boolean
}
export type Phone = { version: string; environment: 'sandbox' | 'production'; google: boolean; apple: boolean }
export type Permission = 'granted' | 'denied' | 'prompt'

/** ios/App/App/ShellPlugin.swift */
export type Native = {
  setBar(bar: Bar): Promise<void>
  /** What was pulled down has been read, or not: puts away what turns. */
  pullDone(): Promise<void>
  /** The short vibration of iOS for something that worked. None when it is turned off on the iPhone. */
  vibrate(): Promise<void>
  /** The Keychain of this device. `value` is missing when there is none; fails when it cannot be read. */
  read(key: { key: string }): Promise<{ value?: string }>
  write(entry: { key: string; value: string }): Promise<void>
  erase(key: { key: string }): Promise<void>
  /** Files only this app can read, and not while the phone is locked. `name`: the id of a ledger, or `trips`. */
  keptNames(): Promise<{ names: string[] }>
  /** `value` is missing when there is none; fails when it cannot be read, as while the phone is locked. */
  readKept(file: { name: string }): Promise<{ value?: string }>
  writeKept(file: { name: string; value: string }): Promise<void>
  /** Without a name all of them. Fails unless they are gone. */
  eraseKept(file: { name?: string }): Promise<void>
  phone(): Promise<Phone>
  noticePermission(): Promise<{ state: Permission }>
  askForNotices(): Promise<{ state: Permission }>
  /** The settings of the iPhone, where the notices of this app are. Fails when they do not open. */
  openSettings(): Promise<void>
  /** Resolves to the token of this phone, as hexadecimal digits */
  registerForNotices(): Promise<{ token: string }>
  unregisterForNotices(): Promise<void>
  signInWithGoogle(options: { nonce: string }): Promise<{ idToken: string }>
  /** `code` and `name` are empty when Apple gave none; the name comes only the first time. `user`: Apple's id for the person. */
  signInWithApple(options: { nonce: string }): Promise<{ idToken: string; code: string; name: string; user: string }>
  /** Whether that person still lets this app sign them in. Fails when Apple cannot say. */
  appleState(options: { user: string }): Promise<{ state: 'authorized' | 'revoked' | 'notFound' | 'unknown' }>
  /** Opens the share sheet with a link. Resolves once it is open, whatever is chosen there. */
  share(what: { url: string }): Promise<void>
  addListener(event: 'left', then: () => void): Promise<PluginListenerHandle>
  /** The page was pulled down. It turns until `pullDone`. */
  addListener(event: 'pulled', then: () => void): Promise<PluginListenerHandle>
  /** Somebody stopped using Apple for this app, in the settings of the iPhone */
  addListener(event: 'appleRevoked', then: () => void): Promise<PluginListenerHandle>
  /** A link of our website was tapped outside of the app */
  addListener(event: 'link', then: (link: { url: string }) => void): Promise<PluginListenerHandle>
  /** `opened`: tapped. Otherwise it came while the app was open, and nothing was shown. */
  addListener(event: 'notice', then: (notice: { url: string; opened: boolean }) => void): Promise<PluginListenerHandle>
}

export const native = registerPlugin<Native>('Shell')
