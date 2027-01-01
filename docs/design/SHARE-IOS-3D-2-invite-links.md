# SHARE-IOS-3D, PR 2: invite links open the app

On top of PR 1 ([notices](SHARE-IOS-3D-1-notices.md)). No migration, no new package. `/join` and `/claim` on the website are as before.

## Who opens what

- The website answers `/.well-known/apple-app-site-association` (`src/lib/app-links.ts`): only `/join/*` and `/claim/*` are for the app, and `/join/invalid` is not. The team comes from `APPLE_SIGNIN_TEAM_ID`; without a valid one the answer is 404 and links open the browser as before. The team gets public at that address, but is not in the repository. No redirect, and answered anew every time, or the 404 of a build without the team would stay.
- Only Release is signed for `applinks:sharemoney.cc`. Links of the old workers.dev address keep opening the website.
- SwiftUI gives the link to `.onOpenURL`. Google is asked first; what is not its own goes to the page as the event `link`, which is kept until the page listens. The address itself has to be one of our website (https in the released app); a link inside of another address does not count, unlike in the field, where a whole message can be pasted. `inviteIn` checks the rest, and anything that is no invite of ours is dropped without a word.

## What happens in the app

A link only ever **opens** the page of the invite. Joining takes a button there.

| When it is tapped | |
|---|---|
| Signed in | The page opens. On that page already: only its data is loaded again |
| Something is being filled in or saved | 「有一條邀請連結」 with 「打開」, as for a notice |
| Still starting, or the phone is locked | Opens once the login could be read |
| Signed out, or the login has ended | The sign-in page says 「登入後會打開邀請」, and the page opens once, after the sign-in page has left the screen. It is a window too, so before that the link would only be offered |
| The app is closed before signing in | Not opened any more, but it is in 「貼上邀請連結」 |
| The app is closed while it is still starting or the phone is locked | Gone, and not in the field either: nobody knows yet whose it is. It has to be tapped again |
| They sign out | Gone, from the field too |

**Whose it is.** Whoever was signed in when it came, or whose login had just ended; only when nobody was, whoever signs in next. Somebody else gets neither the page nor the link in the field, also after the app was closed (`invite-of` next to `invite` in the storage of the app; without it the link is nobody's). The same goes for links that were pasted. When somebody else signs in after a login has ended, they start at the list and cannot go back to the pages of the one before.

**Only the last one is offered.** A notice that comes later takes the place of an invite at the bottom of the screen. The invite is still in 「貼上邀請連結」.

What the app saves by itself right after starting or signing in does not count as "being saved" (`BY_ITSELF` in `src/lib/write.ts`, for notices too), or the invite would only be offered. What somebody pressed before their login ended still does, until its answer is there.

## No number in any log

Whoever has the link can join. The app writes no address to its log, also not when something fails (`links` test), and Capacitor's own log is off. Whether Cloudflare logs requests can only be seen in its dashboard; the website's `/join/…` would be in there already.

## What can go wrong

| Case | What happens | Test |
|---|---|---|
| The team is missing or wrong | 404, links open the browser | `app-links` |
| The phone cannot keep the link, or only half of it | It opens all the same; nothing is in the field, not even the one from before | `links` |
| The link does not work any more | 「連結已失效」, as when it is pasted | browser |
| Another app opens links in its own browser | The website, as before. That is why the field stays | none |

## Going live, and back

The website first, with `APPLE_SIGNIN_TEAM_ID`, then the app: Apple fetches the file when the app is installed, through a cache of its own that may be a day old. Back: the website before this one answers 404 there, and phones open the browser again once they have noticed. The app keeps the link in the same format as before.

## Only on a real iPhone

Signed Release: a link tapped in Notes and in Messages, with the app closed, open and signed out, once each. Without the app it opens the website. Once in LINE, and write down what happens.

With the app installed, open `/join/…` in Safari and sign in to the website with Google. On the way back from Google iOS may open the app instead of staying in Safari (a guess, not tried). It would only open the page of the invite, but it would be odd.
