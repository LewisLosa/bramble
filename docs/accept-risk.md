# Accept risk

Built 2026-12-16, in every app (the rule and the screens are shared core code). Closes #314
(and #373, closed as its duplicate).

A login that is weak, reused or in a known breach counts as at risk forever,
even when its owner can't do anything about it: a bank that only takes a
4-digit PIN, a door code, a shared Wi-Fi password. Those logins crowd the at-risk
list, and a list that never empties trains people to stop reading it. #373 put
it plainly: once warnings are always there, the new ones get ignored too.

**Accept risk** lets the owner look at a login, decide its risk is fine, and take
it out of the at-risk count. The acceptance holds only for the password and the
warnings it was given for. A new password, or a new warning on the same password,
puts the login back at risk.

## Goals

- One deliberate action on a login takes it out of **N at risk**, the row badge
  and the Overview count.
- The decision follows the password: changing it, on any device, by any path
  (edit, save prompt, import, sync), voids the acceptance with no extra code on
  those paths.
- A warning that wasn't there when the risk was accepted still shows. A weak PIN
  accepted before breach checks were on is at risk again once the check finds
  it in a breach.
- Easy to undo, on the login itself.
- Many at once: select the logins at risk and accept them in one go.
- Syncs with the login, both ways, like everything else on it. Two devices changing it before
  they sync never make the login a conflict.

## Non-goals

- Name patterns or a regex that pre-accepts logins (#314's second idea).
  Selecting and accepting covers a batch of PINs without a rule running behind
  anyone's back.
- A list of accepted logins, and undoing in bulk. An accepted row looks like
  any other, so nothing in the vault list would tell someone which ones used to
  be at risk. That list belongs to the health dashboard in #378 (see "Accepted
  logins" below).

## Anti-goals

- A silent global rule. Nothing may hide a login's risk unless someone picked
  that login, by opening it or selecting it.
- An acceptance outliving the password it was given for.
- Hiding the facts. An accepted login still says it's weak, reused or breached
  in its detail view; it just stops shouting.

## Approaches

**A. Accept on the login, tied to its password and its current warnings (chosen).**
The login stores which warnings were accepted and a fingerprint of the password
they were accepted for. It counts as accepted only while the fingerprint matches
and no warning outside that set is present. Costs a new optional field and a
few lines in the health rule; gets every goal above, including the sync and
older-app cases, for free.

**B. A predefined tag** (floated on #314). Reuses tags and the `#tag` filter, so
almost nothing new to build. Dropped because a tag doesn't follow the password:
a PIN changed to something else, or a weak password that later shows up in a
breach, stays silenced, which is exactly #373's worry. It also needs a name that
reads right in every language while staying one tag (rseichter's point on #314),
can collide with a tag the user already has, and travels into exports to other
password managers as a stray tag.

**C. A name pattern in Settings** (#314's regex). Zero clicks for people who name
their PINs consistently. Dropped as the anti-goal above: a new login whose name
happens to match is hidden without anyone looking at it, and a regex field isn't
something most people can use.

Also considered: accepting a reused password once for every login that shares
it. Dropped because one click quietly changing other logins is surprising; the
reuse line already lists the others, and each takes one click.

## Design

### Data

`LoginEntryData` gains one optional field:

```ts
/** Synced, unlike `breach`: a decision the owner made, not a device's own check. */
riskAccepted?: {
	kinds: ("breached" | "reused" | "weak")[];
	/** SHA-256 of the password they were accepted for, hex. */
	fingerprint: string;
	at: number;
};
```

The fingerprint, not a copy of the password, so the password field stays the
only place the password lives. It sits inside the encrypted entry like
everything else. `@noble/hashes` is already a core dependency, so it's
synchronous and can run in the list's render path; cache it per entry object
in a `WeakMap`, the way `usePasswordScores` caches scores.

### The rule

A small pure module, `packages/core/src/vault/risk-acceptance.ts`, owns it:

- `loginRisks(entry, leaked, reuseGroup, score)`: every warning the login has
  now, not only the worst.
- `acceptedRisks(entry)`: the accepted kinds, or none when the fingerprint
  doesn't match the current password.
- Open warnings = current minus accepted.

`LoginHealth` gains `"accepted"`: a login with warnings, all of them accepted.
Otherwise health is the worst open warning, as today. `isAtRisk` keeps its
meaning (not strong, not accepted), so the status bar, the Overview and the
`atRisk` filter need no change of their own. `riskOf` returns no badge for
`"accepted"`.

### One login

In the login's detail view, under **Password**, after the warning lines.
That's where the reasons are on screen, so accepting follows looking (#373:
"dismiss the warning after the inspection"). No confirmation dialog: it's one
click to undo, and the facts stay visible.

At risk:

```
Password                          ••••••••••••   [copy] [Aa] [eye]
Weak password                                   Accept risk   (warning; small link)
Another login uses this password                      (warning, link)
Checked for breaches 3 days ago                       (muted)
```

Accepted:

```
Password                          ••••••••••••   [copy] [Aa] [eye]
Weak password (risk accepted)                 Warn me again   (muted; small link)
Another login uses this password (risk accepted)      (muted, still a link)
In a known data breach (risk accepted)                (muted)
Checked for breaches 3 days ago                       (muted)
```

- **Accept risk** and **Warn me again** are small links on the right of the
  first line, so the next line keeps the full width.
- **Accept risk** accepts every warning the login has right now and stores the
  current password's fingerprint.
- The red "This password appeared in a known data breach." alert at the top
  goes away once the breach is accepted; the muted **In a known data breach**
  line under Password takes its place, so the fact is still on the login.
- Partly accepted (say weak accepted, breach found since): the accepted lines
  are muted with **(risk accepted)**, the new one keeps its warning colour and
  the alert, and **Accept risk** shows again. Using it adds the new kind.
- **Warn me again** removes the field.

### Many logins

One entry in the selection's **Actions** menu, **Accept risk**, registered in
`app/bulk-actions` like the others, after the tag actions and before Move to
vault. The usual path is **3 at risk** in the status bar, **Select items**, **Select all**,
**Actions**, **Accept risk**.

```
3 selected                       Deselect all   [Actions ▾]   ✕
                                                 Export selection
                                                 Add tag
                                                 Remove tag
                                                 Accept risk
                                                 Move to vault
                                                 Archive
                                                 Restore
                                                 Delete
```

```
┌──────────────────────────────────────┐
│ Accept risk for 3 logins?            │
│ They no longer count as at risk.     │
│                                      │
│              [Cancel] [Accept risk]  │
└──────────────────────────────────────┘
```

- It goes through a confirm dialog. The registry requires that of every bulk
  action, and it matters more here with no bulk undo: one tap shouldn't silence
  a whole vault's warnings. The single-login button stays one click.
- Each login gets its own warnings and its own password's fingerprint, exactly
  as if its own button had been used. The count in the title is only the logins
  that change, the way Archive counts only what it moves: strong logins, logins
  not scored yet, logins already fully accepted and other entry types are left
  alone.
- It greys out when no selected login has an open warning.
- A selection can include logins the current filter hides. The selection bar
  already says "# hidden by the current filter", so the dialog doesn't repeat it.
- Plumbing: an action's `isEnabled` sees only raw entries today, and an entry
  alone can't say whether it's reused (that needs the whole vault) or weak
  (that needs the async score). `BulkActionContext` gains a lookup from the
  list's items (`VaultHomeRoute` already builds health for every entry,
  filtered or not), and `isEnabled` receives the context. The dialog uses the
  same lookup.

### Accepted logins

Accepted rows carry no badge, and the vault list gets no filter or link for
them. Each login says it was accepted in its own detail view, with **Warn me
again** there.

Vault Health's **Accepted risks** category lists them. It reads the same
helper: `vaultHealth()` keeps each login's accepted kinds that still have a
warning (`report.accepted`), sorted by `riskAccepted.at`, newest first. Each
kind has its own **Warn me again**, which writes the login's other kinds back
unchanged. Accepting from Vault Health is the same `setAcceptedRisks` write as
**Accept risk** on the login, a reuse group's members in one call, so it
persists and syncs. Its Undo notice flips back only that notice's kind on each
login, other kinds as they are now, and only while the login still has the
password it had then. HTTP addresses are findings with **Review address**,
never acceptances.

### Writes, sync and files

- **Accepting** is `setAcceptedRisks`, one mutation over a list of decisions
  (`{ id, password, kinds }`, no kinds to take it off), so a bulk accept is one
  vault write and the detail button calls it with one. A decision is skipped
  when its login no longer has the password it was made for, and one that
  changes nothing writes nothing. Like `setTags` it is a restamped edit, so it
  syncs, and it leaves `updatedAt` alone (accepting isn't an edit of the login,
  and "Recently updated" shouldn't jump). The breach write-back, by contrast, is
  per device and never restamped.
- **Edits** carry the field through when the password is unchanged (editing a
  website or username keeps the acceptance) and drop it when the password
  changes. The fingerprint makes a missed path harmless, so this is hygiene, not
  the safety rule.
- **Sync**: a part of its own (any field not in `NOT_PARTS` is), so an accept on
  one device and an edit on another both survive a combine. If a combine pairs
  it with another device's new password, the fingerprint voids it. Both devices
  changing it apart (two accepts, or an accept and a Warn me again) would be a
  conflict under the general part rule, far too loud for this, so combine rules
  version 4 lets the later change win, like an icon's (`chooseLater` in
  `sync/combine.ts`, pinned by a golden vector). Warn me again records the
  cleared part's stamp, so it outranks an older accept. An older app keeps the
  field it doesn't know through its own edits (entries aren't stripped on read
  or write) and shows the login at risk; if it changes the password, the
  fingerprint voids the acceptance. An older app on rules version 3 leaves two
  accepts made apart as a conflict; the newer app's combine replaces it.
- **Imports**: add it to `METADATA_KEYS` in `entry-identity.ts`, like `tags`
  and `breach`, so re-importing a file still matches the login.
- **Duplicate** drops it, like `breach` and `passkeys`: the copy is a new login
  and now reuses the password.
- **Exports**: a `.bramble` backup keeps it; other formats pick their own
  fields and leave it out.

### UI strings

New: **Accept risk**, **(risk accepted)**, **Warn me again**, **In a known data
breach**, and for the bulk dialog **Accept risk for # logins?** (plural),
**They no longer count as at risk.** and the busy label **Accepting…**.

### Help

`website/src/content/docs/what-you-can-store.mdx`, **Password warnings** gains a
paragraph gated on the commit: what Accept risk does, accepting many at once
from **Select items**, that a new password or a new warning brings the login
back, and **Warn me again** on the login.

### Tests

- Unit: `risk-acceptance.ts` (fingerprint mismatch voids it; a new kind is open;
  all accepted is `"accepted"`; no field is today's behaviour),
  `list-item.ts` health, and the bulk action's `isEnabled` on mixed
  selections.
- Sync: `sync/combine.test.ts` (accept beside an edit, beside a new password,
  on both sides, and against a Warn me again), the golden vector, and
  `entry-mutations.test.ts` (restamped, `updatedAt` kept, skipped on a changed
  password, the clear stamped).
- e2e: `e2e/extension/password-health.spec.ts`: a weak login, Accept risk, the
  count drops and the badge goes; Warn me again brings it back; change the
  password and it's at risk again. In bulk: Select all, Accept risk, the
  dialog's count, **N at risk** gone, and one of them opened shows Risk
  accepted. `e2e/sync/accept-risk.spec.ts`: an accept on the laptop shows on
  the phone and Warn me again on the phone shows on the laptop; both accepting
  apart (each with an edit of its own, so the check can only pass once they've
  met) ends combined, with no conflict.

## Calls I made

- Approach A over the tag idea on #314, for the reasons above.
- All three warnings can be accepted, breached included: every 4-digit PIN is in
  a breach, so leaving breaches out would leave #314's main case unsolved.
- Per login, not per reused group.
- The login's detail view and the selection's Actions menu; no row-menu
  shortcut.
- No feature flag: it's small, opt-in per login, and one click to undo.

## Settled while building

- The edit screen keeps every field it doesn't edit (`mergeEdit`), so an
  acceptance survives a username edit with no code; `EntryEditRoute` drops it
  beside `breach` when the password changes. Other paths rely on the
  fingerprint.
- A login whose known warnings (breach, reuse) are all accepted reads as
  accepted before its password is scored; if the score then finds it weak and
  weak wasn't accepted, it turns to weak, the same moment today's unscored
  logins get their standing.
- In the detail view, a breach counts as a warning whenever the login holds a
  breached result, as the alert does, even with checks off; the list counts it
  only while checks are on, as before.
- `combine-into.ts` is unchanged: whatever acceptance it keeps, the fingerprint
  decides whether it applies.
