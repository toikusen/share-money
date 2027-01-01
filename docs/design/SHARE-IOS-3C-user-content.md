# SHARE-IOS-3C: what people write, and what others can do about it

App Store guideline 1.2 asks for four things: a filter, a way to report, a way to block, and published contact information. Two pull requests; the app is not submitted before both are live.

| PR | What |
|---|---|
| 1 | Filter for text, no photos in the app, reports (kept, and said to whoever handles them), removing content and suspending an account, contact and terms |
| 2 | One layer that hides names and texts, blocking, who may join, notices without names, "hidden from me after I reported it" |

**What never changes, in both:** nobody's balance, transfer or number of repayments to confirm. Only text is replaced. No row is hidden, moved or left out.

# PR 1

## Filter (0039)

- Triggers on four columns and nowhere else: `profiles.display_name`, `trips.name`, `expenses.title`, `expenses.note`. Each compares **its own** old and new value: what was there before stays, and its amount, note or date can still be changed. Never on logs, bindings or merge snapshots: undoing a merge has to work with old names.
- Compared after NFKC (full and half width), lower case, and without characters that cannot be seen.
- `blocked_words`, three kinds: `word` (English, a whole word; only a to z counts as part of a word, so Chinese next to it does not hide it), `part` (Chinese, anywhere; only what is never part of something harmless), `whole` (only when it is all there is: 「幹」, not 「幹部」). Wrongly refused: delete the row, no release needed. Applying 0039 again does not bring it back.
- **Signing up never fails over it.** `handle_new_user` chooses 「新成員 xxxx」 before the insert, also when the check itself breaks. A name from Apple that is refused leaves 「新成員 xxxx」.
- The error says in Chinese which field it was, because the website from before 0039 shows some messages as they are. For programs: `TEXT_REFUSED:<field>` in `details`.

## Photos

Not in the app: the endpoints do not return any, and refuse to take one. Letters instead. The website is as it was.

## Reports

- Of a member, an expense, a ledger, an entry of the activity. Only by its members. In the app and on the website, for what others wrote: not for my own expense, entry, name or ledger. The database refuses those as well.
- The database takes down the text as it is then, never an amount or a bank account. One open report per person and thing. Reported again after it was changed: one more snapshot, the first stays. The same request id counts once, also after the report is closed.
- No foreign key to what was reported: the report outlives the expense and the ledger.
- Whoever handles them is set with `REPORT_HANDLERS` (user ids, comma separated), never in the code. They get a push without content, at most one an hour because of the same person (the reports are all kept), and their settings say how many are open and how old the oldest is. Not set: reports are kept all the same, no push goes out, and nobody sees them in the app. What is no user id in it is left out, with a line in the log that does not repeat it. Nobody can read somebody else's report through the API.
- The push failing does not make the report fail.
- Read and closed with `supabase/scripts/reports.sql`. 90 days after closing, the snapshots are deleted: at the next report, look at the settings by a handler, or run of the script, whichever comes first.
- **PR 1 does not hide what was reported, so no text may say that it does.**

## Removing content: `supabase/scripts/remove_content.sql`

- The logs do not say which expense they are about (0029). So: the same field with exactly the same text, in the same ledger, including what the expense was called before (followed backwards through `expense.updated`; from an entry of a deleted expense also forwards), also inside `old` and `new`, in the titles that undoing a merge lists, and the notes. Another expense with exactly the same title loses it in the log as well, and so does what that one was called before it got the title, for everybody who wrote it; its own row stays. Changes from before the expense was made are not followed. A note written after removing is found by the title 「（內容已移除）」, so those of all removed expenses go together. The check lists all of it first.
- Never a replacement inside a text or in the whole JSON: with the title 「300」 that would change amounts.
- One transaction, ledger first. Merge snapshots: `before` **and** `after`, of every merge. Only one of them, and undoing would quietly skip that entry. Bindings: the old name as well, or undoing brings it back.
- Checks itself that no amount, share, payer or state has changed, and otherwise changes nothing.

## Suspending: `supabase/scripts/suspend_account.sql`

Uses `deleted_at` of a deleted account, so its protections apply: no owner, no unbinding; managers, photo, bank account and devices go.

**Order, in one transaction:** switch the login off, read back that it is off, and only then set `deleted_at`. An account with `deleted_at` and a login that works means "deletion stopped halfway": the person is asked to press delete again, could sign up once more, and would be back.

After that the old token still works on the website and in the database until it expires. Run the same script with `mode=verify` then: it lists what the account wrote after it was suspended.

## Contact and terms

- The address (`CONTACT_EMAIL`) and the promise (`REPORTS_WITHIN`, 24 hours, also on holidays) are in `src/lib/site.ts` only. The app links to the pages of the website.
- App: 「聯絡我們」 on the sign-in page, settings, invitation and claim page; 「服務條款」 on the first two; "signing in means agreeing" on the sign-in page.

## Going live and back

1. 0039, 2. `REPORT_HANDLERS`, then the website, 3. the app. The website from before works with 0039.
Back: website first, then `supabase/rollback/0039_user_content.sql`. It keeps the reports.

## Operator steps

All with `psql` as the owner of the database, against a backup first. **Every script only looks unless `mode=apply` is given.** Never commit an id.

1. `reports.sql`: read what is open.
2. `remove_content.sql` without a mode, read the list, then `mode=apply`.
3. Suspending, when needed: remove the content **first**, as the script takes the name, photo and bank account for good. Then `suspend_account.sql`, check, apply.
4. When the tokens have expired (`jwt_expiry`; an hour locally, look it up in the dashboard): `mode=verify`. Anything listed: step 2 again for it. A removed expense that was changed again shows up in there.
5. `reports.sql` with `close=<report>`.

