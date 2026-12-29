# SHARE-IOS-2B: notifications for the iPhone app

Off until `APNS_TEAM_ID`, `APNS_TOPIC` and at least one key are set: `APNS_SANDBOX_KEY_ID` with `APNS_SANDBOX_PRIVATE_KEY` (an app installed from Xcode), `APNS_PRODUCTION_KEY_ID` with `APNS_PRODUCTION_PRIVATE_KEY` (TestFlight, the store). Apple gives out keys for one environment only; each works without the other. Without them no app device is looked up and the website's notifications are exactly what they were.

**Reaching Apple:** a deployed Worker does. Tried once on 2026-12-29 with a throwaway Worker, without a key and with a made-up phone: Apple's sandbox answered 403 `MissingProviderToken`. `wrangler dev` does not ("Network connection lost"): APNs only speaks HTTP/2, and it only HTTP/1.1 (cloudflare/workerd#4841). Still to be verified: a real key, a real phone, Apple's production host. Everything about the request to Apple is in `lib/apns-request.ts`, so that another way of sending replaces one function.

## How it works

- **Phones** are in `device_tokens` (0037): person, token (unique), `sandbox` or `production`, app version, login, time. The app saves its token after every start and login (`saveDevice`) and removes it before signing out (`forgetDevice`).
- **A phone belongs to one login, not only to one person.** The row keeps the `session_id` of the access token, and only phones whose login still exists in `auth.sessions` are sent to. Supabase deletes that row on signing out. So a phone that could not remove its token goes silent when the login ends, and saving with a login that has ended is refused.
- **Another person on the same phone** takes the token over: one row per token. A login never takes it from a later one that still exists, so an old request that arrives late changes nothing.
- **Browsers and phones share the limits** of SHARE-NOTIFY-1: 6 at a time, 35 in total, 10 s each, none started after 15 s, everybody's newest device first, browsers before phones. Both are looked up at the same time and sending starts with whichever is found first. While both have something to send, each keeps 3 of the 6 connections, so that one that hangs cannot hold up the other. Without phones, browsers have all 6 as before.
- **Connections**: recording an expense takes at most 6, phones add 3 (lookup, provider token, forgetting), and 35 + 1 for forgetting browsers: 45 of 50; 46 when both environments renew their provider token.
- **One provider token for all instances**, in the database (`apns_provider_tokens`, one row per hash of the key and its ids). An instance that finds none younger than 50 minutes signs one and offers it; under a lock the database keeps the first and gives it to everybody. Nobody uses a token the database has not handed out. So it changes at most every 50 minutes, also when two offer at once or one dies halfway. One row per hash, so that corrected settings work at once, and the old and the new website do not take turns replacing each other's.
- **The app's text** has no amounts and no words that people typed: the title of the website's notice, which is a fixed text, and one fixed sentence for it. An unknown title gets a general text.
- **Who may do what.** People read and remove their own phones; saving goes through `save_device_token`, which knows the login. The provider token is closed to everybody; two functions for the service role hand out what is needed. The website itself cannot call `saveDevice` or `forgetDevice`.

## Signing out of the app (for 2C)

1. `forgetDevice`, while the login still counts. 2. `signOut({ scope: 'local' })`. 3. `unregisterForRemoteNotifications()`, also when 1 or 2 failed.

| What failed | Why the previous person still gets nothing |
|---|---|
| 1 | The login is gone, so the phone is not sent to |
| 1 and 2 (no connection) | iOS no longer accepts the token (3); Apple answers 410 and the row goes. The app keeps the old login until 1 or 2 worked and tries again before anybody else signs in |
| All, and somebody else signs in | Their `saveDevice` takes the token over |

Something already on its way (25 s at most) can still arrive. So can something that Apple keeps for a phone that is offline (3 days, like the browsers): only when that phone also signed out offline, and without names or amounts. Signing out on the website ends every login of that person, the app's included: the app then has to sign in again, and is not notified until it does. The row that is left goes with the next save, or when the provider token is renewed, a day later at the earliest.

The app shows errors of `forgetDevice` to nobody: it goes on with 2 and 3.

## What can go wrong

Tests: A = `tests/lib/apns.test.ts`, L = `tests/app/app-login.test.ts`, D = `supabase/tests/device_tokens.sh`.

| Case | What happens | Test |
|---|---|---|
| No key, or a setting is missing | No phone is looked up; what is missing is logged. Website as before | A `switched off` |
| A phone's environment has no key | It is left out, the others are sent to | A `only the environment that has a key`, D `without a key` |
| A key cannot be read | Nothing for phones of that environment, logged without the key. Website as before | A `a key that cannot be read` |
| Looking up phones fails, or takes over 5 s | The same | A `cannot be read`, `never comes back` |
| The provider token cannot be read or stored, or the answer is odd | Nothing for phones this time, logged. No token of one's own | A `one provider token` |
| Two instances renew at once | One token, both use it | A `two at once`, D with two connections |
| An instance offers a token and dies | It is stored; the next one uses it | D `the second gets the first` |
| The clock of an instance is off by more than a minute | Its token is refused, nothing for phones | D `a clock that is off` |
| Apple: 410 | The row goes, by its id. Saving again gives a new id, so a phone that came back in between stays | A `410`, D `Apple's 410 for the old id` |
| Apple: 400, 403, 404, 429, 5xx, no connection, odd answer | The row stays, logged with status and reason. Not sent again: it may have arrived | A `kept, sent once` |
| Browsers hang, phones wait, or the other way round | Neither waits for the other | A `browsers and phones together` |
| `saveDevice` sent again | One row | D `saved again` |
| `saveDevice` after signing out | Refused | D `arrives after signing out` |
| `saveDevice` of the login before, which could not be ended | Refused | D `the login before arrives late` |
| `saveDevice` while the account is deleted | One waits for the other; no row is left | D `accounts that go`, two connections |
| `forgetDevice` of an earlier login | Removes nothing | D `their own earlier login` |
| Missing or odd token, environment or version | Refused, nothing saved | L `is not saved from`, D `refused` |
| 0037 is missing | `saveDevice` answers with an error; notices as in "looking up fails" | L `says what went wrong` |
| `auth.sessions` cannot be read in full | 0037 does not go live | D `does not go live` |

## Undo

Remove `APNS_TEAM_ID` to stop sending. To undo all: website first, then `supabase/rollback/0037_device_tokens.sql`. It removes the saved phones (the app saves its own again at the next start) and keeps `apns_provider_tokens`, so that going live again soon does not change the token too early.
