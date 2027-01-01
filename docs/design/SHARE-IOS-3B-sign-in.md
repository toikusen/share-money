# SHARE-IOS-3B: signing in with Apple, the database and the backend

The app's screens and the native part come next. The website does not offer Apple.

## How it works

- **Names** (0038). Somebody new without a name, or with an email address in it, is 「新成員 」 and the first four characters of their id. Names that were there before stay, also addresses; `supabase/scripts/count_email_names.sql` counts them.
- **What revoking needs.** After signing in with Apple or linking it, the app sends `saveAppleGrant(code, name)`. The website exchanges the code at Apple, checks that the answer is for this app and for an Apple account that Auth has linked to the caller, and keeps the refresh token in `apple_grants`, encrypted (AES-256-GCM, bound to the person, the Apple account and the client). One row per Apple account, always the newest. If this fails the login is fine all the same: the answer is `kept: false`, and the next sign-in with Apple tries again.
- **The name from Apple** comes to the app once and never to Auth. It only replaces 「新成員 xxxx」. `named: true`: the screens must be read again before the person edits the name, otherwise their save is taken for an old one.
- **Deleting an account** asks Apple first, every Apple account of the person, at the same time. Only status 200 counts. Anything else (no answer, 4xx, 5xx, a missing key, nothing kept, Auth not saying how they sign in) deletes nothing.
- **People without Apple** take the same path as before: no request to Apple, no new table, no keys needed.

## `deleteAccount(evenIfAppleStays?)`

| Answer | Means |
|---|---|
| `{ success: true }` | Deleted; revoked if there was anything to revoke |
| `{ success: true, appleLeft: true }` | Deleted. They have to remove the app themselves: iPhone Settings, their name, Sign in with Apple |
| `{ error, apple: 'kept' }` | Nothing was deleted. Offer to try again, and 「還是要刪除」, which sends `true` |
| `{ error, unsure: true, apple: 'kept' }` | The same, but an earlier try had already deleted something |
| `{ error, unsure: true }` | Stopped halfway. Pressing again goes on from there |

The row in `apple_grants` goes in the same moment as the login (foreign key), so every try can revoke again; Apple answers 200 for what was revoked before. A device that signs in while the account is being deleted either adds its grant before the profile is marked, and then the deletion stops and the next try revokes it, or is refused, and then its token is revoked right away.

## Going live and back

1. 0038. 2. `APPLE_SIGNIN_*` and `APPLE_TOKEN_KEY`, then the website. 3. Apple, and the hook `only_google_or_apple` (Before User Created, schema `public`), in the Supabase dashboard.

Back: Apple off in the dashboard, the previous website, then the rollback file. It keeps the grants and the hook function. The previous website deletes accounts without revoking.

## To be verified with the real Apple and Supabase

- That revoking the newest refresh token also ends the ones from earlier sign-ins.
- The hook with real sign-ups, and that Auth's answer has `identities` with Apple's id for the person in `id`.
- Accounts deleted by hand (somebody wrote an email) are not revoked: ask them to remove the app on their iPhone first.
