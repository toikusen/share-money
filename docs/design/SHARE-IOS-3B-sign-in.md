# SHARE-IOS-3B: signing in with Apple

The website does not offer Apple.

## How it works

- **Names** (0038). Somebody new without a name, or with an email address in it, is 「新成員 」 and the first four characters of their id. Names that were there before stay, also addresses; `supabase/scripts/count_email_names.sql` counts them.
- **What revoking needs.** After signing in with Apple or linking it, the app sends `saveAppleGrant(code, name)`. The website exchanges the code at Apple, checks that the answer is for this app and for an Apple account that Auth has linked to the caller, and keeps the refresh token in `apple_grants`, encrypted (AES-256-GCM, bound to the person, the Apple account and the client). One row per Apple account, always the newest. If this fails the login is fine all the same: the answer is `kept: false`, and the older grant gets `missed_at`. It is still revoked, but never counts as all there was: Apple answers 200 for a token that was revoked before, too.
- **The app keeps the code** in the Keychain (`apple-unsaved`) from before the login counts until the server has answered, and sends it again at every start and return. `again: true`: the server could not even note the failure. `foreign: true`: the code is certainly not of an Apple account of theirs, because linking it was refused. Nothing is missing, so the app forgets it. Somebody without any Apple account gets that without asking Apple, as their code may be too old by then. Until it is kept the settings say so and ask to sign in with Apple again. Several people may use one phone: each has their own, sent and said only when they are signed in, and deleting an account takes only theirs. Of one person and one Apple account only the newest counts.
- **The Keychain cannot be read** (the phone is locked): not the same as nothing in it. Nothing is written then, the changes wait in the app, and go in at the next start or return that can read it. Should the app be ended before, the newest code is lost, and what was there for others is not.
- **The name from Apple** comes to the app once and never to Auth. It only replaces 「新成員 xxxx」. `named: true`: the screens must be read again before the person edits the name, otherwise their save is taken for an old one.
- **Deleting an account** asks Apple first, every Apple account of the person and every grant that is kept, also of an Apple account that is not linked any more. Only status 200 counts. Anything else (no answer, 4xx, 5xx, a missing key, nothing kept, Auth not saying how they sign in) deletes nothing.
- Right before the login goes, Auth and `apple_grants` are read **again**: Apple linked on another device meanwhile stops it, and so does no answer.
- **People without Apple**: no request to Apple and no keys needed, but `apple_grants` has to be readable. If it is not, nothing is deleted, the answer does not blame Apple, and 「還是要刪除」 is not offered.
- **Refused** (400) when signing in: nobody was signed in, so the app forgets that code. Without an answer it stays until the next time with Apple.
- **Linking**: refused by Auth, the app forgets the code at once, and only that one. Without an answer, or with a 5xx, it stays, and the server says later whose it is. It is not sent while Auth is still being asked: until then it would pass for somebody else's.
- **Linked** (`session.replace`): Auth answers with a new login of the same person. It takes the place of the old one, which is signed out, and keeps its Apple id: who came in with Apple and links Google still did. Should Auth answer with somebody else, nothing was linked, and the app says so. A late answer, after signing out or as somebody else, is signed out instead.
- **Stopped in the settings of the iPhone**: at every start, return and message from iOS the app asks Apple about who signed in with it, and signs out on `revoked` or `notFound`. Not once this login has asked to delete the account: then our own revoking is the reason, and the person has to be able to finish.

## `deleteAccount(evenIfAppleStays?)`

| Answer | Means |
|---|---|
| `{ success: true }` | Deleted; revoked if there was anything to revoke |
| `{ success: true, appleLeft: true }` | Deleted. They have to remove the app themselves: iPhone Settings, their name, Sign in with Apple |
| `{ error }` | Nothing was deleted, and Apple is not the reason. Try again later |
| `{ error, apple: 'kept' }` | Nothing was deleted. Offer to try again, and 「還是要刪除」, which sends `true` |
| `{ error, unsure: true, apple: 'kept' }` | The same, but an earlier try had already deleted something |
| `{ error, unsure: true }` | Stopped halfway. Pressing again goes on from there |

The row in `apple_grants` goes in the same moment as the login (foreign key), so every try can revoke again; Apple answers 200 for what was revoked before. A device that signs in while the account is being deleted either adds its grant before the profile is marked, and then the deletion stops and the next try revokes it, or is refused, and then its token is revoked right away.

## Going live and back

1. 0038. 2. `APPLE_SIGNIN_*` and `APPLE_TOKEN_KEY`, then the website. 3. Apple, and the hook `only_google_or_apple` (Before User Created, schema `public`), in the Supabase dashboard.

Back: Apple off in the dashboard, the previous website, then the rollback file. It keeps the grants and the hook function. The previous website deletes accounts without revoking.

## Known limits

- The app was ended after Apple's window and before Auth's answer, and the person then signs in with Google: nobody knows that the older grant is not the newest.
- The same when the app is deleted while it still has an unsent code.
- An account deleted on the website does not reach the phone: what the Keychain has for that person stays there, unsent, until the app is installed again. The same when the answer to deleting it in the app was lost, and the app was ended before it was asked for again. Nobody else is asked about it.
- The app gave up waiting for a link, and the server was asked whose the code is before Auth had finished linking: the app forgets the code. Nothing is kept for that Apple account then, so deleting stops and says so.
- The review account for the App Store has to be made with "Create user" in the dashboard. An invitation passes the hook and is refused.

## To be verified with the real Apple and Supabase

- That revoking the newest refresh token also ends the ones from earlier sign-ins.
- Whether revoking makes iOS tell the app (Apple's documentation does not say); the app is written as if it does.
- Signing in, cancelling, linking and `getCredentialState` on an iPhone: the simulator does not stand in for it.
- The hook with real sign-ups, and that Auth's answer has `identities` with Apple's id for the person in `id`.
- Accounts deleted by hand (somebody wrote an email) are not revoked: ask them to remove the app on their iPhone first.
