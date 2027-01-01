# SHARE-IOS-3D, PR 3: the last ledgers without a connection

On top of PR 2 ([invite links](SHARE-IOS-3D-2-invite-links.md)). No migration, no new package. The website shows the same as before; the answers for the app have one more field, `hiddenMark`.

## What is kept

The list of ledgers and the ten ledgers that were opened last, with their settlements, for seven days after the server was asked. Nothing else: the pages with the invite link, the e-mail address and the activity say 「這一頁要連線才看得到」.

Each is one file in `Application Support/Kept` (`ShellPlugin.swift`): not readable while the phone is locked, and not in backups. A file that cannot be read counts as locked, not as missing.

## When it is shown

Only when the page has no data and the server could not be reached for about four seconds (`useDataState`). One line on top says from when it is. Nothing that sends anything is on these pages (`readOnly`), and `site-fetch.ts` refuses everything but what the app sends by itself. Next to what somebody has to pay it says 「付款前請先連上網確認」.

All of this has to be true, and is asked again after the file was read (`src/keeping.ts`):

1. It belongs to whoever is signed in.
2. It has the epoch that is in the Keychain. To clear everything the epoch changes first, so what cannot be erased is not seen either.
3. The ledger is in the kept list, and both have the same mark.
4. It is not older than seven days, not from the future, and of this version.

`hiddenMark` is a hash of whom and what the caller hides (`lib/utils/hide.ts`), made of the very list that the names were replaced with.

## When it goes

| | |
|---|---|
| Signed out, the login ended, somebody else signed in | Everything |
| An expense or a repayment is added, changed or deleted in the app | That ledger, before it is sent |
| A repayment is confirmed or refused, somebody is blocked, and every other write | Everything, before it is sent. Six writes change nothing that is kept and are listed by name |
| The answer does not say whether it was recorded | That ledger (or everything, when it may be any) is not kept again until `wasRecorded` or sending the same again says that it was, or the app is closed. Until then the server may still say what was there before |
| An answer has another mark than what is kept, or none | Everything, then that answer is kept |
| A ledger is not in the new list, or the server does not find it | That ledger |

`kept-doubt` in the storage of the app is set before anything is erased and removed after it: when the app is closed in between, everything is cleared before anything is shown.

## Limits

For as long as the phone is not connected, and for seven days at most, it still shows a ledger after:

- somebody was blocked, or the caller was removed from it, on the website
- all devices were signed out on the website
- the account was deleted elsewhere
- we removed something that was reported
- a blocked person took over an offline member. This one also stays after connecting, until that ledger is read again: the mark does not change

When the app is closed right after something was sent and opened again at once, the server may not have it yet, and then the old amounts are kept until the next time it is asked.

A phone without a passcode has no protection of its files. Not checked on a device yet.
