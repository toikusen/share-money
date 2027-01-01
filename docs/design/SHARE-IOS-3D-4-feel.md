# SHARE-IOS-3D, PR 4: how it feels

On top of PR 3 ([reading offline](SHARE-IOS-3D-3-offline.md)). No migration, no new package. The website is as before.

## Going back leads to where it was left

`src/places.ts` remembers how far each page was scrolled, by its entry in the history and not by its address. Going back leads to an entry from before; a link, a notice and an invite each make a new one, which starts at the top.

- The page is scrolled once its content is there, also when it has to be loaded again because something was recorded meanwhile. A page that got shorter stops at its end.
- Only in memory, and forgotten when somebody signs out or somebody else signs in.
- The page without a connection scrolls as a whole now, like every other one. Its line on top is sticky, and the headings of the years stop below it.

## Pulling down reads the page again

`UIRefreshControl` on the scroll view of the web view (`ShellViewController.swift`). The page says with `setBar` whether it can be pulled (signed in, no window open), gets `pulled`, and answers with `pullDone`.

- It reads the way it always does (`pageRefresh`, `src/read-now.ts`): a read that is owed is tried at once. Pulling twice reads once, and an older answer never replaces a newer one.
- It stops turning when the page was read or could not be, and after 20 seconds at the latest (`src/pull.ts`). When it failed, 「資料可能不是最新」 says so as before.
- What was typed right on a page stays.
- Without a connection it is the same as 「再試一次」. What may be shown there, and when it goes, has not changed.

## A short vibration once it is recorded

`lib/submission.ts` calls `recorded` the moment the server says that a form is recorded. On the website that does nothing (`lib/recorded.ts`); the build of the app takes `src/stand-ins/recorded.ts` instead, which calls `vibrate` in `ShellPlugin.swift`.

| | |
|---|---|
| 記一筆 or a repayment is recorded, the first time or when it is sent again | Once. The same form never twice |
| 「重新載入」 in the form finds that it was recorded as it is | Once |
| Refused, or nobody knows | No |
| An earlier one was recorded, and what was changed since was not | No: the page shows an error |
| The app asks by itself whether an earlier one was recorded | No |
| Changing, deleting, confirming, a new ledger, everything the app sends by itself | No |

Nobody waits for it. When it fails, nothing is said, and the form closes as ever.

## Limits

- In a ledger without dates 「與我相關」, and what was unfolded (已處理, how the amounts come about), go back to how they start when the page is left, as before. Then the same place may show something else.
- When the connection is back, the page without a connection is replaced by the real one at the same height. That one has more buttons on top, so what is seen moves down a little.
- When reading fails at once, it stops turning first, and 「資料可能不是最新」 comes up to four seconds later.
- Swiping back does not show the page before under the finger.

## Only on an iPhone

Not checked yet: whether room is left above the page when the login ends while it turns (`letPull` always waits half a second before the control goes; look at it on a simulator too); the vibration itself; whether 「記一筆」 and the notices at the bottom move along while it turns; whether the page jumps when it was read before the finger is lifted; going back while the page still scrolls by itself; and whether room is left above the page when a form is opened while it turns.
