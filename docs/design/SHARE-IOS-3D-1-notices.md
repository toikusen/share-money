# SHARE-IOS-3D, PR 1: gaps in the notices

Part of a stack of four: 1 notices, 2 invite links that open the app, 3 reading without a connection, 4 how it feels (the list keeps its place, pull to refresh, a tick after recording). No migration, no new package.

## What changes

| Case | Now |
|---|---|
| A notice is tapped and it takes long until the phone is certain to be this login's | Dropped after 15 seconds. The times are compared when the answer is there: a timer stands still while the app is in the background. A clock that was set back counts as too late. |
| Signing out while the token is being renewed | The list of sign-outs never uses the same refresh token next to that renewal. The new token replaces the one on the list, and the server is told with it. It never becomes the login again. Somebody else who signs in meanwhile waits for that renewal, 10 seconds at most. All in all they wait about 20 seconds at most: 10 for the renewal, then 5 for taking the phone off and 5 for ending the login. |
| The server refuses an old token of somebody who left | They come off the list only when no newer token of the same login is on it or on its way. Otherwise that login would stay open on the server. |
| Notices are allowed in the settings of the iPhone | Read again whenever the app comes back. The phone is registered when its notices are off and the login is still the same. The words in the settings follow. |
| Notices are refused | A button opens the settings of the iPhone, at the page for the notices of this app. |
| A notice is tapped while something is being filled in | Nobody is moved. 「有一則通知」 with 「打開」 appears at the bottom, inside the window when one is open. It takes up room of its own at the end of the window, so the button that sends stays above it. It is gone when the login ends, somebody signs out, or somebody else comes. |

## "Something is being filled in"

`filling.ts`: a window is open, a field has the focus, a write still waits for its answer (deleting the account, joining a ledger), or something was typed, chosen or pressed in a form that is still on the page. The last one covers what is filled in on the page itself: a new ledger, the settings of a ledger, the display name, a pasted invite. After saving the display name the form stays on the page, so a notice is still offered instead of opened; that costs one tap and loses nothing. What the app sends by itself (the token of the phone, what Apple gave at the sign-in) counts as a write too, so a notice tapped in that second or two is offered first.

`visits.ts` decides between opening and offering, for everything that comes from outside. PR 2 hands it the invite links. Already on that page: only its data is loaded again.

## What can go wrong

| Case | What happens | Test |
|---|---|---|
| Renewal and sign-out, either one first | The server is told with the newest token, nobody is signed in | `session` |
| The renewal has no answer, or is refused | The sign-out is tried again right after it, later on failure | `session` |
| The app is ended before the new token arrives | The server may refuse the old one. Then that login ends on the server by itself, not by us. | none, cannot be avoided |
| The renewal takes longer than 10 seconds | It is given up, and a token that comes later is thrown away. Somebody else who waits gets in. The sign-out stays on the list and is tried with the old token; the server may refuse that one, and then that login ends on the server by itself. Until then notices for the one before may still come. | `session` |
| The permission cannot be read | As before; read again the next time the app comes back | `permission` |
| Somebody signs out while the permission is being read | Not registered | `permission` |
| The settings of the iPhone do not open | The words above the button still say where to go | none |

## Tests on a simulator

`ios-app/ios/UITests/` is a project of its own, not part of the app. See `ios-app/README.md`.

## Only on a real iPhone, before anybody else installs it

Signed for distribution (TestFlight) and with the production key: close the app, tap a real notice, and it opens that ledger. None arrives after signing out, after installing again, or for the person before. Refuse the permission, allow it in the settings, come back: registered.

## Back

Revert this branch. Nothing on the server or in the database depends on it, and what is kept on the phone has the same format as before.
