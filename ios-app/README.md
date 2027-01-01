# The iPhone app

A Capacitor app with its own bundle that reuses the components of the website. How it works and what happens when something fails: [docs/design/SHARE-IOS-2C-app.md](../docs/design/SHARE-IOS-2C-app.md). What is kept for looking at without a connection, and when it goes: [docs/design/SHARE-IOS-3D-3-offline.md](../docs/design/SHARE-IOS-3D-3-offline.md). Going back to where a page was left, pulling down and the vibration: [docs/design/SHARE-IOS-3D-4-feel.md](../docs/design/SHARE-IOS-3D-4-feel.md).

```
npm ci                      # in the folder above, then here too
npm run trial -- --fresh    # made-up ledgers in a new database on this Mac; prints the e-mail and password
npm run trial               # the same with what was recorded last time
npm run build:trial         # dist/trial, for the Debug configuration
npm run build:release       # dist/release, for the Release configuration
npm run typecheck
npm run test:browser        # WebKit without a window; needs Postgres 17
npm run test:release        # nothing of the trial in the release; also takes the path of an App.app
npx vitest run ios-app      # in the folder above
```

## On a simulator

`ios/UITests` is an Xcode project of its own, so that nothing of it gets into the app. It presses its way through the trial app: the native bar, swiping back, the keyboard, the share sheet, and what happens without an answer.

```
TRIAL_HOST=localhost npm run build:trial
D=$(mktemp -d); S="generic/platform=iOS Simulator"
xcodebuild build -project ios/App/App.xcodeproj -scheme App -configuration Debug -derivedDataPath $D -destination "$S" CODE_SIGN_IDENTITY=-
xcodebuild build-for-testing -project ios/UITests/UITests.xcodeproj -scheme UITests -derivedDataPath $D -destination "$S"
xcrun simctl boot <udid>; xcrun simctl install <udid> $D/Build/Products/Debug-iphonesimulator/App.app
node ios/UITests/run.mjs <udid> $D [existing folder for pictures]     # LOOK=dark ONLY=testRecord
```

`run.mjs` starts a fresh trial server, so do not run it next to `npm run trial` or the browser tests. `simctl` opens no window.

## Without the Capacitor CLI

Version 9 of the CLI wants a newer Node than the website uses. The native project is its official Swift Package template, edited by hand. What `cap sync` would do is done here:

- a build phase of the Xcode project copies `dist/trial` (Debug) or `dist/release` (Release) into the app, and fails when it is missing;
- `ios/App/App/capacitor.config.json` is written by hand;
- a new plugin with native code has to be added to `ios/App/CapApp-SPM/Package.swift` by hand, at the exact version of `package.json`.

## Two configurations

| | Debug (trial) | Release |
|---|---|---|
| Web files | `dist/trial` | `dist/release` |
| Settings | `Info-Trial.plist`, allows plain http on the local network | `Info.plist`, https only |
| Signing in | e-mail and password of the trial | Apple, Google, or an e-mail and password that exist already |
| Notices | not offered: it is not signed for them | offered |
| Invite links | open the browser; paste them | `https://sharemoney.cc/join/…` and `/claim/…` open the app, once the website has `APPLE_SIGNIN_TEAM_ID` |
| Server | this Mac, never the real one; `TRIAL_HOST` takes `localhost`, a `.local` name or a private address | the addresses in `wrangler.toml` |

## Google

`GOOGLE_IOS_CLIENT_ID` and `GOOGLE_URL_SCHEME` in the build settings of Release belong to the iOS client for `com.tuyucheng.sharemoney`; neither is a secret. Debug has none on purpose: the trial only knows made-up sign-ins and uses plain http, where a real Google token must not go. Its button says that signing in does not work yet.

## Still to be set, by the owner

- Apple in Supabase. Sign in with Apple is on for the App ID `com.tuyucheng.sharemoney`. Only Release is signed with `App.entitlements`.
- The signing team. Choose it in Xcode and do not commit it: this repository is public.
