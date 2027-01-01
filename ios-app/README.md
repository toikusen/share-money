# The iPhone app

A Capacitor app with its own bundle that reuses the components of the website. How it works and what happens when something fails: [docs/design/SHARE-IOS-2C-app.md](../docs/design/SHARE-IOS-2C-app.md).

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
| Server | this Mac, never the real one; `TRIAL_HOST` takes `localhost`, a `.local` name or a private address | the addresses in `wrangler.toml` |

## Still to be set, by the owner

- Sign in with Apple for `com.tuyucheng.sharemoney` at Apple and in Supabase. Only Release is signed with `App.entitlements`.
- `GOOGLE_IOS_CLIENT_ID` in the build settings, from an iOS client ID for `com.tuyucheng.sharemoney`. Without it the button says that signing in does not work yet.
- The signing team. Choose it in Xcode and do not commit it: this repository is public.