**A suspended person asks for their account to be deleted** (they cannot get in): make sure by email that it is them, from the address of the account. Who used Apple has to remove the app under iPhone Settings, their name, Sign in with Apple first. Keep a note of why they were suspended; deleting the login in the dashboard (Authentication, Users) makes it possible to sign up again with the same Google or Apple account. The ledgers stay as they are. Delete their open reports' snapshots only when those are closed.

## Known limits

- Between suspending and the token expiring the person can still write. Found afterwards, not prevented: no check in every function that writes.
- Somebody who is not suspended can write a removed text again, unless the filter knows it.
- After an account is unbound, its expenses belong to the creator of the ledger, and a report names the creator.
- A word written with spaces or other letters in between passes. So do photos on the website; there are reports for that.
- Offline members can be named by anybody in the ledger: the report does not know who did it. The activity does.
- The ban is written to `auth.users.banned_until`, which the Auth server reads. To be verified with the real one, as is that it refuses the old token.

# PR 2 (nothing of it is in PR 1)

**Blocking replaces what the blocker sees, and limits who may join. Nothing else.** The data that `buildSettlementView` gets is as long as before.

- **Hiding**, done by the server once, for the app and the website: names, photos, titles and notes of the blocked person; 「已封鎖的成員 xxxx」. One expense at a time can be shown on request.
- **Activity**: everything the blocked person did is hidden. In entries of others, a title is shown only when it is certain that the blocked person did not write it: the entries have no author of the title. Full notes do not go to the browser or the app at all, for anybody.
- **Also hidden in answers, not only in pages**: the preview of a merge, the result of undoing one, `UNDO_LATER_MERGE_FIRST`, 「綁定自」 on the members page, and who paid and shares when an expense was changed meanwhile (`payerAndShares`).
- **Not hidden**: the bank account on the website's settlement page, because the blocker may have to pay; the invitation and claim page, which say that somebody they blocked is in there.
- **Joining**: one trigger before insert on `trip_members`: the creator has blocked this person, and they are not in it yet. All three ways in pass there, and merging does not. The two previews ask separately, and say that the link is not valid.
- **Locks**: joining locks the ledger, then the creator's profile `FOR SHARE`, and looks for the block in **another statement** after that. Blocking locks the blocker's own profile `FOR NO KEY UPDATE` before it writes. So nobody is still on the way in once blocking has answered.
- **Notices**: whoever has blocked anybody, or still hides something they reported, gets the fixed text of the app in every notice, in the browser too (`sendNotices` asks `who_hides`). Everybody does when that cannot be told within 5 seconds. Others read the same words as before. The list is readable by the service role only: nobody may find out that they were blocked.
- **The creator deletes their account**: their blocks go, by a trigger on `deleted_at`. The profile stays, so a foreign key would not do it.
- **The list cannot be read**: an error that can be tried again. Never as if nobody was blocked, and never fewer entries.
- **After reporting**: hidden from the reporter with the same layer. The button says so before sending, and the page is read again after it.
- **Taking it back**: 「不再收起」 next to 「看原文」 for somebody who was only reported (`show_member`, which does nothing once they are blocked: the button may be on a page from before that; the page is read again and says so), and 「全部不再收起」 in the settings for everything (`show_reported`). The reports stay, and whoever is blocked stays hidden. The settings show how many (`reported` in `my_hidden`), counted by the condition of `who_hides`: also what is deleted or the reader's own by now, or the notices would stay fixed while the settings say nothing. Blocked people are not counted.
- **Screens**: blocking, taking it back and 「看原文」 are on the members page and, for expenses, entries and ledgers, next to what is hidden; the list of blocked people is in the settings, without names. Blocking says first what it does and reports as well. The invitation and claim page say that somebody blocked is in there, and offer nothing when that cannot be told. What stands in for a name is never saved as one: the form starts empty, and the server refuses it.
- **Pages that were read before**: the app forgets every other page after each write (`forgetOtherPages`), and the website reads again with `router.refresh()`.

Where it is: `supabase/migrations/0040_blocking.sql`; what is replaced in `src/lib/utils/hide.ts`, who it is asked for in `src/lib/hidden.ts`, and `readLedger` replaces it for every screen and answer made from a whole ledger. 0040 goes live before the website and the app, which show no ledger without it. Back: website first, then `supabase/rollback/0040_blocking.sql`.

- A title in the activity counts as somebody else's when somebody who is not blocked made an expense with it, or renamed one to it, in the same ledger. Everything else is hidden once the reader blocked or reported anything.
- **Offline members**: one that was reported, or that a hidden person took over, loses its name in every entry and in 「綁定自」. Entries have its id, except that taking it over puts the id of the account there; the one about taking it over and 「綁定自」 have only the name. So `known_texts` returns all those ids, and the names it had when it was reported or taken over. Somebody else with exactly the same name in such an entry is hidden as well.
- An entry about the settings of a ledger has its name in the data, though no screen shows it: not sent to who hides anything.
- Reports from before 0040 hide nothing until the same thing is reported again. The same goes for all reports after a rollback and applying 0040 again.
- Limit: when somebody who was blocked is unbound from an offline member, their expenses belong to the creator of the ledger, so what they wrote can be read again by the one who blocked them, unless they are blocked for something else or it is reported one by one.
- Reporting a person hides only their name and photo. Unblocking lifts that as well; the report stays with whoever handles it.
- Limit: 90 days after a report is closed its quotes are deleted. What a reported expense was called before, or the title of one that is deleted, can then be read in the activity again.
