# Multiple vaults plan: parallel vaults on one device

Plan for letting one install hold more than one vault side by side, and pick which
to unlock at launch. Handy for sharing a device between people, or walling off
separate sets of logins behind their own master passwords. Listed as a roadmap
item in the README.

Touches every layer that today assumes exactly one vault: storage
([storage.md](storage.md)), the vault format ([vault-format.md](vault-format.md)),
unlock ([auth-and-unlock.md](auth-and-unlock.md)), routing
([routing.md](routing.md)), sync ([p2p-sync.md](p2p-sync.md)), and mobile autofill
([autofill.md](autofill.md), [mobile-port.md](mobile-port.md)). Read those first;
this document only describes the deltas.

## Bottom line

- **A vault gets a local UUID and an optional local label, both kept outside the
  encrypted blob.** No vault-format change, no Rust change, no migration of the
  crypto path. This matches how security-key labels are already stored (in local
  metadata, keyed by slot id, never in the blob). The `groupKey` already gives a
  synced vault a portable cross-device identity, so an in-blob id buys little for a
  real compat cost (see [Why not an in-blob id](#why-not-an-in-blob-id)).
- **One vault is unlocked at a time.** The crypto adapter holds a single VEK and
  the mobile Rust core is a process-global singleton; rather than rework both, the
  active vault is swapped by locking and reselecting. This keeps `VaultProvider`
  largely intact. **Superseded on the extension (2026-07): vaults now unlock
  independently via a background per-vault VEK map, because the single global VEK
  was corrupting freshly created vaults. Mobile stays single-active. See
  [Per-vault VEK](#per-vault-vek).**
- **Sync runs only for the active (unlocked) vault in v1.** Merging a vault needs
  its VEK (the entries list is VEK-encrypted, not just the per-entry secrets), so
  "sync every vault in the background" would mean holding every vault's VEK in
  memory at once, a security regression. A vault catches up the moment you open it,
  which is already how mobile behaves. Scheduled cloud backups still cover every
  vault, because they copy the sealed blob and need no VEK.
- **One "primary vault" per device** is what mobile autofill serves, what biometric
  unlock is armed for, and what the picker pre-selects. Secondary vaults are
  password / security-key / recovery only until per-vault native caches are a
  fast-follow. **Superseded (2026-07): there is no primary vault. Autofill and
  biometric follow the active unlocked vault. See [Per-vault VEK](#per-vault-vek).**
- **Order of work:** core storage + registry first (no UI), then the create + pick
  UI, then per-vault sync, then mobile autofill / biometric, then per-vault
  backups. Each phase ships on its own.
- **Keeping several vaults open ([#356](https://github.com/bramble-sh/bramble/issues/356)).** A vault
  stays unlocked after a switch until its own auto-lock timer runs out, and autofill suggests from every
  open vault, grouped by vault. Built on every app (2026-12-27), behind the `severalVaults` flag, **off**:
  a switch locks the vault you leave, as before. See
  [Keeping several vaults open](#keeping-several-vaults-open).

## What single-vault looks like today

The choke points, so the deltas below have context:

- **One blob at a fixed key.** Extension `VAULT_BLOB_KEY = "vault-blob-b64"`
  (`clients/extension/src/storage.ts`), mobile `VAULT_FILE = "vault.vlt1"`
  (`clients/mobile/src/adapters/storage.ts`). The shared `StorageAdapter`
  (`packages/core/src/adapters/storage.ts`) is id-less by design: `readVaultBlob()`
  / `writeVaultBlob(blob)` take no identifier.
- **No vault identity anywhere.** The VLT1 header is `MAGIC + VERSION + slotCount`
  with no id, label, or timestamp (`packages/core/src/vault-format.ts`). A vault is
  identified purely by its storage location.
- **Flat global metadata.** `sync.group`, `sync.deviceKeypair`, `sync.signingKey`,
  `sync.deviceId`, `sync.relay`, `sync.iceUrl`, `sync.lastSyncedAt`, `backup.*`,
  `pref.*` are all un-namespaced, implicitly belonging to "the" vault.
- **Create overwrites.** `createVault` (`packages/core/src/hooks/useVault.tsx`)
  writes the fixed key with no "does a vault exist?" guard, after wiping sync
  identity via `resetSyncState`.
- **The router only arbitrates unlock vs unlocked.** `authRoute` (`/`) shows
  unlock; setup is out of band (`firstRun = !hasVault` in
  `screens/Auth/Auth.tsx`, `shell.openSetup()` opens `OptionsApp`).
- **One VEK, one sync session.** The crypto adapter holds a single VEK; the
  extension offscreen and mobile manager each hold a single sync session.

## Data model

### The registry (device-local, never in the blob)

A small registry in platform metadata is the source of truth for what vaults exist:

```
vault.registry   -> [{ id: uuid, label: string, createdAt: number }, ...]
vault.primaryId  -> uuid            // the primary vault (autofill / biometric / default pick)
```

Both are device-local, and neither is in a blob header: the header is the one
readable-at-rest part of a vault, so a label there would leak vault names. The label
was also a per-device preference at first. Since 2026-11 it follows the vault
instead: the name is a synced setting inside the encrypted payload (`vault.name`, see
[synced-settings.md](synced-settings.md)), renaming renames it on every device, and a
joining device receives it. The registry label is the cached copy the locked screens
show.

Label policy: labels are **optional** and **need not be unique** (the id
disambiguates). A vault with a blank label is displayed as "Vault N", where N is the
record's `number`: one more than the highest on the device when it was added, and
never changed after. It used to be the vault's place in the list, so deleting Vault 1
renamed the rest Vault 1 and Vault 2, and the deleted vault looked like it was still
there. A registry from before `number` gets the numbers it showed at the time.

### Per-vault storage keys

Everything that belongs to a vault is namespaced by its id. Everything that is a
device setting stays global.

| Key (pre-namespacing) | Multi-vault | Scope |
|---|---|---|
| `vault-blob-b64` / `vault.vlt1` | `vault-blob-b64:<id>` / `vault-<id>.vlt1` | per vault |
| `vault-blob-backup-b64` / `vault.vlt1.bak` | `...:<id>` / `vault-<id>.vlt1.bak` | per vault |
| `sync.group` | `sync.group:<id>` | per vault |
| `sync.deviceKeypair` | `sync.deviceKeypair:<id>` | per vault |
| `sync.signingKey` | `sync.signingKey:<id>` | per vault |
| `sync.deviceId` | `sync.deviceId:<id>` | per vault |
| `sync.lastSyncedAt` | `sync.lastSyncedAt:<id>` | per vault |
| `backup.targets` / `backup.config` | `...:<id>` | per vault |
| `pref.biometricPasscodeFallback` | `pref.biometricPasscodeFallback:<id>` | per vault |
| `pref.biometricAutoPrompt` | `pref.biometricAutoPrompt:<id>` | per vault |
| `pref.breachCheckEnabled`, `pref.autofillQuickType`, `pref.copyTotpOnFill`, `pref.passkeyConfirmOncePerUnlock` | `...:<id>` ([since 2026-12](#four-switches-that-moved-from-the-device-to-each-vault)) | per vault |
| `sync.relay` / `sync.iceUrl` | unchanged | device (signaling endpoints) |
| `pref.autoLockMinutes` | unchanged, and `pref.autoLockMinutes:<id>` over it for a vault with its own ([What locks](#what-locks)) | device, or per vault |
| theme, locale | unchanged | device |
| `pref.securityKeyLabels` | unchanged (keyed by globally-unique slotId) | device |
| `vault.vek` (session VEK) | unchanged (one active vault) | device |

The two biometric prefs are per vault because they describe ONE vault's unlock gate,
not the device: the gate itself is a per-vault keychain item. They shipped flat, and a
second vault then opened already showing passcode fallback and unlock-on-open switched
on, having never been given either - after which the re-arm wrote that borrowed setting
into the second vault's gate. See docs/auth-and-unlock.md for the full invariant list.

Giving each vault its own `sync.deviceKeypair` / `sync.signingKey` / `sync.deviceId`
falls out of namespacing and is also the more private choice: a peer in vault A's
roster cannot correlate this device into vault B's roster. It matches the existing
reset-on-new-vault behavior, which already treats sync identity as belonging to one
vault.

### Four switches that moved from the device to each vault

Since 2026-12 each vault has its own (`vault/own-switches.ts`): breach checks, keyboard and
AutoFill suggestions, copying a 2FA code on a fill, and confirming passkeys once per unlock. Each
acts on a vault's data (its passwords' hash prefixes, its usernames, its codes, its passkeys), so
turning one on in one vault said yes for all of them.

The app gives the device's value to **every** vault here, hidden ones included, then deletes it
(`carrySwitchesToVaults`). The user had seen them apply everywhere, so nothing changes for the
vaults they have, and a vault made later starts with all four off. Until the app has run once, the
extension's background and Android's autofill go by the device's value.

- On iOS and macOS the OS keeps the suggestions of every vault that has them on. Turning them off
  in one vault removes that vault's; turning them off in the last one removes every login and code
  suggestion, untagged and leftover ones included (`suggestLogins`).
- On Android with several vaults open, only the logins of the vaults that have keyboard suggestions
  on get one, and the vault the autofill screens open decides whether there are any.
- A passkey goes by the vault it is in, or is being saved to.

### `StorageAdapter` changes

The id-less interface is the seam every platform implements, so the change starts
here. Add a registry surface and thread the id through blob I/O:

```
// registry
listVaults(): VaultMeta[]
createVaultRecord(label?: string): string      // allocates a uuid, registers it
renameVault(id: string, label: string): void
deleteVaultRecord(id: string): void
getPrimaryVaultId(): string | null
setPrimaryVaultId(id: string): void

// blob I/O, now per vault
hasAnyVault(): boolean
readVaultBlob(id: string): Uint8Array | null
writeVaultBlob(id: string, blob: Uint8Array): void
restoreVaultFromBackup(id: string): Uint8Array | null

// per-vault metadata helper, so sync/backup code stays readable
getVaultMeta(id: string, key: string): string | null
setVaultMeta(id: string, key: string, value: string): void
removeVaultMeta(id: string, key: string): void
```

Each platform adapter (extension, mobile) implements the namespacing and the
one-time migration (see [Migration](#migration)).

## Unlock UX: the vault picker

Drive the launch decision off vault count. `count === 1` must look exactly like
today, so single-vault users see no change.

- **0 vaults** -> setup (create the first vault), as today.
- **1 vault** -> that vault's unlock screen directly, no picker.
- **N vaults** -> a picker: one row per vault (label, and how it syncs: "This device only", or
  "Synced · 3 devices · 5 minutes ago" from its roster and `sync.lastSyncedAt`, both outside the
  vault so a locked one has them (direct sync stamps it, and so does a mailbox round that leaves
  the device up to date with another one); it showed the created date until 2026-11-30), styled on the
  existing passkey picker (`choiceRow` in
  `clients/extension/src/content/html/save-passkey-body.ts`, styles
  `.tp-choice` / `.tp-avatar` in `content/html/corner-styles.ts`), plus a "Create
  new vault" row (the passkey picker already has a "create new" row variant to copy)
  and a "Restore from backup" row. The primary vault is pre-highlighted / first.
  Vault labels are shown here, before any unlock; this is an accepted, deliberate
  choice (the labels are already device-local plaintext, and revealing that a vault
  named "Work" exists is not a meaningful leak).

Selecting a vault sets the active id and shows that vault's unlock screen, whose
method chips (password / security key / biometric / recovery) then reflect that
vault's slots. After unlock, `/vault` as today. A "Switch vault" action locks and
returns to the picker.

Exception (extension): a view the background opens for a page to unlock in (the autofill
"Vault locked" row, the corner prompt's "Unlock & Save", a passkey request) skips the picker
and boots on the unlock screen of the vault the UI last opened. That id is
`vault.lastOpenedId` in `chrome.storage.local`, written on `VAULT_OPENED` so it survives lock.
Before opening the view the background writes it as `vault.activeId` (only when no vault is
selected), which the UI already restores on boot. "Choose a different vault" still reaches the
picker. A deleted vault falls back to the picker.

### Router and context

Extend the router context slice from `{ isLocked, ready, entries }` to also carry
`{ count, activeId }`. Add a `/select` route for the picker.

- `authRoute` (`/`): if `count > 1 && activeId == null` redirect to `/select`;
  else render unlock for the active / sole vault. Keep the documented hydration
  asymmetry: do **not** gate `authRoute` on `ready`, and make sure the new
  `/ <-> /select` pair cannot loop during the `(isLocked=false, ready=false)`
  mount window. Selection state must be part of the injected context and follow the
  same "context not ready, don't decide" rule (see [routing.md](routing.md)).
- `/select`: the picker. Selecting sets `activeId` in the registry provider and
  navigates to `/`.

A new `VaultRegistryProvider` sits above `VaultProvider` and owns the vault list,
`primaryId`, `activeId`, and the select / create / rename / delete actions.
`VaultProvider` consumes `activeId` and passes it into every storage call; when
`activeId` changes it reloads (`hasVault`, slots, `isLocked = true`,
`entries = []`). `useVault` stays almost as-is, just parameterized by the active id.

## Create, switch, delete

- **Create** allocates a new registry record and writes a fresh blob under
  `...:<newId>`, instead of overwriting. It must not touch any other vault's blob or
  sync state. The per-vault `resetSyncState` only clears the new vault's namespace.
  The first vault created becomes the primary by default.
- **Switch**: see [Switching from the header](#switching-from-the-header).
- **Delete** is destructive and irreversible, and it only removes **this device's**
  copy: a synced copy on another device survives, and the UI must say so plainly so
  nobody reads delete as destroy-everywhere. Delete wipes that vault's blob, backup
  snapshot, and every `sync.*:<id>` key, removes the registry record, and if it was
  the last vault drops back to first-run setup.

  It must also erase everything else keyed to that vault, or the bytes are gone while
  readable copies of the contents and the key that opens them live on:
  - the mobile credential provider's mirror (`autofill.clearProviderData`). The App Group
    bundle + slot are a self-contained, master-password-openable copy of the vault, and
    they are NOT namespaced by id, so nothing else reclaims them. `clearIndex` does not
    do this: it is a no-op on iOS by design, since the mirror has to survive lock.
  - the biometric VEK item (`biometric.disable(id)`), which also drops the shared autofill
    mirror of that VEK. Otherwise the key outlives the data it opened.

  - its backup targets (`backup.targets:<id>`), which hold cloud credentials wrapped under
    the vek that just went away.

  All of it is best-effort (`.catch`): once the blob is erased the delete has to finish,
  so a failing native call can't strand a half-deleted vault. `primaryId` no longer exists.

  On Android `clearProviderData` calls `AutofillBridge.lock` for that vault, which deletes the
  Keystore key wrapping its session in `KeepUnlockedStore`, so it can't outlive the vault. The
  others' sessions stay.

### Deleting from the list of vaults asks for no password

Decided for #261. **Delete a vault** in the picker erases a closed vault
once its name is typed (`deleteLockedVault`). Deleting from **Settings**, inside an open vault, asks
for the master password or a security key; the picker doesn't, on purpose:

- **It is for the vaults a password can't be asked for**: one that won't open, one whose password is
  gone, and one deleted on another device that stays listed on this one. Before it, none of them
  could be removed.
- **Nothing it shows or opens is at stake.** The vault stays encrypted until it is gone, and no key
  or entry is read. The vault on screen is refused while it is open.
- **A password here would keep nobody out.** The file is in the browser profile or the app's own
  storage, and whoever is at the device can remove the extension or the app, or clear its data, and
  lose every vault at once.
- **Nothing else fits in its place.** Each vault stands alone, so another vault's password should
  have no say over this one, and the picker runs where there is no device check to ask for.

What it does ask for is the vault's name, typed, so a stray click deletes nothing, and the dialog
says it can't be undone. Only this device's copy goes: other devices and backups keep theirs, which
is what brings back a vault deleted by mistake or by someone else.

## Switching from the header

The open vault's name in the app header is a menu: every listed vault, the open one ticked,
and "Add a vault" (which opens the setup flow). It is shown with one vault too, since
"Add a vault" was otherwise only on the unlock screen.

```
 (o) Bramble · Personal v
   ┌──────────────────────┐
   │ (o) Personal       ✓ │
   │ (o) Family           │
   │ (o) Work             │
   │ + Add a vault        │
   └──────────────────────┘
```

Picking another vault is `switchVault(id)`. It replaces Lock, "Choose a different vault" and the
picker. Like the Lock button it waits for a running save
([Lock-state propagation](auth-and-unlock.md#lock-state-propagation)).

The switch locks the vault you leave first, always, and lands on the other's unlock screen: opening the
target before closing the current one is what the corruption fixed in issue #27 was made of. `lockedByUser`
ends up false, so the target's "Unlock on open" Face ID or fingerprint prompt fires: the user asked to open
it. The select and the reset happen in one synchronous block, so React renders them together.

With the `severalVaults` flag on, the vault left stays open until its own timer closes it, and one that's
open already shows at once ([Keeping several vaults open](#keeping-several-vaults-open)). That needs a
crypto adapter with `closeVault`, which every app has now.

## Vault colours

Each vault can have one of eight colours (berry, leaf, sky, honey, rust, teal, rose, slate), or
black and white (`mono`) for someone who wants no colour at all: then the tint is the text colour,
black on light and white on dark; the picker lists it last. The colour shows where vaults are
chosen: the vault's ring in the picker, the header menu and the Move dialog. Inside a vault it tints
links and switches; the Bramble ring in the header, like every other Bramble mark, is in the text
colour (2026-12-07, at the user's ask). It is a plain colour on the ring, with no glow or gradient.

The colour is stored exactly like the name: a synced setting (`vault.color`, a colour key, not a
hex value, so the theme can tune the shades for light and dark), cached on the registry record
(`color`) for the locked screens. `useVaultIdentitySync` (it was `useVaultNameSync`) keeps both
cached values in step whenever the vault is open. An unknown or malformed value reads as no colour.

A vault with no colour gets one once this device has a second vault: the first colour no other
vault here uses (never black and white, which is only ever chosen), published as the synced setting the next time it is open. So a single-vault
install looks as it did, and a vault keeps the same colour on every device. It is picked in
Settings, under the vault's name.

An older build strips `color` from the registry when it rewrites it (zod drops unknown keys).
The next open on a current build puts it back from the synced setting.

A vault's palette (themes.md) is stored the same way: `vault.palette`, cached as `palette`.

## Moving and copying entries between vaults

"Move to vault" is a bulk action and a button on an entry. One dialog does both moving and copying:

```
 Move 4 entries to
   (o) Family
   (o) Work
 [ ] Keep a copy in Personal
```

Only the vault on screen can be written to, so a move can't work in both vaults at once. It runs in
three steps, with a switch between them that asks for the target's password unless it's open already:

1. **In the source vault.** The selection is read from disk, as the desktop combine does
   (`collectCarry`, see [desktop-link-onboarding.md](desktop-link-onboarding.md)), with its
   attachments staged. For a move, the ids and stamps of what is moving are sealed under the source
   vault's key (`transfer.out:<sourceId>`). Then `switchVault(target)`.
2. **In the target vault**, once it is unlocked and loaded, and once its own landed moves out are
   done (step 3 runs first for every vault that opens). The carry is placed with the combine's
   dedup (`placeCarry`) and written in one `importEntries`. An exact copy already there is folded in,
   not added twice. Look-alikes are added too: the user picked these entries, so nothing is held
   back to ask about. Then the target is read back from disk, and every carried entry must be there
   by content (`entryContentKey`). Only then is the move recorded as landed
   (`transfer.landed:<sourceId>`, the move's random id only). The toast says "Moved to Family".
3. **The next time the source vault is open on this device,** once it has loaded, the landed moves
   are applied: each entry is deleted if its stamp is still the one sealed in step 1 and it has no
   conflicting version. One edited since (here or by sync) stays where it is. A move that never
   landed (cancelled, failed, the popup closed) is dropped, and nothing leaves the source. A list
   that won't decrypt is kept for the next open, and the vault takes no carry until it has been
   read.

Step 3 before step 2 is what makes moving an entry straight back safe. Without it, the copy coming
back would fold into the original still waiting to be deleted, and go with it.

What this guarantees: nothing is removed from a vault until a copy of it has been read back from
the other vault's file. A move that can't finish becomes a copy, never a loss.

- **Conflicts.** An entry with an unresolved sync conflict can be copied (its shown version) but not
  moved, since the move's delete would take the other versions with it. The dialog says to resolve
  it first. A conflict that syncs in after the move started is caught in step 3: the shown version
  keeps its stamp, so the stamp alone wouldn't notice.
- **Attachments, passkeys, TOTP and old passwords** travel with the entry (`ownVault: true`).
  Carrying an attachment needs `VaultFiles.stage`, which only the browser extension has. Elsewhere
  the dialog won't move an entry that has one, and a copy says its attachments stay. If an
  attachment can't be staged, or a matched entry's tags don't all fit, the move becomes a copy and
  the toast says so.
- **The carry lives in memory** between steps 1 and 2 (`VaultTransferProvider`, above the router),
  like the combine's. The toolbar popup closes on any click elsewhere, and hands a key unlock to a
  window in some browsers, so it never carries one: `start` opens the detached window with what was
  picked (`HandedTransfer`, ids only), and the move runs there, after that vault's own step 3.
  Closing that window before the unlock drops the move, which leaves both vaults as they were.
- **Step 3 only happens on this device.** Other devices syncing the source vault see the moved
  entries until this device opens it again and syncs the deletes.
- **Deleting a vault, or rotating its key,** drops its own `transfer.out`: those entries stay where
  they are.
- **Where you end up.** In the target vault.

## Restore destination

Reachable from the setup flow and from Settings -> Data -> "Restore from backup". After
the backup has been opened (non-destructively, as today):

- **0 vaults (true first run):** restore fills the first vault and unlocks it in place
  (the un-suffixed legacy blob), with an optional label. Unchanged.
- **A vault already exists:** restore is added as a **new** vault (`createRecord(label)` +
  `writeVaultBlob(bytes, newId)`), created **locked**; the user opens it from the picker
  with what opened the backup. It never overwrites an existing vault, and its sync identity
  is empty (namespaced keys don't exist yet), so no `resetSyncState` is called and other
  vaults' sync state is untouched.

**Shipped this way (safe subset).** The earlier plan offered "replace an existing vault
(choose which)" as an option; that destructive path is intentionally dropped for now, since
a stray restore silently overwriting the on-device vault was a real data-loss footgun (the
old `restore()` did an id-less `writeVaultBlob` -> primary + a wildcard `resetSyncState`).
"Replace a specific vault" can come back later as an explicit, warned choice. Backup files
carry no identity (no in-blob id), so the user's explicit action is the matching mechanism.

## Setup shell: one tabbed flow (create / restore / join)

**Since 2026-12-29 the tabs are a first screen of choices, the same in every app.** Every way in says
**Add a vault** (the welcome screen, the unlock screen, the picker, the header's menu) and opens
three rows (`SetupChoices.tsx`): **Create a new vault**, **Join a device**, **Restore or import**.
Each opens its form, with Back to the rows; Cancel, Escape and Android's back leave from there. Add a
device can then name one path that is right whatever the other device is and holds. The first
vault's color is still picked on the welcome screen, above Add a vault, and its create form doesn't
ask again. What follows describes the tabs these replaced; the panels and callbacks behind them are
the same.

`VaultSetup` (driven by `OptionsApp.SetupShell`) is a single tabbed flow used for BOTH first-run
(0 vaults) and add-a-vault (1+). The tabs are the same in both views - **Create new vault /
Restore from backup / Join a device** - and the only difference when adding is a vault-name field
and an "Add a vault" heading (`adding = vaults.length > 0`). Each tab renders its panel inline,
driven by a plain callback prop (`onCreate` / `onRestore` / `onJoin`); none swaps the page.

- **Dropped the old first-run "Open existing vault" tab.** It was a master-password form that
  decrypted the on-device blob (`unlock`), but it only ever appeared with 0 vaults - with 1+ the
  shell is already the add-a-vault view, which never had that tab - and with 0 vaults there is
  nothing on-device to unlock (`readDecodedBlob` just fails). The real "bring an existing vault"
  path is the `.bramble` restore. `VaultSetupMode` is now `"create" | "restore" | "join"` (no
  `"open"`); the dead `onUnlock` plumbing and `PasswordCard`'s unlock branches were removed. The
  "Point at your existing vault file" copy was misleading - `unlock` never picked a file. (a7f0a2b5)
- **"Restore from backup" is a real tab, not a page swap.** Its panel is an embedded `RestoreShell`
  rendered inline (an `embedded` prop drops the full-screen wrapper + its own header; `SetupHeader`
  supplies the title), so the header + tabs stay put - matching Create and Join. On success it
  bubbles `onRestored({ addedNew })` so the setup flow owns the terminal (a new "Vault added"
  screen for a restored-into-new locked vault, else "Vault unlocked"), consistent with
  create -> recovery-code and join -> connecting. `RestoreShell` is imported directly (not `lazy`):
  it only decodes a `.bramble` blob with deps already in this bundle, so a lazy fetch would just lag
  the primary tab; only the genuinely-heavy `ImportShell` (kdbx/csv parsers) stays lazy. The
  standalone `?screen=restore` path (Settings -> Data -> Restore) is unchanged - still full-screen
  with its own done screen. (e94c8827) The always-true `restore` capability that gated the setup
  `onRestore` prop + the Settings "Import a backup" row was removed as dead indirection (both are now
  unconditional; commit a04bcfc1).
- **"Join a device"** is a tab shown in every circumstance, on every platform (`canJoin = true`).
  Join is just "create a vault + pair into it", and creating a parallel vault is already offered, so
  gating join alone was inconsistent. On mobile the joined vault is single-active like any other
  (only the active vault syncs; it goes quiet in the background after a switch) - a UX caveat, not a
  breakage. The `perVaultSync` flag no longer hides this tab; it now only describes simultaneous
  multi-vault sync (extension). See
  [Join adds a vault instead of overwriting](#join-adds-a-vault-instead-of-overwriting).
- **Auth screen.** The "New to {app}? / Create new vault" prompt under the unlock form is hidden
  when `vaults.length > 1`: with multiple vaults the pre-unlock picker owns "create another vault",
  so the link there is redundant. Still shown for a single vault (no picker to fall back on).
  (20b9be96)

## Sync

The sync **engine** is already vault-agnostic and needs no change: signaling rooms
are derived from the `groupKey` (`deriveRoomId` in `sync/nostr.ts`), so different
vaults already land in different rooms and never cross-talk; the merge kernel
(`sync/merge.ts`, `sync/apply-remote.ts`) is a pure port-driven function; and core
sessions are handles, not singletons (`transport/peer-session.ts`). The work is all
in the persistence and host wiring around it.

### Active-vault-only in v1

Merging a vault requires its VEK. The per-entry secrets stay sealed through a
merge, but the **list** of entry envelopes is itself VEK-encrypted (the HLC stamps
ride under the VEK but outside the per-entry DEK, `vault-format.ts`), and the merge
must decrypt that outer layer to compare stamps and reseal the merged list
(`sync/entries-blob.ts`). That is why sync is torn down the instant a vault locks.

So syncing every enrolled vault in the background would mean holding every vault's
VEK resident, i.e. every vault effectively unlocked while the user opened one. That
is a security-model regression and collides with the single-VEK core (process-global
on mobile). The cost is not the sockets (one relay socket + one peer connection per
device + two timers per vault, all cheap and linear, and the relay socket could even
be multiplexed since the protocol already accepts multiple rooms). The cost is VEK
residency.

v1 therefore syncs only the active (unlocked) vault. Switching vaults tears down and
restarts the session on the new one. This is nearly free (today's single session,
re-pointed at the active id) and is already how mobile behaves (mobile only syncs a
vault while it is open, per [p2p-sync.md](p2p-sync.md)). A vault you do not open on a
device catches up the moment you open it. The implicit-backup promise is preserved
by scheduled cloud backups, which upload the sealed blob and need no VEK, so those
genuinely can run for every vault.

Continuous background-sync-all is a **later** project: it needs a separate per-vault
"sync key" that opens only the mergeable outer index without exposing entry secrets,
cached while the vault is otherwise locked. That is a real crypto/format change, out
of scope here.

### The seven sync keys, and which are per-vault

There are exactly seven `sync.*` metadata keys. Five are per-vault (they identify one
vault's group + this device's membership in it); two are device-global endpoints:

| Key | Holds | Per-vault? |
|---|---|---|
| `sync.group` | group key + roster | per-vault |
| `sync.lastSyncedAt` | last-reconcile timestamp | per-vault |
| `sync.deviceId` | this device's roster node id | per-vault |
| `sync.deviceKeypair` | Noise static keypair | per-vault |
| `sync.signingKey` | Ed25519 roster-signing keypair | per-vault |
| `sync.relay` | signaling relay URL | device-global |
| `sync.iceUrl` | ICE/TURN URL | device-global |

The three identity keys are semantically per-vault (they authenticate this device in one
vault's roster) but are stored flat today (extension: `chrome.storage.local`, the private
halves now sealed under the vault's key, see [sync-keys-at-rest.md](sync-keys-at-rest.md);
mobile: `deviceKeypair`/`signingKey` in the Keychain/Keystore secure store, the rest in
Preferences). `sync.relay` / `sync.iceUrl` stay flat.

### Namespacing: every vault by id, one-time copy migration

**Every** vault is addressed by id: its blob at `<base>:<id>`, its five `sync.*` keys at
`<base>:<id>`. `syncKeyFor(flatKey, vaultId)` (`packages/core/src/sync/sync-keys.ts`) always
returns `<flatKey>:<vaultId>`; `blobKeyFor(id)` always returns `<base>:<id>`. There is no
"legacy vault" special case and no `legacyBlobVaultId` in the registry.

A pre-namespacing single vault (blob + `sync.*` keys at the un-suffixed locations) is brought
into the namespace by a **one-time copy migration** in the storage adapter's `runMigration`
(`storage.ts` extension, `adapters/storage.ts` mobile). It **copies** the flat blob, its recovery
snapshot, and the five sync keys to their `:<id>` names, then writes the registry (the cutover),
then deletes the flat keys. A copy, never a move, so it is crash-safe under MV3's ~30s
service-worker deaths: an interrupt before the cutover just re-runs (the flat data is still
authoritative); after it, the flat keys are unread orphans that best-effort cleanup removes. It is
concurrency-safe (`copyFlatVaultToNamespaced` copies only values that still exist, so a racing
context can't clobber a namespaced key with null; and on the extension, where two UI documents can
race the first-run migration with separate per-context memos, every no-registry cutover write
re-checks for a registry a racing context published first and adopts it, so concurrent migrations
converge on one vault id instead of the loser clobbering the winner's registry - pinned by
deterministic racing-context tests in `storage.test.ts`) and value-preserving (byte-identical sync keys →
the device's Noise static / roster id / groupKey are unchanged → **peers keep recognizing it, no
re-pair**). An install already on the transitional layout is detected by raw-reading the retired
`legacyBlobVaultId` pointer (Zod strips it on a normal parse) and migrating the vault it names.
Runs identically on the extension (`chrome.storage.local`) and mobile (native filesystem +
Preferences). See the migration tests in `storage.test.ts` on both platforms.

### The active vault must reach the background

Today sync binds to the **primary** vault, because the port reads the blob with no id
(`vault-io.ts` `readVaultBlob()`/`writeVaultBlob()` -> `reg.primaryId`), and the background
has no notion of an active vault. For active-vault-only sync the background needs the
active vault id:

- **Extension:** the UI/background writes the active vault id into `chrome.storage.session`
  (alongside the VEK) on unlock, and clears it on lock. The background reads it in
  `maybeStartSync`, in `vault-io` (so the port reads/writes the *active* vault's blob), and
  when building the per-vault sync keys. The blob-change trigger (`background.ts` watches
  only the un-suffixed `VAULT_BLOB_KEY`) must also watch the active vault's namespaced key.
- **Mobile:** single webview context, so `sync-manager` can read the registry's active id
  directly; its `blobStore` (bound once to primary today) must read the active vault.
- On a **vault switch**, tear down the single session and restart it for the new active
  vault (nothing restarts it on switch today).

### Join adds a vault instead of overwriting

`joinGroup` currently overwrites the single blob (`useSyncEnrollment.ts:297`
`writeVaultBlob(...)`, id-omitted) and replaces the one `sync.group` (`:298-301`). Change
it, mirroring `createVault`, to: `createRecord(label?)` -> `newId`, `writeVaultBlob(bytes,
newId)`, and write the received group under `sync.group:<newId>`. **Dedup by groupKey:**
before creating a record, scan existing vaults' `sync.group` values for a matching
`groupKey` and merge into that vault instead. The pairing code carries only the `groupKey`
(no vault id/name), which is the sole cross-device vault identity, so it's the dedup key.
`rotateDeviceId` (`useVault.tsx:347`, clears the device-global `sync.deviceId`) becomes
per-vault (rotate the joining vault's `sync.deviceId:<newId>`), and the join must not call
`resetSyncState` (which would wipe other vaults' sync).

### The enrolled device is rostered in the host, not just the popup

The inviter adds a freshly-joined device to its **local** roster in the sync **host**
(`offscreen-core.ts` `addEnrolledToLocalRoster`, on `addToRoster`, before the vault is sent), not only in the popup
(`useSyncEnrollment`'s enrolled handler). The popup path is fragile on **Firefox**: the sync
host runs in the background event page, kept alive through the enroll, but the popup closes
on focus loss and drops the `SYNC_EVENT('enrolled')` — so the roster write never lands where
the ongoing sync (also the event page) reads it via `syncLocalRoster`, and the reconnecting
joiner is rejected `not in roster` (`roster-sync.ts` `inRoster`), which then times out its
handshake. Chromium's persistent offscreen + reliably-open popup masked it. The host signs
the joiner's entry with the inviter's admission material (rides the invite as
`EnrollInviteMsg.admission`; the password already ships for the same-password check) and
merges it as a CRDT union, so it never revokes existing devices. It is idempotent with the
popup write (deterministic Ed25519 over the same canonical entry), which stays as the
UI-refresh path. Security-key inviters (no admission material) add the joiner unsigned,
tolerated through the phase-1 rollout. Landed `57944af1`.

### resetSyncState, per-vault

The extension's `resetSyncState` (`shell.ts:230`) wildcard-removes every `sync.*` key;
mobile's (`sync-manager.ts:341`) removes an explicit list plus the secure-store keys. Both
must scope to one vault's namespace, so creating or restoring a vault never disturbs
another vault's pairing. The device-management (roster) UI (`SyncConnectSection`) also
becomes per-vault: it shows the active vault's roster, not a global device list.

### Increment order

1. `syncKeyFor` helper + tests (naming foundation; changes nothing yet).
2. Active vault id shared to the background (session storage + unlock flow).
3. Thread the active vault into `vault-io` (blob) + the per-vault sync keys + the
   start triggers; restart sync on switch.
4. Per-vault device identity + `rotateDeviceId` + `resetSyncState` scoping.
5. Join = add a vault (createRecord in join, groupKey dedup).
6. Mobile parity (`sync-manager` + per-vault secure-store aliases).
7. Firefox event-page transport.

Each step keeps existing single-vault sync working (the grandfather keys and the
primary-vault default mean an un-migrated install behaves exactly as before).

**Increment 3 landed (extension).** Steps 1-3 are done: `syncKey`/`syncKeyFor`
namespaces the five per-vault keys (`sync.group`, `sync.lastSyncedAt`,
`sync.deviceId`, `sync.deviceKeypair`, `sync.signingKey`); `sync.relay` /
`sync.iceUrl` stay device-global. The extension background resolves the active vault
(`resolveSyncVault`: the session-recorded active vault, else the primary) and threads
it through the enrollment handlers, `maybeStartSync`, the merge port, and the four
bridge functions, and reads/writes that vault's blob. The unlock paths await
`setActiveVault` **before** the crypto unwrap, so the sync that kicks off on unlock
targets the right vault (the timing gotcha). Switch = lock (stopSync) + unlock
(maybeStartSync for the new vault), so no separate restart is needed. The legacy
vault keeps flat keys, so existing single-vault pairings are byte-identical.

Mobile is still primary-only (its `sync-manager` reads flat keys). To avoid a
half-wired enrollment there, the `perVaultSync` capability is extension-only, and
`SyncConnectSection` shows the "sync applies to your primary vault, coming soon" note
for a non-primary vault where `!perVaultSync`. Mobile parity is increment 6.

Verify on the two-profile + local-relay rig: pair vault 1 across two profiles, make a
vault 2 in both, pair vault 2, edit each independently, and confirm each vault's
devices/last-synced are its own and neither pairing disturbs the other.

## Mobile autofill and biometric

**LANDED (2026-07): per-vault biometric + active-vault-aware autofill blob read.** There is no
primary vault; autofill and biometric follow the **active** (single-active) vault, resolved the same
way sync does (`activeVaultId`: the app-recorded `meta:active-vault`, else the first registered
vault). What shipped:

- **Per-vault biometric cache.** The device biometric gate held one VEK, so enabling biometric on a
  second vault silently overwrote the first's cached VEK. Now keyed by vault id end to end: the core
  `BiometricUnlock` interface takes a `vaultId` on every op; iOS stores each VEK under Keychain
  account `vek:<vaultId>` (`BiometricVault.swift`); Android under Keystore alias
  `bramble.biometric.vek:<vaultId>` + prefs `vek_ct:<vaultId>`/`vek_iv:<vaultId>`
  (`BiometricVaultPlugin.java`).
- **Migration blocker fixed (Android).** The namespacing migration (below) copies the flat
  `vault.vlt1` to `vault-<id>.vlt1` and **deletes the flat file** - but the AOSP autofill service read
  `filesDir/vault.vlt1` directly (`VaultReader.kt`), so every migrated Android install would fill
  nothing. `VaultReader` now resolves the active vault and reads `vault-<id>.vlt1`, with a flat
  pre-migration fallback (the service can fire before the app runs its one-time migration). It reads
  `meta:active-vault` / `meta:vault.registry` from the same `CapacitorStorage` prefs the webview
  writes (same UID, cross-process). Android caches a prefs file per process and only re-reads one
  another process changed when it is opened with `MODE_MULTI_PROCESS`, so `:autofill` opens
  `CapacitorStorage` and `biometric_vault` through `BrambleAutofill.appPrefs`. Before that, a
  long-lived `:autofill` kept the vault it saw first, and unlocking autofill after a vault switch
  failed with "Incorrect master password".
- **Autofill biometric read is per-vault (Android).** `BiometricUnlock.kt` (the service's read path)
  resolves the active vault and reads that vault's per-vault Keystore alias + prefs. No mirror is
  needed: the service runs in-app and can resolve the active vault. iOS *does* need a mirror - the
  extension runs out-of-process and can't resolve the active vault - so arming also writes the
  active vault's VEK to the un-suffixed `vek` account the extension reads (autofill follows the active
  vault); `deleteSecret` clears it.
- **iOS active-vault slot fix (commit 6b322b5c).** iOS autofill isn't hit by the Android blob-path
  blocker (its out-of-process extension reads the App Group *bundle* the app pushes via
  `mobileAutofill.setIndex`, not `vault.vlt1`), and the bundle entries + QuickType + biometric VEK
  already follow the active vault. The one gap: `readPasswordSlot()` (`adapters/autofill.ts`) read
  `readVaultBlob()` with no id -> defaulted to `vaults[0]`, so a multi-vault user whose active vault
  wasn't first got the active bundle paired with the *wrong* vault's slot -> master-password autofill
  unlock derived the wrong VEK (biometric still worked via the mirror). Now reads
  `getMeta(ACTIVE_VAULT_KEY)`; race-free because every unlock path awaits `shell.setActiveVault`
  before `loadEntries()`/`setIndex` (`useVault.tsx:581`). TS, so it's typechecked + built here.

Compat: existing biometric users re-enable once after this update (the old fixed-key cache is orphaned,
not migrated - re-keying a biometric-gated secret needs a live prompt). The existing stale-cache UX
handles this: biometric shows unavailable, they unlock with the master password, then re-enable.

**Device-verify still required** (Kotlin/Java/Swift are not built in CI here): per-vault
enable/unlock/disable on both platforms, autofill fill after a migration, and biometric autofill for
the active vault.

Full multi-vault autofill (search all vaults, label results by vault) is still a **Tier 2**
fast-follow - this is single-active (the service fills whichever vault the app is in), not
multi-vault-at-once. Designed for open vaults in
[Keeping several vaults open](#keeping-several-vaults-open).

**The iOS sheets name their vault, and switch it (2026-12-13).** With several vaults it wasn't clear
which one a save went to, and the sheet could only open the last vault opened in the app. (With
the `severalVaults` flag it opens several at once:
[Autofill from every open vault](#autofill-from-every-open-vault).) iOS now
has the macOS design ([macos-credential-provider.md](macos-credential-provider.md), "Several
vaults"), sharing its code (`VaultCopies.swift`):

- **One copy per vault**, `autofill/<vaultId>.json` in the App Group, written by
  `AutofillBridge.sync` whenever that vault is open in the app (`AutofillCopies.swift`). Each holds
  what the single copy held (logins, passkeys, Insert's cards and identities, the password slot, the
  seal key) and in the clear its name, colour, passkey IDs and when it was written. Each opens only
  with that vault's master password, Face ID item (`vek:<vaultId>`) or keep-unlocked session.
- **The sheet picks the vault from the request.** A suggestion's record identifier carries its vault
  (`<vaultId>:<id>`), and a passkey sign-in that names credentials goes to the vault holding one.
  Anything else starts on the vault unlocked last: the copy the app wrote last (it writes only
  while that vault is open), or the vault a sheet unlocked, filled from or saved to after it
  (`autofill.openedVault`). So the save after a sign-up goes to the vault its sheet was switched
  to, once that was unlocked. A request whose vault has no copy starts there too, rather than
  failing: a passkey made in a sheet is in no copy's list until the app takes it in.
- **A login lands only in the vault it was saved to.** A password generated while the vault was
  locked is sealed to that vault, and the record names it in the clear. A save in another vault
  sends each named vault a sealed note to drop it (`AutofillSeal.waiting`); notes name no vault.
- **The unlock sheet is the app's**: the glyph, the vault's name (a pill with a chevron when there
  are other copies, as on the app's unlock screen) and "Unlock your vault to proceed". The pill
  opens a menu of every vault with the open one ticked; choosing another starts the request again
  in it, from its session or its Face ID, but not while an unlock is running. With one vault open, the
  lists and Insert have its name at their top left, and the closed ones are rows. "New login" has the name
  with the menu. "Update password?" and "Saved" name the vault without one. A
  request that names its vault has no menu. One copy shows no name at the top left.
- **Suggestions per vault.** On iOS 17.4+ the store reads back, so a write removes that vault's
  tagged suggestions and saves the new ones; below it the store holds the last vault's, as before.
  With suggestions off in every vault, all login and code suggestions go, not only the written one's.
  A read that takes over five seconds removes nothing, unless some must go (suggestions off in every
  vault, a hidden or deleted vault): then every other vault's go too, and come back when each is next
  opened. One vault's, turned off during such a read, go the next time its copy is written.
- **A vault leaves the sheet when it leaves the picker.** Deleting one removes its copy and
  suggestions only (`AutofillBridge.clear` with its id); the handoff queues stay, since another
  vault's sheet may have records waiting there. A copy of a vault the app no longer lists (hidden
  after a combine) goes the next time a copy is written.
- **Upgrading.** Until the app writes its first copy, the extension reads the single copy from the
  old App Group keys. The first write removes those keys and replaces every suggestion, since the
  old ones were untagged.

`providerVault` (vault-registry.ts) gives the name, colour and listed vaults to both desktop and
iOS, and `useShowVaultInProvider` sends a rename or recolour at once (`setVaultIdentity`), which
rewrites that vault's copy if there is one.

**Android** keeps no copies: its service reads each vault's file (`VaultReader.kt`).
- **It starts on the vault unlocked last** (`VaultReader.autofillVaultId`, `AutofillVault.choose`):
  in the app (`AutofillBridge.opened`, which `setIndex` sends, into `autofill_app_vault`) or on an
  autofill screen (`autofill_screen_vault`), else the app's active vault. Each process writes its
  own prefs file, so neither overwrites the other's. A vault the picker doesn't list, or with no
  file, doesn't count.
- **The screens are the iOS sheets'**: the unlock screen has Cancel, the vault's name (a pill with a
  menu when there are others) and "Unlock your vault to proceed"; the login list puts the name at
  its top left while one vault is open, and "New login" has it with a menu. The menu lists the
  vaults the picker lists that have a file, the one in hand checked.
- **Several can be open**, each with its own keep-unlocked session and biometric secret
  ([Autofill from every open vault](#autofill-from-every-open-vault)).
- **Handoffs follow the key.** New logins, passkeys and "Fill and save" are encrypted with the key
  of the vault they are for, so the app takes each into that vault (it keeps back what it can't
  decrypt). A passkey's sign hop keeps to the passkey's own vault (`EXTRA_VAULT_ID`), as does a 2FA
  copy to its suggestion's.

Single-active is a *product* limit, not a shared cache. Every native cache the iOS extension
keeps is keyed by the vault whose copy the sheet has open: the
biometric VEK item `vek:<vaultId>`, the keep-unlocked session, and
`autofill.biometricPasscodeFallback:<vaultId>`. These were one shared un-suffixed item each,
which meant arming a second vault overwrote the first's cached VEK, disabling either deleted
both, and a keep-unlocked window opened for one vault carried into the next. Per CONTEXT.md,
a native cache that gates a vault is a setting and obeys the same scoping rule.

**Upgrading.** The scoped keys are absent on an existing install, so both biometric prefs
would silently reset. `readVaultPref` adopts the old flat value **only when the install has
exactly one vault**, where it can only have meant that vault, and retires the flat key so a
later second vault starts from the default instead of inheriting. Multi-vault installs do not
adopt: we cannot know which vault set it, and guessing hands a setting to vaults that never
had it. Those users re-enable per vault, once.

Declining to adopt is not the same as being rid of it, which a security review of the change
caught. A flat value left in place is adopted by whichever vault the install is eventually
reduced to - delete the others, or delete every vault and create a new one, and that vault
silently inherits a gate setting nobody gave it, including a vault created after the upgrade.
Since with several vaults the value can never become attributable, it is deleted at that point
instead (`retireLegacyFlatPrefs`), which is what makes non-adoption permanent rather than
deferred. `deleteVault` clears a vault's scoped pref keys alongside its sync keys for the same
reason.

The native side needs a real migration rather than a default, because nothing would ever read
the old items again and Keychain items outlive the app that wrote them - an uninstall does not
clear them. `BiometricVaultPlugin.purgeLegacySharedItems()` runs at `capacitorDidLoad` and
deletes the shared cached VEK, the shared keep-unlocked session (both hold real key material)
and the two App Group values that described them. `enable`/`purge` drop them too, but only
for someone who arms or disarms a gate again.

---

The original v1 plan is kept below for context (superseded: active-vault, not primary-vault). Autofill
reads out of process from a fixed location (iOS App Group keys `autofill.bundle` / `autofill.slot` in
`BrambleConstants.swift`; Android `filesDir/vault.vlt1` via `VaultReader.kt`), and biometric cached
exactly one VEK globally. Nothing in the fill request carries a vault id, so a provider cannot know
which of several vaults to search.

v1 was originally scoped to keep this single-source shape by serving the **primary vault** only:

- Mobile autofill serves the primary vault. The app pushes the primary vault's
  bundle to the App Group (iOS) / keeps it at `vault.vlt1` (Android), as it does
  today for the sole vault. Biometric unlock is armed for the primary vault (the one
  global cached VEK belongs to it).
- The primary vault is chosen in mobile **Settings -> Autofill -> "Autofill vault"**
  (a single-select, shown only with 2+ vaults, defaulting to the sole / first
  vault), with a small "Primary" badge on that vault in the vault-management list so
  it is discoverable where vaults are managed.
- Confirm in this phase whether the autofill bundle can be repackaged from the
  sealed blob without the VEK. If it is built from decrypted entries (likely), then
  switching the primary to a vault never opened on that device requires unlocking it
  once to arm, so prompt "unlock once to enable autofill for this vault."

Framing this as a feature, not a limitation: the primary vault gets the conveniences
(system autofill, one-tap biometric), and secondary vaults are more locked down
(password / security key / recovery only). Full multi-vault autofill (search all
vaults, label results by vault, per-vault biometric and session caches via per-vault
Keychain items / Keystore aliases) is a native fast-follow, not v1.

## Migration

**LANDED (2026-07) as a single one-pass copy migration** - the whole build namespaces every
reader, so `runMigration` copies the pre-namespacing vault's blob + `sync.*` keys to their `:<id>`
names in one shot, cuts over, and cleans up. See
[Namespacing](#namespacing-every-vault-by-id-one-time-copy-migration). The staged reasoning below is
the original plan (when the per-vault readers were expected to land phase by phase); it is kept for
the rationale on why the moves are re-pair-free.

End state: **everything in the namespaced layout** (uniform, no permanent legacy
special-case), sync identity preserved so nobody has to re-pair. The migration was
originally planned **staged across the phases**, because moving a stored key
requires its readers to already be per-vault, and those land phase by phase. Moving
the `sync.*` keys before the sync code reads the namespaced keys (Phase 2) would break
the very pairing the migration is meant to preserve. So each phase migrates only what
its own code already handles.

This staging is a development ordering, not a release requirement. Whether the phases
ship as one release (the migration runs once and does everything, because that build
contains every reader) or as several (each release migrates only what its readers
handle) is a release-cadence choice. Every stage is local and wire-invisible, so an
updated device and a not-yet-updated device keep working either way, with no forced
re-pair.

Why the eventual moves are safe (and re-pair-free): a migration only renames local
storage keys, and that is invisible to the sync wire protocol. Rooms key off the
`groupKey`, peer authentication is the device's Noise / Ed25519 identity, and the
roster is a stored value; all are preserved by moving the key, not its value. So a
migrated device and a not-yet-updated device keep syncing, cross-device update skew is
a non-issue, and no re-pair fires. The migration is idempotent (it COPIES to the namespaced key
and cuts over via the registry write before deleting the un-suffixed one, so a crash re-migrates)
and must never call `resetSyncState` (that would discard the identity being preserved). This mirrors the
gesture-safe legacy File System Access migration in [storage.md](storage.md).

The stages:

- **Phase 0 (landed): register + grandfather the blob in place.** On first access, an
  idempotent, memoised migration detects the existing single vault (`vault-blob-b64` /
  `vault.vlt1`, or a not-yet-migrated legacy FSA handle on the extension), allocates a
  UUID, and registers it as the primary with a blank label. It **moves no bytes**: the
  first vault keeps the un-suffixed blob key (tracked by `legacyBlobVaultId`), so every
  current reader is untouched; only additional vaults are namespaced by id. A fresh
  install starts with an empty registry and bootstraps its first vault at the legacy
  key on first write. Code: `packages/core/src/vault/vault-registry.ts` (pure model),
  the extension and mobile `storage` adapters.
- **Phase 2: move the `sync.*` values** into `vault:<id>:sync.*`, together with the
  sync readers going per-vault. Verify on a real synced pair before release.
- **Phase 4: move the `backup.*` values** similarly, with the backup readers.
- **Finalise: move the primary blob** into the uniform namespace and clear
  `legacyBlobVaultId`, once every reader resolves the blob through the adapter (the
  extension's one direct `VAULT_BLOB_KEY` use is a `background.ts` change watcher).

One mobile wrinkle for the finalise step: the vault **file** path moves, and the
autofill readers use a fixed path (Android reads `vault.vlt1` directly,
`VaultReader.kt`). Point them at the **primary** vault's current path, so the mobile
file move ties to the autofill work (Phase 3) rather than a hardcoded filename.

## Why not an in-blob id

Considered and rejected for v1. Putting the UUID inside the blob costs two things a
local registry id avoids entirely.

- **Compat / rollout.** The blob is exported as `.bramble` and rebuilt verbatim
  during sync enrollment, and `decodeVaultBlob` throws on any version it does not
  recognize (`vault-format.ts`), with no forward tolerance. Bumping v2 -> v3 means a
  v3 vault that syncs or restores onto a not-yet-updated device hard-fails. Because
  the extension is publicly released and iOS/Android version independently, that
  needs a staged rollout: ship a release everywhere that accepts v3 but still writes
  v2, wait for it to propagate, then ship one that writes v3. Two releases times
  three platforms with a bake period. (The one escape hatch is riding an opaque
  "meta-slot" through the existing unknown-slot round-trip, which avoids the version
  bump but burns a slot and lands the id in the unauthenticated slot area.)
- **Crypto scrutiny.** Header integrity comes from the slot verifier,
  `HMAC-SHA256(KEK, magic_version || slot_id)` (`core-rust/src/lib.rs`,
  `compute_verifier`), where `magic_version` is `MAGIC || VERSION`. So MAGIC and
  VERSION are authenticated, but `slotCount` is not, and a new plaintext header field
  would not be either, so it would be malleable at rest. Authenticating it by folding
  it into `magic_version` changes the verifier for every existing vault (they were
  computed over the old 5-byte prefix), forcing a lazy on-unlock re-write of the slot
  through the most sensitive line of crypto in the codebase. Putting it in the
  encrypted region authenticates it for free but makes it unreadable before unlock,
  which defeats using it for the pre-unlock registry and picker.

Readable-before-unlock, authenticated, and no-migration: pick two. A local registry
id sidesteps the triangle, and the `groupKey` already gives synced vaults a portable,
authenticated cross-device identity, so an in-blob id can wait until (and if) backups
need to self-identify.

## Phased plan

Each phase is independently shippable.

- **Phase 0 (complete): storage + registry (no UI).** The pure registry model
  (`vault-registry.ts`), id-aware blob I/O on `StorageAdapter` (id omitted resolves to
  the primary), the extension and mobile adapters, the register-and-grandfather
  migration, and the active-vault-id threading (`VaultRegistryProvider` +
  `useVaultRegistry`; `VaultProvider` operates on the active vault through a
  vault-scoped storage wrapper, metadata stays device-global). Tested: registry model,
  migration, cross-vault isolation, and the registry provider. Per-vault metadata
  helpers are deferred to Phases 2/4 with the sync/backup readers that consume them.
- **Phase 1 (complete): create + picker + management.** `createVault` registers a new
  vault record and writes to its own id instead of overwriting (resetting sync only for
  the first vault on a device); `createRecord` / `clearSelection` / `rename` /
  `setPrimaryVault` / `remove` on the registry, which auto-selects only when a single
  vault exists; the `/select` route + `VaultPicker` (vault rows on the passkey template
  plus "Create new vault"), fed by a registry slice in the router context with
  exact-complement guards; a "choose a different vault" link on the unlock screen; and a
  Settings > General **Vaults** section (rename, set primary, delete with a
  local-only-copy warning, create, and switch-vault, which locks and returns to the
  picker). `StorageAdapter` gained a per-vault `deleteVaultBlob` (extension + mobile).
  Tested: headless picker guards (0/1/N, no `/ <-> /select` loop), registry actions, and
  `deleteVaultBlob`. The picker renders each vault as its own card, and the setup screen is
  registry-aware: first run keeps create / open / open-file, but adding a vault (vaults
  already exist) is create-only with an optional name field and no open-existing /
  open-file paths, which also removes the restore-overwrite footgun until Phase 4's
  destination chooser. Not yet runtime-verified end to end, and switch-vault may briefly
  flash the current vault's unlock screen before the picker (guard-driven navigation).
- **Phase 2: sync per-vault.** Namespace the `sync.*` keys; re-point the single
  session at the active vault; scope `resetSyncState` / `rotateDeviceId`;
  enrollment "join = add a vault" with `groupKey` dedup; per-vault roster UI. Verify
  on a real synced pair, including the migration.
- **Phase 3: mobile autofill + biometric.** Primary-vault selector in Settings; push
  the primary vault's bundle; confirm the arming-requires-unlock question. (Fast
  follow: full multi-vault autofill with per-vault native caches.)
- **Phase 4: per-vault backups + restore choice.** DONE. The restore-destination flow
  landed earlier (existing vault -> add a new one, never overwrite). Scheduled backups
  cover **every** vault, not just the primary: `runScheduledBackups` walks all registered
  vaults (the sealed blob needs no VEK) and uploads each as its own file. Each backup file
  is one vault: a standalone VLT1 blob, or for a vault with attachments one ZIP holding
  that blob and its attachments (see cloud-storage-backups.md, "Backups with attachments").
  Either way restore opens one file -> one vault.

  Phase 4 first shipped with backup *targets* still device-global (one config backing up
  every vault), which turned out to be wrong in use: configuring Nextcloud in a personal
  vault silently configured a work vault with the same server, credentials and folder
  ([issue #49](https://github.com/bramble-sh/bramble/issues/49)). Targets are now per
  vault (`backup.targets:<id>`), as this document's key table always said. Consequences:
  - a target created in a vault writes to **exactly** the folder the user typed;
  - targets adopted from the old shared list are marked `sharedFolder` and keep the
    derived layout they already write to (default vault `<prefix>/`, every other vault the
    sibling `<prefix>-<id>/`, a sibling so keep-N retention on one can't sweep another);
  - the change-hash is per vault now, so editing one vault no longer re-snapshots them all
    (this closes the deferred redundancy noted here before);
  - a target's creds are wrapped under its own vault's vek, so a vault that is locked at
    run time is **skipped, not failed** (no `lastError`; it stays due). Migrated targets
    still decrypt under any resident vek, so existing setups keep their coverage. Removing
    the skip entirely is the deferred device-key wrap below.
  See [cloud-storage-backups.md](cloud-storage-backups.md) for the storage layout and the
  migration.

## Per-vault VEK

Added 2026-07 after a data-corruption bug. This **supersedes** two earlier decisions
on the extension: "one vault unlocked at a time" and "one primary vault." Mobile is
unchanged (still single-active). No Rust / Swift / Kotlin change.

### The corruption that forced it

Symptom: `aes decrypt: aead::Error` unlocking a freshly created vault, on **both** the
master password and the recovery code. Not sync, not p2p. Reproduced by: create a vault,
it unlocks by default, lock it, unlock fails. Other vaults kept working, and it was
intermittent (one new vault would be fine, the next corrupt).

`aead::Error` on both slots means the slots are fine but the **entries were sealed under
a different VEK than the slots wrap**: the two halves of the blob disagree. Root cause is
that the whole extension shares **one** VEK. It lives in the single offscreen WASM,
mirrored by the background's `cachedVek` and session `vault.vek`. `createVault` builds a
vault across **four** offscreen round-trips (`generate_vek`, `wrap_vek_password` for the
password slot, `wrap_vek_password` for the recovery slot, `encrypt_with_vek` for the
entries), and `sendToOffscreen` re-injects that one global VEK for the wrap/encrypt ops
(they are not on `skipKeyInjection`). If any second context (a popout window, the options
tab, a background op) swaps the global VEK between those round-trips, the slots get
wrapped under one key and the entries sealed under another. Unlock recovers the slot's
VEK and then fails to decrypt the entries. Timing-dependent, hence intermittent.

The same class is still latent in `receiveBundle` (join), restore, any entry-seal into an
empty vault, and generally any two views on different vaults fighting over the one VEK.

> The claim that "a non-empty vault self-guards because it decrypts before it re-encrypts"
> used to be wrong. `writeEntriesBlob` sealed the payload *first* and only then read the blob
> for its slot list, never decrypting what was already there. It is true now, for every
> writer: see [Mobile hardening](#mobile-hardening-issue-27).

A create-time self-verify guard (build, then confirm both slots decrypt the entries, else
rebuild) was written and then **reverted**: per-vault VEK removes the race structurally,
and the guard would only have masked bugs in the real fix.

### Decision

- **Independent per-vault unlock.** The background holds `Map<vaultId, vek>`, not one VEK.
  Vaults unlock and lock independently, so two views can hold different vaults open
  without colliding.
- **No primary vault.** Autofill and biometric follow the **active unlocked** vault, not a
  designated primary. (`primaryId` turns out to be effectively dead already, per
  [Surface area](#surface-area), so this mostly means "do not let it back into autofill.")
- **Extension-only, no native change.** The offscreen WASM and the mobile uniffi core stay
  single-VEK. Mobile stays single-active-vault. The vault id was described here as "threaded
  but ignored" on mobile; that was true of the *crypto* calls and remains so, but it is now
  load-bearing for **storage and sync routing** there — see
  [Mobile hardening](#mobile-hardening-issue-27). Ignoring it is what produced issue #27.
  The shared `CryptoAdapter` interface gains only one **optional** member
  (`withVault?(vaultId)`, extension-implemented); mobile code does not change.

### Mechanism: the VEK rides with the op

Every VEK-scoped `CRYPTO_*` message carries a **target vault id**; the background holds the
only durable key state in a `Map<vaultId, vek>`; the offscreen WASM's single VEK slot
becomes a per-op scratch register. No re-injection dance, no `offscreenHasKey`, and no
mutex, but the no-mutex claim holds only if the two rules below (single seam, synchronous
critical section) are followed exactly. An offscreen teardown/recreation no longer loses
anything (the offscreen retains nothing).

**Request envelope.** `vaultId` rides top-level next to `type`/`payload`:
`{ type, vaultId, payload }`. Only the background consumes it; the offscreen never reads it
(it receives key material instead). The six USE-VEK payload schemas
(`crypto/messages.ts`) gain an optional `vekB64` that the background injects and the
offscreen consumes. Views never send `vekB64`, and `extensionOnly` already keeps content
scripts off `CRYPTO_*` entirely (sec-audit A3), so the id adds no new attack surface; the
injected vek travels the same background-to-offscreen channel the old re-injection used.

**One seam injects and strips: `sendToOffscreen`.** This placement is load-bearing:
background modules (corner-prompt, passkey-store, autofill, backup, sync) call
`sendToOffscreen` directly and never pass through the router's `cryptoHandler`, so putting
the map logic in `cryptoHandler` would leave every background-internal op un-keyed. In
`sendToOffscreen`:

- USE-VEK op: look up the vek for `message.vaultId` and inject it as `payload.vekB64`;
  fail fast (`{ok:false, error:"vault locked"}`) with no offscreen trip when the map has
  no entry.
- SET-VEK op: forward untouched; on success cache the returned vek under
  `message.vaultId`, then rewrite the response so the vek never travels past the
  background (unwraps come back `{ok, vekB64}` and leave as the plain boolean callers
  expect).
- Map-only op: answer from the map with no offscreen trip.
- Anything else: pass through.

`cryptoHandler` (session.ts) keeps only the unlock/lock side effects (schedule auto-lock,
`maybeStartSync`, `runDueBackups`, lock-state broadcast), keyed off the already-stripped
result. Delete `offscreenHasKey`, `markOffscreenKey`, the re-injection block, and
`exportAndCacheVek` (the unwrap response now carries the vek, so the extra
`CRYPTO_EXPORT_VEK` round-trip after unlock goes away).

**The vek store.** New `background/vek-store.ts` (imports nothing from background modules,
so session.ts and offscreen-client.ts can both use it without a cycle): the in-memory map,
mirrored to `chrome.storage.session` as one key per vault, `vault.vek:<vaultId>` (per-vault
keys so a view can watch its own vault's key for lock signals), plus the MRU list
`vault.unlockedMru` and the existing `vault.activeId`. `sessionHydration` scans session
keys by prefix and rebuilds the map. **A bare legacy `vault.vek` key (left by the previous
build) is deleted, never attributed to a vault**: nothing records which vault it belonged
to, and guessing "the primary" would recreate the exact cross-key corruption this design
kills. Cost: one forced re-unlock after the update. (`chrome.storage.session` does not
survive a browser restart and all extension contexts update atomically at reload, so this
is the only state-skew case; there is no wire-version skew inside one build.)

**Op classes** (exact message types):

| Class | Messages | Background | Offscreen |
|---|---|---|---|
| USE-VEK | `CRYPTO_WRAP_PASSWORD_SLOT`, `CRYPTO_WRAP_WEBAUTHN_SLOT`, `CRYPTO_VERIFY_TWO_FACTOR_PASSWORD`, `CRYPTO_REWRAP_TWO_FACTOR_SLOTS`, `CRYPTO_ENCRYPT`, `CRYPTO_DECRYPT`, `CRYPTO_ENCRYPT_OUTER`, `CRYPTO_DECRYPT_OUTER` | inject `payload.vekB64` from the map | load the provided vek, run the op, one synchronous section |
| SET-VEK | `CRYPTO_GENERATE_VEK`, `CRYPTO_UNWRAP_PASSWORD_SLOT`, `CRYPTO_UNWRAP_WEBAUTHN_SLOT`, `CRYPTO_UNWRAP_TWO_FACTOR_SLOT`, `CRYPTO_ROTATE_VEK` | cache the returned vek under the id; strip it from the reply | run the op and return the vek (unwraps reply `{ok, vekB64}`) |
| Map-only | `CRYPTO_UNLOCK_WITH_VEK`, `CRYPTO_IS_LOCKED` | answer from the map, no offscreen trip | n/a |
| Lock | `CRYPTO_LOCK` | clear the whole map | still forwarded once, to zeroize the scratch slot (it may hold the last-loaded vek) |
| Close | `CRYPTO_CLOSE_VAULT` | remove that vault's entry; the last one open is a lock | as for a lock, sent as `CRYPTO_LOCK` |
| VEK-independent | `CRYPTO_GENERATE_SALT`, `CRYPTO_GENERATE_SLOT_ID`, `CRYPTO_VERIFY_PASSWORD_SLOT`, `CRYPTO_VERIFY_WEBAUTHN_SLOT`, `CRYPTO_READ_KEY_FILE`, `CRYPTO_PASSKEY_MAKE`, `CRYPTO_PASSKEY_GET` | pass through, no id required | unchanged |

Notes. `CRYPTO_UNLOCK_WITH_VEK` is map-only because the vek is already in the request (its
only live caller is core `biometric-unlock.ts`, mobile-only). `CRYPTO_ROTATE_VEK` has **no
live caller** (grep to confirm before trusting this); keep it wired as inject-old +
cache-new. No reply to a view carries a vek: since 2026-12-10 `CRYPTO_GENERATE_VEK` and
`CRYPTO_ROTATE_VEK` answer null and `CRYPTO_EXPORT_VEK` is gone. A view can still reach one
([vek-residency-hardening.md](vek-residency-hardening.md)).

**The atomicity rule: the whole fix lives here.** In the offscreen, "load the vek, run the
op" must be **consecutive synchronous statements against the resolved wasm module**:

```ts
// offscreen-core dispatchCrypto, USE-VEK ops
const w = await getWasm();               // await BEFORE the critical section
w.unlock_with_vek(p.vekB64);             // sync
return w.encrypt_with_vek(p.plaintext);  // sync, same tick: nothing can interleave
```

Two shapes that look equivalent and are NOT:

- `await adapter.unlockWithVek(vek); return adapter.encryptWithVek(...)`: every
  `buildCryptoAdapter` method awaits `getWasm()` internally, so another message's load can
  run between the two calls. This is the original race reborn inside the fix.
- `await w.unlock_with_vek(vek); return w.encrypt_with_vek(...)`: `await` on a synchronous
  value still yields a microtask, and another handler's load+op pair can run inside that
  yield. On the extension the wasm calls are synchronous (`Awaitable<T>` resolves
  in-process). Do not await between load and op.

The same pairing applies to the unwraps: `unwrap_vek_password` returns only a boolean and
leaves the recovered vek in the slot, so **unwrap + `export_vek` must be one synchronous
section** or the exported vek can be another op's. Concretely: `dispatchCrypto` calls the
wasm module directly for USE-VEK and SET-VEK ops (it already sits next to `getWasm`); the
shared `buildCryptoAdapter` stays untouched for mobile and may remain behind the
VEK-independent ops. Firefox runs the identical code in-process (`deliver` calls
`handleHostMessage` directly), same single-threaded guarantee; the event page's
suspend/resume is covered by session rehydration instead of the old `markOffscreenKey`
dance.

### Active vault, MRU, and the lock taxonomy

With independent unlocks, several vaults can be open at once, but the singleton services
(the sync session, the autofill index, corner-prompt commits, the content-facing passkey
provider, backup runs, restore-on-reopen) still need one arbiter. That stays
`vault.activeId`: **the most recently unlocked or explicitly selected vault**. The
background keeps an MRU list of unlocked vault ids (`vault.unlockedMru`) next to it:
a successful unlock or an explicit `setActiveVault` moves that id to the front; a
per-vault lock removes its entry.

- **Lock** (the Lock action in a view; `CRYPTO_LOCK`, whichever vault it names) is a **clean slate** =
  the full `clearSession` teardown: clear EVERY cached vek, the index, sync, handoffs, and the active
  id, back to the picker, so "lock" never leaves a vault openable without re-auth. (Two earlier drafts -
  promote the MRU head, then clear-active-but-keep-others-cached - were dropped: the first hijacked the
  locked view into another vault; the second left a "locked" vault openable, contradicting "locking
  locks everything".)
- **Walk-away locks are global too**: the `lock-vault` command, OS screen-lock, and view-lock's
  last-view-close (Immediate mode) clear the entire map, every `vault.vek:*` key, the MRU, and the
  active id.
- **A vault's own timer closes that vault alone** (`closeVault` in `background/session.ts`), as does
  deleting it. See [Keeping several vaults open](#keeping-several-vaults-open).
- **`vaultLocked()` is redefined as "the active vault has no cached vek."** Every current
  caller (autofill query, corner-prompt, webauthn-provider, backup, the background
  storage-change listeners) means exactly that.
- **Lock signals to views become per-vault**: the scoped view adapter's `onExternalLock`
  watches removal of its own `vault.vek:<id>` session key, so locking vault A no longer
  locks vault B's view. `CRYPTO_IS_LOCKED` answers from the map for the id it is asked
  about. `broadcastLockState` to content scripts fires whenever the active vault's
  effective state changes, including on a promote/switch.
- Accepted transient wrinkle: during `createVault` the session active id lags until the
  post-unlock effect writes it (`useVault.tsx`, the `setActiveVault` effect), so a sync
  tick in that window still targets the previous vault. Harmless because every crypto op
  is explicitly bound (next section); the new vault's first sync starts when the effect
  lands.

### The scoped view adapter, and the create/join binding trap

`CryptoAdapter` gains one **optional** member, `withVault?(vaultId: string): CryptoAdapter`,
so the shared interface stays mobile-compatible (mobile simply doesn't implement it; a
required vault id would force a uniffi surface change). The extension implements it as a
thin copy of `extensionCrypto` whose `send` stamps the top-level `vaultId`. `useVault`
mirrors the existing storage pattern:

```ts
const vcrypto = useMemo(() => crypto.withVault?.(activeId) ?? crypto, [crypto, activeId]);
```

and uses `vcrypto` everywhere it uses `crypto` today (unlock, loadEntries, entry
mutations, slot ops, verify, biometric).

`AutofillAdapter` has the same optional `withVault`, for the copy a native credential provider keeps
(macOS and iOS AutoFill). `useVault` scopes it the same way, and `loadEntries` binds the index to its
target vault explicitly, for the same reason `createVault` binds crypto.

**The trap the implementer must not fall into:** `createVault` calls `createRecord(label)`,
which selects the new id via React state, but the closure it runs in still holds the
wrapper memoized for the **previous** `activeId` (and the memoized
`wrapPasswordSlot`/`wrapRecoverySlot` helpers likewise). Using the ambient `vcrypto` for
the build would cache the new vault's VEK under the old vault's id: the original
corruption with new plumbing. The build path must bind explicitly:

```ts
const newId = await createRecord(label);
const bound = crypto.withVault?.(newId) ?? crypto;   // NOT the ambient vcrypto
await bound.generateVek();
const passwordSlot = await buildPasswordSlot(bound, password);
const recoverySlot = await buildRecoverySlot(bound, code);
const bytes = await buildVaultBytes(bound, [passwordSlot, recoverySlot], emptyEntriesPayload());
```

The same rule applies to every flow that creates a vault record and then runs crypto
against it before the React context catches up: the Phase 2 "join adds a vault" flow and
the restore-as-new-vault flow. Flows that operate on the already-active vault (unlock,
entry CRUD, register/revoke key, password changes, recovery-code reset) correctly use the
ambient `vcrypto`, because unlock screens only render for the selected vault.

### Mobile hardening (issue #27)

Since 2026-12-27 the Rust core holds a key per vault too
([Switching on desktop and mobile](#switching-on-desktop-and-mobile)). This is how it was before.

Per-vault VEK shipped on the extension only; mobile's Rust core stayed a process-global
singleton, so `withVault` is undefined there and the binding at `useVault.createVault` is a
silent no-op. That left mobile with the original hazard, and it reached a user:
[#27](https://github.com/bramble-sh/bramble/issues/27) — a synced vault that no longer
opens under **either** the master password or the recovery code, failing with
`aes decrypt: aead::Error`.

The failure is not a wrong password. The Rust unlock checks an HMAC verifier before any
AES, so an AEAD error means the password was right and the vault's *slots and entries are
sealed under different keys*. Both slots wrap the same VEK, which is why the recovery code
is no help either.

Mobile could reach that state because **storage was vault-scoped while crypto was not**:

- The sync merge store was a module singleton that re-resolved `activeVaultId()` separately
  for its read and its write, so a vault switch mid-merge moved the target.
- `createVault` swapped the global VEK *before* recording the new active vault, so the
  session that `onUnlocked` started targeted the previous vault while the loaded key was the
  new one.
- `deleteVault` never cleared the recorded active vault, so it named a deleted vault.
- An id-less `writeVaultBlob` fell back to `reg.vaults[0]`, a guess that could drop one
  vault's bytes onto another's file.
- `sendBundle` fell back to `export_vek()` at send time, so an invite outliving a vault
  switch shipped the wrong vault's key.

Rename and lock are red herrings in the repro: renaming writes only the registry label and
locking only clears state. They discard the good in-memory plaintext and force a fresh disk
decrypt, which is what *exposes* damage planted earlier.

**Invariant now enforced: a seal may only land in a file whose slots wrap the sealing key.**

- A roster session is bound to one vault id for its lifetime; its blob store's read, slot
  list and write all name that vault. Merges serialize, and each captures a session
  generation so one queued across a teardown is dropped rather than written to a vault we
  have left. `retargetActiveVault` (stop, bump, drain) runs *before* the new active id is
  persisted.
- `activeVaultId()` no longer guesses `vaults[0]` when several vaults exist and none is
  recorded active; the single-vault fallback stays for pre-`setActiveVault` installs.
- `writeEntriesBlob` reads, seals, verifies, writes, in that order: the key it verifies is then the
  one that sealed, even when a key change landed in the middle. It refuses to overwrite a
  non-empty blob the loaded key cannot open, whoever is writing: a save, a merge, the sync host.
  Refusing costs one dropped write; writing costs the vault.
- Inviting requires an explicitly captured VEK. There is no ambient fallback on either
  platform.
- `decryptEntriesOrRecover` un-bricks an already-damaged vault from the pre-write snapshot,
  but only after that snapshot proves it opens under the key in hand — restoring is
  destructive, and the live file is the user's only other copy.

Still a follow-up: porting the per-vault VEK map to mobile, which would remove this class
structurally rather than fencing it.

The extension had the same shape in `background/sync.ts`, and it was not milder: a field
report (Chromium 1.30.1) had 499 entries from one vault merged into another, after the
offscreen host kept serving the old vault's group while every callback followed the active
vault. Its sync session is now pinned to the vault id it started for. Every callback carries
that id; a session for a vault that is no longer active reads an empty payload and an empty
device list, writes nothing, and is stopped by `retargetSync` (a roster-only stop that leaves a
pairing in progress alone). Merges for one vault run one at a time. See
`docs/sync-vault-pinning-and-quarantine.md`.

Entries a vault can't decrypt no longer stop it opening. At load they move, still sealed, to
that vault's quarantine store (a file beside the vault on desktop and mobile, a
`vault-quarantine:<id>` key on the extension), are never synced or shown, and are kept until
the vault is deleted. The vault's outer layer has already opened under the same key by then,
so a fresh probe entry decides between stray entries and a device that can't decrypt at all;
in the second case nothing is touched. Readable entries are decoded before anything is
written, so a failed open leaves the vault as it was.

### Ghost records: registered but never written

A registry record whose blob was never written is a dead end for the user: the picker
offers it, selecting it renders the first-run welcome screen (`hasVault` is
false), and there's no route to Settings from there, so it can't be deleted. `createVault`
is no escape either - it mints a *new* record rather than filling the selected empty one.
Three ways one got created, all now closed:

- **Join re-entry.** `startJoin` registers a record, then defers the handshake to an effect
  via `pendingJoin` + `joinResolverRef`. A second call overwrote both, so the failure
  cleanup could only ever fire for the newest attempt and the first record was stranded
  forever. The dedup at the top of `startJoin` cannot catch this: it matches a *persisted*
  `sync.group`, which an in-flight join hasn't written yet. Fixed with an in-flight promise
  ref, assigned before the first await, that a re-entrant call rides instead.
- **Blind blob writes minting records.** Mobile's `writeVaultBlob` fell back to
  `reg.vaults[0]?.id`, and with an empty registry minted a record *before* writing the file.
  Anything failing in between left exactly this shape. It now throws: a blind write with an
  empty registry means the caller lost its vault id.

  Restore was the one caller that legitimately wanted that mint, and closing the hole broke it
  (github issue #41: `writeVaultBlob: no vault id, and no vault registered`, on a device whose
  only vault had been backed up and deleted). `RestoreShell`'s no-vault branch now mints the
  record itself and names the id in the write, matching `createVault`. Restoring *onto* an
  existing vault was unaffected, since that branch already called `createRecord`, which is why
  both e2e tests kept passing: each created a vault first, so neither entered the broken branch.

  It needed a second half. `unlock()` records the active vault before the unwrap, and it read
  `activeId`, which `createRecord` had only just set through React state, so the `unlock` in the
  caller's hand still closed over `undefined` and recorded **null**. Untagged crypto ops resolve
  their vault from exactly that key, so the unwrapped VEK was cached under no vault and the very
  next decrypt answered "vault locked". `unlock(password, vaultId?)` takes the id explicitly for
  the same reason `createVault` binds crypto with `withVault(newId)`: a just-minted vault is
  never the one React state names yet.
- **Merges landing in the wrong vault.** The mobile sync manager built its entries blob
  store with the raw adapter, so `writeEntriesBlob` (which passes no id) resolved to
  `reg.vaults[0]` while the store's own `readDecodedBlob` used the *active* vault. With more
  than one vault, every remote merge read the active vault and wrote the result into the
  first one. The store's storage is now scoped per call, matching the read.

Belt and braces: startup reaps records with no blob, no recovery snapshot and no
`sync.group`, so an existing ghost clears itself instead of needing a reinstall. Startup
only, since a vault mid-creation is briefly in exactly that state. `getMeta`/`setMeta` gate
on that pass too, so the UI can't read a pre-reap registry, and on mobile a record written
during it can't be clobbered by the fresh-install `writeRegistry(EMPTY_REGISTRY)`.

The first two apply to **both** storage adapters (the extension's `writeVaultBlob` had the
same mint, byte for byte); the third was mobile-only, since the extension threads
`ctx.vaultId` explicitly through its own merge port in `background/sync.ts`. Two
extension-only wrinkles in the reaper: a file-backed (FSA) vault's record legitimately has
no blob until the first unlock materialises it, so the reap is skipped entirely while a
legacy handle exists; and the handle is only consulted once something would actually be
dropped, to keep the common startup off IndexedDB.

### Enrollment: hand the VEK to the transfer explicitly

Previously called a deferred pre-existing risk. **The scratch-slot model breaks enrollment
outright**, so it moves into scope:

- **Inviter** (`sync/transport/enroll-host.ts`, `sendBundle`): today it builds the bundle
  with `vek: await opts.wasm.export_vek()`, which under scratch semantics exports whatever
  the last op happened to load: nothing, or the **wrong vault's** vek, which would ship
  vault B's key with vault A's entries to the joiner (a cross-vault key disclosure AND a
  corrupt joined vault). Fix: `EnrollOptions` gains `vekB64?: string`; `sendBundle` uses
  `opts.vekB64 ?? await opts.wasm.export_vek()` (the fallback keeps mobile's singleton
  core working untouched). The extension injects it in the background's
  `SYNC_ENROLL_INVITE` handler (`withDeviceKey` in `background/sync.ts`, the same place
  `devicePrivB64` is injected) from the vek store for the resolved `ctx.vaultId`, and
  fails the invite with "unlock this vault first" when absent. `EnrollInviteMsgSchema`
  (extension `sync/messages.ts`) gains `vekB64`.
- **Joiner** (`receiveBundle`): it adopts `bundle.vek` into the slot and then runs the
  `wasmSlotCrypto` wraps and `buildVaultBytes` across many awaits; any concurrent op's
  load lands between them and the rebuilt vault's slots and entries disagree. Fix:
  `wasmSlotCrypto(wasm, vekB64)` loads the vek immediately before **each** wrap/encrypt,
  with no await between load and op on the synchronous (extension) path:

```ts
function loadThen<T>(wasm: CryptoWasm, vekB64: string, op: () => Awaitable<T>): Promise<T> {
  const r = wasm.unlock_with_vek(vekB64);          // sync on the extension, a promise on mobile
  return r instanceof Promise ? r.then(op) : Promise.resolve(op());
}
```

  `receiveBundle` passes `bundle.vek`; the existing standalone adoption line can stay
  (harmless on both platforms). The joiner needs no background plumbing: its vek arrives
  in the bundle, and after the blob is written the normal `unlock()` path unwraps from the
  new slots and caches under the joining vault's id.

### Surface area

From a full recon pass, verified against the code. The crux: the blob-read layer already
threads a `vaultId`, but the **decrypt** uses whatever key is loaded, so reading vault B's
bytes while vault A's key is live silently fails or corrupts. The mechanism, adapter, and
enrollment work is specified above; this is the inventory of everything else that touches
the single-VEK assumption.

- **Deleted single-VEK state** (`background/session.ts`): `cachedVek`,
  `VEK_KEY = "vault.vek"`, `getVek`, `persistVek`, `exportAndCacheVek`.
  (`background/offscreen-client.ts`): `offscreenHasKey`, `markOffscreenKey`, the
  re-injection block, and the `skipKeyInjection` list (injection is now per-op by type).
  `vaultLocked`, `sessionHydration`, `clearSession`, and `cryptoHandler` survive, re-shaped
  as described in [Mechanism](#mechanism-the-vek-rides-with-the-op).
- **Latent cross-vault callers, fixed in this pass** (they call `readAndDecodeVault()`
  **and `writeVault()`** with no id, resolving to the primary blob, while their crypto ops
  will use the active vault's key): `background/corner-prompt.ts` and
  `background/passkey-store.ts`. On this branch today, a corner-prompt save or a passkey
  registration while active != primary seals an entry under the active key and **writes it
  into the primary vault's blob**: silent corruption of a vault that isn't even open. (Since
  2026-12-27 both take the vault the card picked: [Corner prompts](#corner-prompts).) Both
  must resolve `getActiveVaultId()` once per operation and pass it to the blob I/O and (as
  the message `vaultId`) to every crypto op they send. Passkey autofill, like login
  autofill, is a content-script caller that only has an origin, so serving the active
  vault is the correct resolution for it.
- **Autofill** (`background/autofill-index.ts`): a single un-tagged `Map` served to
  content scripts that only carry a hostname; it serves the **active** vault.
  `hydrateAutofillIndexFromDisk` reads the primary blob but decrypts with the active key
  today: pass the active id to `readAndDecodeVault` and tag its `CRYPTO_DECRYPT_OUTER` /
  `CRYPTO_DECRYPT` ops. `clearIndex()` on every active-vault change (lock of the active
  vault, or a promote/switch); the next query rebuilds lazily from the new active vault.
- **Sync** (`background/sync.ts` + `background/vault-io.ts`): `makeVaultSyncPort(ctx)`
  already threads a `SyncVaultCtx` (the reference pattern); its `CRYPTO_DECRYPT_OUTER` /
  `CRYPTO_ENCRYPT_OUTER` (in `readLocalState` / `writeMerged`) and vault-io's
  `reencryptOuterWithEntryChange` gain the ctx's `vaultId`. `resolveSyncVault()` already
  picks active-then-primary.
- **Backup cred decrypt** (`background/backup.ts`): uploads copy the sealed blob (no vek
  needed), but `openCreds` unwraps the backup **target credentials**, which are
  VEK-wrapped. Targets are per-vault now, so the decrypt is tagged with the **target's own
  vault** first, then retried under each other unlocked vault (bounded) — the retry is what
  keeps targets migrated off the old device-global list working, since those were wrapped
  under whichever vault happened to be active back then. While the target's own vault is locked
  it is **skipped, not failed** (no `lastError`, still due). With that vault open and no resident
  vek opening them it fails with `FOREIGN_CREDS_ERROR`, and the card asks for them again, except a
  target migrated off the old list while another vault is locked that could be open beside it
  (`severalVaults`): that one may open it later. Phones and the desktop only ever ask the target's
  own vault.
  The durable fix (wrap target creds under a device key, not a vault vek) stays deferred and
  would remove the skip. `backup-connect.ts` `wrapSecret` tags the active vault when creating
  a target, and writes it to that vault's list.
- **`primaryId` is effectively dead.** Its doc-comments claim it is the autofill/biometric
  target, but the only live consumers are storage/sync **fallback defaults**
  (`vaultId ?? primaryId` in `storage.ts`, `sync-config.ts`, `useVaultRegistry.syncKey`)
  plus a UI warning banner. No autofill or biometric code reads it. It can be removed as a
  follow-up once those fallbacks resolve the active vault instead.
- **Mobile** (`clients/mobile/src/native-crypto.ts`): the native uniffi plugin holds one
  VEK and every method is a parameterless singleton. The vek never crosses the shared
  interface (the extension injects and strips inside its background), and `withVault` is
  optional, so the native adapter is untouched. (A required vault id would force a
  Rust/uniffi surface change; an optional member is simply absent there.)

### Increments

Each lands green on its own. Increment 2 is the seam flip and ships background + offscreen
**together**: they are one protocol, updated atomically at extension reload, so no
cross-version tolerance is needed inside it. Note that 2 alone does not yet fix the
corruption (un-tagged view ops fall back to the session active id, which preserves today's
behavior, clobbers included); the fix is real once 3 lands.

1. **Inert threading.** Top-level optional `vaultId` on the `CRYPTO_*` envelope; optional
   `vekB64` on the six USE-VEK payload schemas (`crypto/messages.ts`);
   `background/vek-store.ts` (map, session mirror, MRU, active-id helpers), not yet
   consumed. No behavior change.
2. **The seam flip (offscreen + background, one commit).** Offscreen `dispatchCrypto`:
   USE-VEK ops load-then-run synchronously off `payload.vekB64` (falling back to the loaded
   slot when absent, so un-tagged callers keep working until 4); unwraps do the atomic
   unwrap + `export_vek` pairing and reply `{ok, vekB64}`; `CRYPTO_LOCK` zeroizes the
   scratch slot. Background: map + inject/strip in `sendToOffscreen` (an absent `vaultId`
   resolves to the session active id); per-vault session keys + hydration with the
   drop-the-bare-key rule; map ops; MRU + promote; the lock taxonomy; delete
   `offscreenHasKey` / re-injection / `exportAndCacheVek`. Update the test harness's
   `defaultOffscreen` response shapes and session.test.ts expectations in the same commit.
3. **Views.** `withVault` on the extension adapter; `useVault` binds the ambient `vcrypto`;
   the **explicit `bound = crypto.withVault?.(newId)` binding in `createVault`** (and the
   restore-as-new-vault flow); per-vault `onExternalLock` watching `vault.vek:<id>`.
4. **Background consumers.** corner-prompt, passkey-store, autofill hydrate +
   clear-on-switch, the sync port + vault-io, backup cred decrypt fallback: every op
   tagged, every blob read/write id-explicit.
5. **Enrollment.** `vekB64` through `EnrollInviteMsgSchema` + `withDeviceKey` injection;
   `wasmSlotCrypto(wasm, vekB64)` per-op loads; joiner passes `bundle.vek`. (Phase 2's
   "join adds a vault" then binds its ops to the new record's id per the binding trap.)
6. **Cleanup + atomicity guard.** The plan was to remove the absent-id fallback and make an
   un-tagged VEK-scoped op an error, but that was **reconsidered and deferred**: an audit found
   un-tagged-but-correct callers that mean the active vault (`webauthn-proxy`'s `isLocked`, and
   any future one), and the fallback (resolve the active vault) is a *correct* default now that
   every specific-vault caller tags explicitly. The corruption is already fixed structurally by
   inc 3's binding, so the fallback stays as a sensible default rather than a footgun. What
   landed instead: the offscreen atomicity regression test (two differently-keyed dispatches
   raced through `handleHostMessage`, asserting every op sits immediately after its own load, so
   a future stray `await` in the critical section fails loudly). Mobile stays untouched (no
   `withVault`, ids ignored); `primaryId` removal remains a later follow-up.

### Testing

- **Unit, background (session.test.ts on the existing test-harness):** an unwrap caches
  the returned vek under the request's vault id and strips it (the view sees a plain
  boolean); USE-VEK ops carry the right vault's vek (unlock two vaults, send ops tagged A
  and B, assert the injected payloads); an op against a locked vault id fails without an
  offscreen call; hydration rebuilds the map from `vault.vek:*` keys and deletes a bare
  `vault.vek`; a per-vault lock removes one entry and promotes the MRU head (sync
  restarted, index cleared, broadcast fired) while the other vault's key survives; the
  idle alarm / `lock-vault` command / screen-lock / last-view-close each clear everything;
  `vaultLocked()` tracks the active vault only.
- **Unit, offscreen atomicity:** stub the wasm with call-order recording; fire two
  dispatches with different veks through `handleHostMessage` concurrently (`Promise.all`,
  repeated) and assert every op ran immediately after its own load with nothing
  interleaved. This is the regression guard for the no-await rule; if it ever fails, an
  await crept into the critical section.
- **Unit, enrollment:** `sendBundle` prefers `opts.vekB64` over `export_vek`;
  `wasmSlotCrypto` loads before each wrap/encrypt (call-order assertion).
- **Runtime (the two-view rig; cannot be reproduced headless):** create vault 2 in the
  options page while vault 1 is unlocked in the popup; create / lock / unlock repeatedly;
  two views editing different vaults at once; autofill immediately after switching vaults;
  a corner-prompt save while active != primary; an invite from a non-primary active vault;
  a scheduled backup whose target was created under the other vault. After each scenario:
  lock and re-unlock every vault by password AND by recovery code (the original symptom's
  probe), and run a sync pass on the paired two-profile rig.

## Decisions (settled)

- **Identity:** local UUID + optional local label; no vault-format change.
- **Migration:** migrate everything to the namespaced layout, sync identity
  preserved, no re-pair (see [Migration](#migration)).
- **Concurrency:** ~~one vault unlocked at a time~~ **superseded (2026-07): independent
  per-vault unlock on the extension via a VEK map; mobile stays single-active. See
  [Per-vault VEK](#per-vault-vek).**
- **Labels:** optional; duplicates allowed; blank displays as "Vault N" (a stored number);
  shown in the pre-unlock picker.
- **Sync:** active-vault-only in v1.
- **Primary vault:** ~~unified. One pointer drives mobile autofill, biometric unlock,
  and the picker's default selection. Secondary vaults are password / security-key /
  recovery only.~~ **superseded (2026-07): no primary vault; autofill and biometric
  follow the active unlocked vault. See [Per-vault VEK](#per-vault-vek).**
- **Backups:** per-vault, in v1 (Phase 4).

## Still open

**Device-verification status (2026-07-18).** Most of the mobile work was verified on Android (Pixel,
debug build) this session; the remaining gap is mostly iOS + a few new mobile affordances. **Verified
on Android:** the native Kotlin/Java compiles (per-vault biometric + active-vault autofill); the
namespacing migration on real pre-migration data (flat `vault.vlt1` -> `vault-<id>.vlt1`, flat
deleted, master-password unlock opens the migrated vault, all entries intact); the active-vault
pointer; and sync (edit propagation, user-confirmed "works as expected", incl. a non-first vault).
**Still to verify:**
- **iOS** - the whole mobile suite (migration, unlock, per-vault biometric, autofill fill); only Android was on hand.
- **Per-vault biometric** - enable on two vaults, confirm no VEK overwrite (code deployed, not yet exercised).
- **Mobile-as-inviter** - newly exposed once the stale "primary vault" sync-panel gate was removed; invite from mobile -> another device joins + syncs.
- **Two-vault switching** on mobile (lock -> picker -> unlock the other).
- **QR-code scan** in the mobile Join flow (restored this session).
- **Android back gesture** (github #15) + the setup-shell back button.
- **Extension** - the namespacing migration on a real pre-migration profile.
- **Firefox-inviter roster fix** - invite from Firefox, join from a Chromium target.

**Remaining build work (all non-blocking):** backup target-cred device-key wrap (below; a mitigation
ships), the unlocked "switch vault" button (mobile nicety), per-vault device identity (mobile
hardening), and full multi-vault autofill Tier 2 (search all vaults; post-v1). Details below.

- ~~**Per-vault VEK (extension).**~~ **LANDED 2026-07** (all 6 increments + the clean-slate
  lock fix; see [Per-vault VEK](#per-vault-vek)). Fixed the create-time `aead::Error`
  corruption. Runtime-verified by the user across multiple vaults in multiple targets
  (Vivaldi + Firefox), each syncing on its own connection; build/lock/unlock and
  sync-isolation e2e are green.
- ~~**Setup shell UX** (create / restore / join tabs).~~ **LANDED 2026-07.** One tabbed flow for
  first-run + add-a-vault; dropped the dead "Open existing vault" master-password tab; "Restore
  from backup" is an inline tab (embedded `RestoreShell`, not a page swap); Auth hides "Create new
  vault" when `vaults > 1`. See [Setup shell](#setup-shell-one-tabbed-flow-create--restore--join).
- ~~**Join = add a vault** (sync increment 5).~~ **LANDED via the setup shell (2026-07, commit
  8b3e4030): a "Join a device" tab (shown in every circumstance since commit 5b9c0b1c - `canJoin =
  true`; originally gated to `perVaultSync`) collects a
  pairing code + master password and calls `useVault.startJoin`, which refuses a code for a
  `groupKey` a vault here holds (the desktop link opens that vault instead), else
  `createRecord` + `setActiveVault` + runs `joinGroup` in the new vault's context via a deferred
  effect (the join is active-vault-scoped and the captured `joinGroup` holds the old id - the
  binding trap), landing you inside the joined vault unlocked. The Settings "Join with a pairing
  code" entry (which id-less-wrote / overwrote the ACTIVE vault) was REMOVED (commit 454a2d99);
  the not-in-a-group panel keeps invite + points to "Add a vault -> Join a device". The raw
  `joinGroup` action stays for the "join into the active vault" primitive but has no UI entry.**
- **Backup target-cred device-key wrap.** Backup target credentials are VEK-wrapped under the
  vault that owns the target (and, for targets migrated off the old device-global list,
  whichever vault created them). A locked vault's scheduled backup is therefore skipped until
  it is next unlocked. The durable fix wraps target creds under a device key rather than any
  vault VEK, which would also let backups run while everything is locked — separate work, and
  a deliberate security trade-off (cloud credentials would no longer be master-password
  protected at rest), so it wants its own change and its own release note.
- ~~**`primaryId` removal.**~~ **DONE (2026-07, commit `94802182`).** The user-reassignable
  primary pointer is gone from the registry (Zod strips a stored one); the storage/sync fallbacks
  resolve the first/only vault instead. Mobile's out-of-process autofill still serves that fallback
  vault until Tier 1 adds a designated-autofill-vault.
- ~~**Uniform namespacing (retire `legacyBlobVaultId`).**~~ **DONE (2026-07).** Every vault is
  addressed by id on both platforms; the pre-namespacing vault is brought in by a crash-safe,
  value-preserving one-time **copy** migration (no re-pair). See
  [Namespacing](#namespacing-every-vault-by-id-one-time-copy-migration). **Needs device-verify** on
  a real pre-migration profile (open + sync intact) before shipping - see the checklist handed off
  with the change.
- **Mobile multi-vault, Tier 1 (single-active, switchable) - core LANDED 2026-07, needs
  device-verify.** Mobile always stored multiple vaults (namespaced blobs); the runtime is now
  active-vault-aware:
  (a) ~~active-vault pointer~~ **DONE** - `mobileShell.setActiveVault`/`getActiveVault` persist the
  active vault in Preferences (no session store on mobile); unlock records it, the registry restores
  it on reopen (commit 55c2769e).
  (b) **picker + switch already worked** via shared router guards (`router.tsx` `/select`,
  `VaultPicker`, `Auth`'s "Choose a different vault" -> `clearSelection`); it's **locked-only** (the
  guards gate it behind `isLocked`), which is correct because there's no per-vault VEK on mobile -
  `lock()` drops the single native VEK before another vault is picked. An *unlocked* "switch vault"
  button would just `lock()` then route to `/select`; not built yet (nicety).
  (c) ~~sync targets the active vault~~ **DONE** - `sync-manager` resolves the active vault and
  reads/writes its namespaced `sync.group`/`sync.deviceId`/`sync.lastSyncedAt` + blob; the HLC clock
  re-seeds per vault on teardown. This also **fixed a regression the namespacing change introduced**:
  the app's enrollment writes namespaced `sync.group:<id>` but `sync-manager` had read flat, so
  mobile sync was silently broken on this branch. The Noise/Ed25519 keypairs stay device-global in
  secure storage (the migration deliberately skips them); per-vault device identity is a later
  hardening.
  Mobile does **not** need the extension's per-vault VEK map (single webview, lock-on-switch).
  ~~`resetSyncState` would disturb a sibling vault on 2nd-vault-create.~~ **Not an issue - both
  callers already guard it:** `createVault` only resets when `isFirst` (`useVault.tsx`), and
  `RestoreShell` only resets in the `!hasVault` (first/only vault) branch; `startJoin` never resets.
  So creating, restoring, or joining a second vault leaves the sibling's sync untouched. Pinned by
  `useVault.createVault.test.tsx` (resets with 0 vaults, does not with 1). The device-global
  keypairs are the only shared sync state left (see per-vault device identity, below). Per-vault
  biometric + active-vault autofill **have since LANDED** (see
  [Mobile autofill and biometric](#mobile-autofill-and-biometric)); only *simultaneous* multi-vault
  autofill (search all vaults) remains **Tier 2**. **The mobile runtime is still unverified on
  device** - mobile sync (edit propagates) and two-vault switching must be run on a phone.
- ~~**Autofill arming (Phase 3, mobile).**~~ **Moot - autofill follows the active vault on both
  platforms** (no designated autofill vault). Android reads the active vault's blob directly; iOS
  pushes the active vault's bundle on unlock (`setIndex`, built from the decrypted entries + slot,
  so it self-arms as you unlock). Switching the autofill target is just switching (unlocking) the
  vault. See [Mobile autofill and biometric](#mobile-autofill-and-biometric).
- ~~**Firefox multi-vault (event-page transport).**~~ **DONE - runs on Firefox unchanged**
  (verified by the user's multi-vault-on-Vivaldi+Firefox testing + a code survey, 2026-07).
  `resolveSyncVault` reads the active vault from `storage.session` (`sync/sync-config.ts:23`; the
  Firefox manifest floor is FF 128, above the FF 115 `storage.session` landing). The
  [vek-store](#mechanism-the-vek-rides-with-the-op) **persists each VEK to `storage.session`**
  (`background/vek-store.ts` `setVek`/`removeVek`/`clearAllVeks`), so it survives an event-page
  suspend/resume, rehydrates via `vekStoreHydration`, and re-injects per-op; `sendToOffscreen` calls
  `handleHostMessage` in-process on Firefox (`background/offscreen-client.ts:57`) with the same
  per-vault inject/strip seam as Chrome. Every FF-specific branch (`syncHostSuspends` keepalive
  alarm, `keepEventPageAlive`, the in-process `setSyncBridge`) is event-page *lifetime* only and
  resolves the vault per-vault. No FF-specific single-vault/`primaryId` assumption remains; the
  blob-change and `sync.group` change watchers both match the namespaced key variants.
- **Firefox-inviter roster fix: verify on device.** The host-side enrolled-roster add (commit
  57944af1; see [The enrolled device is rostered in the host, not just the
  popup](#the-enrolled-device-is-rostered-in-the-host-not-just-the-popup)) is committed but not yet
  crossed live: invite from Firefox, join from a Chromium target, confirm no `not in roster` +
  convergence. Playwright can't cover it (extension automation is Chromium-only).
- ~~**Per-vault biometric** (per-vault Keychain / Keystore items).~~ **LANDED 2026-07** (core + iOS
  + Android; commits 492418ef, aa7809a9). Device-verify pending. See
  [Mobile autofill and biometric](#mobile-autofill-and-biometric).
- **Full multi-vault autofill** (search *all* vaults at once, label results by vault) remains a
  post-v1 native follow-up. Today's autofill is single-active: the provider fills whichever vault the
  app is in, one at a time. Designed for open vaults in
  [Keeping several vaults open](#keeping-several-vaults-open) (#356).

## Confirmed unaffected

- Recovery codes and the one-primary-slot invariant (already per-vault,
  [auth-and-unlock.md](auth-and-unlock.md)).
- Import from other managers (merges into the active unlocked vault).
- Scheduled cloud backups mechanics (copy the sealed blob, so they can run for any
  vault without unlocking, unlike a sync merge).
- The Rust core and the VLT1 format (no change; a vault stays one blob = one slot set
  + one entries list).

## Two windows

Each open extension window (the toolbar popup, a Settings window, an options tab) holds the vault in
its own memory and writes the whole vault from there. With nothing more, a window that missed another
window's save would write over it, and a deleted login would come back.

Two things stop that. After a save, a window tells the others on the same vault (`notifyExternalChange`,
the same message background writers send), and they reload. And a window's state remembers the entries
ciphertext it came from (`diskSeen` on `VaultEntries`). If the disk holds anything else when it saves, it
merges with the disk using the same merge sync uses, then reloads. A plain save with nothing else having
written is what it always was, plus one read to compare.

`diskSeen` belongs to the state, not the window: a write compares the snapshot it is writing, so a reload
landing during it can't vouch for that snapshot. After a merge it is null until the reload lands, so any
further save merges too. The reload is asked for after the write's last await, and if it still lands before
the caller commits, the commit brings back null, and the next save merges. A reload that was under way when
the vault closes or changes is dropped.

Tracked only where `notifyExternalChange` exists, which is the extension. Desktop and mobile have one UI
context, and each save there would pay for the reads.

Comparing, merging and writing are one turn of the vault write lock (`vault/write-lock.ts`), which every
writer takes, in any window or the background. In an extension window, a save the user made waits 10 seconds
for its turn (`saveWaitMs` on the shell), since the popup can close under it: then it fails, having written
nothing, and the form says so and keeps what was typed. Everything else waits as long as it takes: a sync
merge, what an unlock tidies, pairing again, and a save in the background, which keeps the worker running
meanwhile, as what it saves is held nowhere else.

One limit: every window on a device shares one sync identity, so the same entry edited in two windows at
once is not seen as a conflict. The later save wins, as a later edit on one device always has.

## Keeping several vaults open

Status: designed 2026-12-13, changed 2026-12-27, built on every app ([Order](#order)), behind the
`severalVaults` flag, **off** (`packages/core/src/flags.json`), overridable in the dev flags panel.
Development builds have it on. Asked for in [#356](https://github.com/bramble-sh/bramble/issues/356).
[Several passwords for one vault](multiple-passwords.md) builds on it.

This section describes the flag on. Off, the apps work as they did before it:

- **A switch locks** the vault you leave (`staysOpen` in `vault/open-vaults.ts`), and no list says
  "Unlocked". On desktop and phones `keepOneOpen` (`vault/vault-session.ts`) closes any other vault when one
  opens, whichever way it was opened.
- **Extension:** autofill, the cards on the page and passkeys see only the active vault
  (`vekStore.openVaultIds`), and a card has no vault menu. A vault made while another is open leaves that
  one's key in the background until the next lock, as it always has.
- **Desktop:** the panel, a linked browser, the SSH agent and the macOS sheet go by the vaults open, so with
  one open they need no check of their own. The agent's card says the open vault will lock.
- **Settings** saves one auto-lock timeout for every vault, and drops any a vault had of its own. No list has
  a button to lock one vault.
- **iOS and Android autofill** open one vault at a time, and the vault's name is the menu that changes it.
  Neither can read the flag, so the app tells them (`setSeveralVaults` on the autofill bridge), and they take
  it as off until told.

The rest is there either way: a key per vault in the Rust core and named in every call, a timer and an
autofill index per vault, a vault's own timeout where it has one, and a save that finishes late staying with its own vault.

**Turning it on** is reverting the commit that added the flag. That brings back the help articles and
release notes with it; `pnpm docs:gates` says which commits the articles' gates must name by then.

Switching vaults locked the one you left, so going back and forth meant typing passwords again, and
autofill only offers the vault on screen. Now a vault stays open when you switch away from it, until its
own auto-lock timer runs out, and autofill suggests from every open vault.

The one new thing stored is a vault's own timeout, and there is no new secret. One vault is on screen at a
time, as now.

### What locks

Each open vault has its own timer, and its own length for it: "Auto-lock timeout" in that vault's Settings,
under "This vault".

- **A vault without its own** uses the device's, `pref.autoLockMinutes`: what the setting was before vaults
  had one, or the default. Setting it in one vault changes no other. Every app reads it the same way
  (`vault/auto-lock-minutes.ts`, `autolock.rs`, `KeepUnlockedStore.kt`, `CredentialProviderViewController.swift`),
  with the flag on or off; only what Settings writes depends on it.
- **It is this device's**, not synced: the lock needs it while the vault is shut.
- **The key a joining device was sent** has no vault yet, so it goes by the device's.

- Switching away from a vault doesn't lock it, and coming back to it doesn't ask for anything.
- **A vault's timer** starts when it's opened, starts again whenever that vault is used, and locks that
  vault only. Using one vault doesn't keep another open. Used means what it does today (opened, saved to,
  or filled from), and a fill counts for the vault it came from.
- **Lock** locks every vault, and is named "Lock all vaults" when more than one is open.
- So do screen lock and sleep where they lock the vault, and the extension's `lock-vault` command. With
  several vaults open these ask whether any is, not just the one on screen.
- **"Immediately"** locks the vaults set to it when the extension's last window closes or you leave the app
  on a phone, and leaves the rest on their timers.
- **One vault by hand:** each open vault has a lock button beside it in the header's menu, and in the list of
  vaults, which is the only screen with one once the vault on screen has locked. Locking the vault on screen
  shows its unlock screen. Its logins leave autofill at once, on phones too. With one vault open the menu has
  no such button, as Lock does the same.
- **A vault with no timeout** ("Until app closes") that is locked in the phone app is locked in autofill each time
  the app is opened ([mobile-port.md](mobile-port.md)). One with a timeout keeps autofill's own timer.
- Deleting a vault closes that vault, and the others stay on their timers. So does folding it into
  another when linking the desktop app. Remote erase ([remote-erase.md](remote-erase.md)) will lock every
  vault once it's built.

There is no setting to have a switch lock, and no exception for a vault several people open or a device several people
use (2026-12-27): the timer is the one rule. On a shared tablet that means Sam's own vault stays open for
whoever picks it up next, until its timer runs out or somebody presses Lock.

A vault that asked for a second factor doesn't ask for it again while it's open. Once locked it asks for
both.

The header menu shows which vaults are open.

### Switching on the extension

Built 2026-12-27. The background keeps a key per vault (`background/vek-store.ts`), and sync, the
mailbox, the browser link and the autofill owner follow the active vault whenever it changes
(`applyActiveVaultTransition` in `background/session.ts`).

- **`crypto.closeVault`** is on an adapter bound to a vault, and only where several can be open. Having it
  is how the app knows (`vault/open-vaults.ts`); without it a switch locks.
- **`switchVault`** drops the decrypted state and selects the target, leaving the key in the map. A target
  that's open already is `opening` until its entries are read, which shows no unlock screen.
- **Each open vault has its own alarm**, `vault:autolock:<id>`. When it fires, `closeVault` drops that
  vault's key and index. For the active vault it also stops sync, and its windows show its unlock screen.
  The last one open takes the full teardown instead.
- **The autofill index is kept per vault**, and a window can only publish to its own vault's
  (`autofillSessionOwner`).
- **Two windows can show two vaults.** Each window's crypto and storage are bound to its own vault, and
  the background services follow the active one.

**A read or save stays with the vault it was made for.** A slow one can now finish after another vault has
taken its place on screen, with its key still working, where before it failed for want of a key. In
`useVault.tsx` an action takes its entries only while its own vault is the one loaded (`holdsOwnVault`), and
is refused otherwise: a save rebuilds the whole file, so entries from the wrong vault would replace it. A
save already being written finishes into its own file and leaves the screen alone. The same goes for a
reload and for the autofill index.

### Switching on desktop and mobile

Built 2026-12-27. The desktop and the phones call the Rust core directly, and it holds a key for every open
vault (`packages/core-rust/src/keys.rs`). Every call that uses a key says which vault's.

- **No vault named** is a key of its own: the command-line app's and the AutoFill extension's, which open
  one vault, and the one a device joining a group is sent before its vault exists. That one is dropped once
  the vault's file is built (`forget_vek`), and nothing counts as opened until the unlock that follows.
- **A name has no fallback.** A call for a vault that isn't open fails; it never uses another's key. A
  "current vault" in the core, with the others set aside, would have left every call that raced a switch to
  land on the wrong key, which is the shape of [issue #27](#mobile-hardening-issue-27).
- `close_vault(vault)` drops one key, `lock()` all of them, and `open_vaults()` says which are held. The
  keys never cross into JS, Swift or Kotlin ([vek-residency-hardening.md](vek-residency-hardening.md)).
- **The apps hear about it from one place**, core's `vault/vault-session.ts`: a vault opened, one closed
  while others stay, the last one closed. Sync, the mailbox and an open invite stop when the vault they
  serve closes, and start again for a vault that was open already when the app switches to it
  (`setActiveVault`), as no unlock follows to do it.
- **Each vault has its own timer**: `autolock.rs` on desktop, `auto-lock.ts` on phones. The app says which
  vault is on its screen (`shell.setVaultOnScreen`), and touching or typing counts for that one only. A fill
  or a copy counts for the vault the entry came from. Sleep and screen lock close them all, and quitting the
  app loses every key with the process.
- **The desktop keeps the timeouts itself**, each vault's with the device's, in the credential store
  (`LockPrefs`). Another program rewriting `meta.json` changes neither when a vault locks nor what Settings
  shows. Nor does it change which vault counts as the one on screen, which decides the browsers that are
  served (`pairing::vault_shown`).
- **What's decrypted on disk goes with its vault.** An opened attachment's copy is in a folder named for
  the vault, deleted when that vault closes.
- **Backups** use each vault's own key, so on phones, where a run needs the vault open, every open vault's
  are kept up, not only the one on screen.

On desktop, closing a vault is one place in Rust (`open_vaults.rs`): the key, its entries in
`index_store`, its SSH keys, its clock and its decrypted copies go together, with or without a window. The window takes the size of the vault it shows and
the lock screen's without one, so a switch to a locked vault shrinks it even while another is open.

**The vault picked stays picked while an unlock runs** (`holdVault` in `useVault.tsx`), so the window can't
name one vault, to the shell too, while another's key is the one loaded. A vault that's open but can't be
read when the window starts closes, as its unlock screen says; the extension leaves it, as another of its
windows may be showing it.

On phones a switch isn't a lock, so the autofill sessions are left alone. `startAutofillLockSync` ends them
all when the user locks the app, and one vault's when only that is locked or deleted, even if it was the last
one open in the app: autofill has an unlock of its own, so another may be open there. iOS deletes that vault's
session from the Keychain; Android deletes the Keystore key that wraps it, which each vault has its own of.
New installs auto-lock Immediately (`clients/mobile/src/main.tsx`), which locks on
leaving the app, so on a phone this only helps someone who set a timeout.

### What stays with the vault on screen

Sync and the mailbox follow the vault on screen, as now. The SSH agent signs with any open vault's keys
([ssh-agent.md](ssh-agent.md)). A vault open in the background doesn't sync until you switch back, so autofill can offer a password another device has
changed since. Syncing every open vault is reasonable once their keys are held anyway (key
residency was the case against it in [Active-vault-only in v1](#active-vault-only-in-v1)), but it
is a separate change.

### Autofill from every open vault

A vault offers its logins to autofill while it's open, on screen or not. A fill names the vault along
with the entry.

**With more than one vault open, the rows are grouped by vault.** Each group has the vault's name over it
and a light tint of its [colour](#vault-colours) behind its rows, also when only one of them has a match,
so it's always clear where a login comes from. The vault on screen comes first, then the others by when
they were last used. Inside a group the order is today's. With one vault open nothing changes.

```
 ┌─────────────────────────────┐
 │ Personal                    │
 │ ░ Example Shop   sam@…    ░ │   ░ tinted in Personal's colour
 │ ░ Example Shop   sam-work ░ │
 │ Family                      │
 │ ▒ Example Shop   home@…   ▒ │   ▒ tinted in Family's colour
 └─────────────────────────────┘
```

- The name is there for whoever can't tell the colours apart, and for two vaults with the same one. Text
  on a tint keeps the contrast the theme already checks ([themes.md](themes.md)), in light and dark. A
  vault set to black and white gets a grey.
- A field fills by itself only when there is one match across all open vaults.
- A list with a limit shares its room: the vaults take a row each in turn, so a long one can't push another
  out, and what one leaves goes to the others (`vault/vault-rows.ts`, and `vault_rows.rs` for the native
  apps; both run `vault-rows.cases.json`).
- The fill shortcut goes through the rows in the order they're shown.
- Where the system draws the suggestion (the keyboard's on iPhone and Android) it may not take a tint. The
  vault's name goes in its second line instead.

- **Extension.** Built 2026-12-27 (`background/vault-rows.ts`). With two or more vaults open, a row's
  id is `<vault id>/<entry id>`, because a vault restored from a backup of another has the same entry
  ids. With one open it stays the entry's own id, and a row drawn before a second vault opened still
  fills. The query's answer lists the vaults its rows are in and each row says which
  (`QueryResult.vaults`, `MatchSummary.vault`), so a page isn't told the name of a vault with nothing for
  it. A vault folded into another is left out. A fill restarts
  only its own vault's timer. When a vault closes, its rows go, and so does what it was remembered for
  (**Used here**, the shortcut's last login). Pages are told (`VAULT_LOCK_STATE`) and drop the answer they
  hold, in a field or not. The page
  draws the groups in the picker's iframe and in the shadow menu alike, with the vault's name in
  `data-tp-text`.
- **Desktop.** Built 2026-12-27. `index_store` keeps one index per open vault, and each surface
  answers by vault and id.
  - **Quick-access panel.** `spotlight_search` looks in every open vault and names the vaults it found
    something in. The vault with the best match leads, because Return acts on the first row; alike, the one
    used last does.
  - **Browser link.** A browser is linked to a vault. While that vault is open behind another, the
    browser can only report the page in front and take a panel fill of one of that vault's logins
    (`Reach::Behind` in `pairing.rs`). Anything else gets the answer a locked app gives, so it syncs and
    asks for logins only while its vault is on screen, and an older extension needs no change. An answer
    checks the browser against the vault it comes from (`admitted_in`), as the one on screen can change
    after the frame was let in. Its
    connection stays up as vaults open, close and change places (`recheck_browsers`).
  - **macOS sheet.** `list` answers with every open vault, the one used last first
    (`autofill_session.rs`), and the sheet draws a group for each (`LoginList.swift`). A vault that isn't
    open is in the sheet's vault menu, and unlocks there.
  - A write for a vault that isn't on screen waits until it is, as passkeys made in the macOS sheet
    already do (`restore_pending`).
- **iOS.** Built 2026-12-27. Keep-unlocked sessions are per vault (`vek:<vaultId>` items), and the sheet
  opens every vault with a live one. The app never hands its unlock to the sheet (it only deletes
  sessions), so open here means open in the sheet.
  - The groups are the macOS sheet's (`LoginList.swift`), and Insert's list has them under each kind
    (`InsertList`). The vault in hand is first, then the ones used last.
  - **A closed vault is one row, "Unlock Family"**, instead of a prompt per vault: after the page's logins,
    before the whole vault when nothing matches, and under what a search finds. Its unlock screen's Cancel
    goes back to the list, and what was typed in the search is kept either way.
  - **A request that names its vault opens only that one**: a suggestion, or a passkey the system picked.
  - **A session's window starts again when its own vault is used** (filled from, saved to). Listing a
    vault's logins doesn't count, or opening the sheet would keep them all open. Only an unlock on the
    sheet starts a session, so a sheet left open can't bring back one that a lock or its window ended.
  - **A new timeout ends the sessions it leaves without a window** (`endSessions`), or the next change could
    make them count again.
  - **A passkey signs in only after its own vault is unlocked on that sheet**, however many others are open.
  - **New login** starts on the open vault that already holds a login for the site, else the one used last,
    and its menu lists every vault. What's typed is kept when another is chosen, unlock included.
  - **A save** looks in every open vault ([ios-generate-save-insert.md](ios-generate-save-insert.md)).
  - Each request starts with no keys (`openCopy` calls `lock()`), as iOS can answer several from one process.
- **Android.** Built 2026-12-27, to the iOS sheet's rules above. `KeepUnlockedStore` holds a session per
  vault, each under its own Keystore key, so a lock in the app ends one or all of them.
  - The service reads each open vault's file and merges the matches, keyboard suggestions included. A file
    it can't read is left out, and with none open there is the one "Unlock to autofill" row.
  - The dropdown's rows are tinted and say "Family · sam@example.com". The keyboard draws its own chips, so
    there the words do it alone.
  - `pickerRows` (PickerRows.kt) orders the list.
  - **Android doesn't say which suggestion was picked**, so offering a vault's login for the page counts as
    using that vault, and its window starts again. Any other open vault's runs on.
  - `CoreSession` counts who holds each vault's key. A request, a screen and a 2FA copy can overlap in the
    `:autofill` process, and a vault's key goes when the last of them lets go.
  - **Passkeys** ([passkey-provider.md](passkey-provider.md)): the system's sheet lists those of every open
    vault with the vault's name, and a row for each closed one. An unlock given for the list is handed to
    the step that signs, and counts for that request only: the next one clears it (`clearCeremonies`).

### Corner prompts

Built 2026-12-27 on the extension. With more than one vault, the card on the page names the vault it
writes to and lets you pick it:

- **Save card.** The vault's name as a pill with a menu, as on the iOS and Android sheets, once
  there are two vaults. It lists every vault. Picking a locked one runs "Unlock first" for that
  vault.
- **Update card.** The login you pick is in one vault, so the card names that vault with no menu,
  as iOS's "Update password?" does. "Save as new" saves there too. Moving it elsewhere is what Move
  is for.
- **Passkey card.** Adding to an existing login names that login's vault. A new login gets the
  menu. With one vault open, a site's only login takes a new passkey whatever it's called. With several
  open it does only if its username is the passkey's, and the card asks otherwise: it could be someone
  else's login in a vault they share. A passkey that is in two vaults is offered once.

The menu starts on a best guess, the first of these that applies:

1. the vault that already holds logins for this site (when several do, the next two choose among
   them)
2. the vault last filled from in this tab
3. the vault on screen, or the last one that was

Once vaults can have several passwords ([multiple-passwords.md](multiple-passwords.md)), only the
first rule may start the menu on a shared vault. A wrong guess there gives the password to
everyone who shares it.

Underneath:

- The chosen vault id goes in `CORNER_PROMPT_RESPONSE` and in the parked `CornerHandoff`.
  `commitCornerSave`, `commitCornerUpdate` and `savePlacement` take it for both the file and the key.
  The background checks that it's a vault in the registry and still open at commit, and for an update
  that the login on that vault's disk is saved for the page's host. If the vault locked in
  between, the handoff is parked for it and its unlock screen opens.
- `cornerFlushHandoff` commits a handoff only into the vault it names, once that vault is open.
- The duplicate check (`captureOutcome`) looks in every open vault, so a login saved to one doesn't
  come back as a new Save card while another is on screen. The generated-password card needs this
  most, since it's offered when you take the suggestion and again on submit. Once a vault is picked,
  only that vault is checked: the same login may be wanted in two.
- Picking a vault is held to the card's click rules ([autofill.md](autofill.md), "Threat model"), or a
  page could have a login saved where others see it.
- A window on another vault doesn't reload for a write: `VAULT_CHANGED_EXTERNAL` names the vault.
- The menu is page-side UI. Vault names go in `data-tp-text`, in a custom menu like the update
  card's list of logins. A native `<select>` puts the names in text nodes, which
  `drawn-text.dom.test.ts` rejects.

### Not doing

- **A device keyring**, a separate password or Touch ID that opens every enrolled vault on the
  device. It would be one more secret that opens everything, which undoes having a master password
  per vault, and people would choose it for convenience. Biometrics per vault already make a switch
  one check where they're available.
- **A password slot in each vault** for this. Slots go into backups and sync to every device
  holding the vault, and with several passwords to everyone sharing it.

### Order

Each step ships on its own.

1. Switching on the extension, with a timer per vault. **Built 2026-12-27.**
2. Autofill across open vaults on the extension, corner prompts included. **Built 2026-12-27.**
3. A key per vault in the Rust core, and switching on desktop and phones. **Built 2026-12-27.**
4. Desktop: the browser link, the panel and the macOS sheet offer every open vault's entries, grouped.
   **Built 2026-12-27.**
5. The iOS sheet. **Built 2026-12-27.**
6. Android's service and screens. **Built 2026-12-27.**

Rust unit tests cover the keys (a call for a vault that isn't open fails, closing one leaves the others, a
lock leaves none) and the desktop's clocks, index, SSH keys and opened files per vault. Chromium e2e turns the
flag on (`enableSeveralVaults`) and covers a switch that doesn't ask again, Lock closing every vault, a
timer closing one, one locked by hand, a timeout of its own, two windows on two vaults, the grouped rows, and the corner card's menu and starting
vault. The vault specs without it hold what ships: a switch asks for the other vault's password. The Mac, iPhone and Pixel are checked by hand.
