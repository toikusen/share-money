# SHARE-IOS-2A: the backend accepts the login of the iPhone app

The app has no cookies of this site. It sends `Authorization: Bearer <Supabase access token>`.

## How it works

- **One caller per request.** `answerApp` (`lib/app-api.ts`) asks Auth whose token it is (`getUser(token)`), then runs the answer with that caller in an `AsyncLocalStorage` (`lib/supabase/app-caller.ts`). `createClient()` and `getAuthUser()` return it, so the actions stay as they are. The client carries the same token to the database and has no cookie storage: who is asking and what they may do cannot be two people.
- **Any `Authorization` header counts, and so does the origin of the app.** Cookies are then never read, also when the token is refused or missing. The origin is needed because the Workers runtime drops an empty `Authorization` header (seen in `wrangler dev`); from any other origin such a request is an ordinary one of the website.
- **Only four addresses do this**: `/api/write`, `/api/app/trips`, `/api/app/trips/[id]` and `/avatars/…` (which has nothing for the app since SHARE-IOS-3C). Pages and server actions ignore the header as before.
- **Writes are closed unless listed** (`APP_WRITES`). A new write does not compile until somebody decides. Open: `createExpense`, `updateExpense`, `deleteExpense`, `wasRecorded`.
- **Other origins.** Only exactly `capacitor://localhost` gets `Access-Control-Allow-Origin`; no wildcard, no credentials. The `sec-fetch-site` check still holds for cookies.
- **One ledger is one query**, so members, expenses and rate are from the same moment. The settlement comes from `buildSettlementView` and `settlementLine`, like on the website. Columns are named one by one; no bank accounts and no invite link.

This limits the app, not the token: the token's owner can ask Supabase directly for whatever the website shows them, bank accounts of their ledgers included, exactly as before.

## Answers

Everything the app has to understand is `{ "result": … }`.

| Case | `/api/write` | Reading |
|---|---|---|
| Token missing its form, expired, ended, account deleted | 200, `access: "login"` | 401, `access: "login"` |
| Auth does not answer, or not within 10 s | 200, `access: "unknown"` | 503, `access: "unknown"` |
| Write not open to the app | 200, `error` | – |
| Not a member, or no such ledger | – | 404, `error` |
| Anything unexpected | 500, `unsure: true` | 500, `error` |

A refused write answers 200 like the website's own refusals: `lib/write.ts` takes every other status for "may have been saved".

## What can go wrong

| Case | What happens | Test (`tests/app/app-login.test.ts` unless named) |
|---|---|---|
| Cookie of one person, token of another | Always the token | `a cookie of 甲 and a token of 乙`, `tests/browser/app-login.mjs` |
| Good cookie, bad token | Refused, nothing written | `a good cookie and a token that does not count` |
| Auth down, busy, or answering nonsense | Refused, nothing written | the same |
| Auth hangs | Refused after 10 s, before the app gives up at 20 s; nothing written later | `Auth never answers` |
| Many people at once | Each stays who they are | `many at once` in `tests/browser/app-login.mjs` |
| Same expense sent again, also at the same time | One expense, one notice (0033) | `the same expense sent again` |
| Token expires between Auth and the database | A write says `login`; reading says try again, then 401 | `write-route.test.ts` (PGRST303) |
| The database cuts a long list short (`max_rows`) | A ledger is read again in pages (SHARE-LIMIT-1); still not whole: no ledger instead of a wrong sum | `tests/app/big-ledgers.test.tsx`, `cut short by the database` |
| Removed from the ledger while it is read | One query: all of it or 404 | `is not there for somebody who is not in it` |
| An amount that cannot be read | `settlement: null`, never settled | `an amount that cannot be read` |
| No exchange rate | `rateMissing: true` | `foreign amounts without a rate` |

## Undo

No migration. Reverting the pull request is enough; the website does not use any of it.
