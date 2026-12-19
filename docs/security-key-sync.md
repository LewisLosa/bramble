# Security keys on every device

Status: built (2026-12-14), behind the `securityKeySync` flag, **off** (`packages/core/src/flags.json`),
until it has been measured on a real key (see "Measure first"). Code:
`packages/core/src/vault/unlock-keys.ts`, the merge rule in `sync/unlock-key-merge.ts`, wired in
`hooks/useVault.tsx`.

## While the flag is off

Everything behaves as before: nothing is published or brought in, Chrome adds security keys under
its implicit rpID, the key list says nothing new, and a key that matched nothing gets the old
"Keys are registered per browser" message. What stays on, because it is right either way:

- Settings stamps are witnessed (a fix for every synced setting).
- Adding a security key asks for a roaming authenticator, and labels record its rpID and what
  answered, so keys added now can travel once the flag is on, Chrome's apart (below).
- A key from another device is untried until it unlocks here (there are none while it is off).
- Rotate secret's removals and Pair again's rule, which have nothing to act on while it is off.

The flags panel turns it on for one install (`dev.flagOverrides`), which is how the measurements and
the e2e run with a built extension (`enableSecurityKeySync` in `e2e/extension/helpers.ts`).

## Turning it on

1. Do the measurements in "Measure first" with a real key.
2. Set `securityKeySync` to true in `flags.json`.
3. Bring the help text back from 6b354479f (`unlock-methods.mdx`, `rotate-vault-key.mdx`), gated on
   the commit that turns the flag on, and run `pnpm docs:gates`.
4. Add a line to each app's release notes.

Chrome keys added while the flag is off are under the implicit rpID: once it is on they show as
"this browser only" and need **Add again** to travel.

Today a security key is added on each device separately. A key added in Firefox does not
unlock the phone, and one added in Chrome never works anywhere but Chrome. This design adds a
key once and lets it unlock the vault on every device in the sync group. Chrome moves to the
`bramble.sh` rpID to make that possible.

## Why it is per device today

Two separate reasons, only one of them about the keys:

1. **Slots never travel.** Sync merges entries, settings and the roster, never slots
   ([p2p-sync.md](p2p-sync.md), "Slots: NOT merged"). A joining device builds its own file with
   its new password slot and the forwarded emergency code. This was a gap, not a limit: every slot
   wraps the same vault key, so another device's slot would open this device's vault.
2. **Chrome's security keys use another rpID.** A WebAuthn credential belongs to one rpID. Firefox,
   the desktop app and both phone apps register security keys under `bramble.sh`; Chrome uses its
   implicit extension-id rpID ([security-keys.md](security-keys.md)). A slot made in Chrome could
   travel and still be useless anywhere else.

Our keys are not discoverable: the credential lives in the slot (its id, its salt), not on the
key. So any device that has the slot and asks under the same rpID can use the key.

## Goals

- Add a key on any device; it unlocks the vault on every device of the group that can reach a
  security key.
- Remove a key on any device; it stops unlocking everywhere.
- A device that joins the group gets the keys with the vault and can use them at once.
- Keys already added on Firefox, the desktop app and the phones travel without being added again.
- Chrome adds new keys under `bramble.sh`, and keys already added there keep working.

## Non-goals

- Touch ID, Windows Hello and the phones' biometrics. Windows Hello and the phones' biometric
  unlock are bound to one machine. Apple Passwords credentials do roam, but they need their own
  rules (which devices can reach iCloud Keychain); they can follow on this mechanism later.
- Keys held by Bramble Desktop (`isHeldByBramble`). They only work on that Mac.
- Joining a group with a key. Joining stays master password only
  ([security-keys.md](security-keys.md), [p2p-sync.md](p2p-sync.md)).
- Choosing which devices a key works on. A key belongs to the vault.

## Anti-goals

- A key that unlocks today and stops working after this ships. That covers Chrome's existing
  keys and keys on a vault with the master password off.
- A device left with no way in but its emergency code because a key was removed elsewhere.
- A key removed on one device that keeps working on another, or comes back after a restore, an old
  device reconnecting, or a clock running fast.
- Weakening the old-file guard ([vault-format.md](vault-format.md), "Older files").

## Approaches

**A. Keys ride the synced settings map; each device writes its own file (chosen).** A key is a
stamped record in the payload's settings map, one per slot. Each device copies the records into its
own file's slots itself. Removal is a record, so it propagates and beats the older add. The file
format does not change, and every change to a file's slots is still made by the device that holds
its slot mark, so the old-file guard keeps working as it is.

**B. Merge the slots themselves.** Sync the clear slot list and take the union. There is nowhere
to say "removed", so a removed key comes back from any device that still has it. Slots would
change from outside, against the slot mark's premise. Older builds would pass slot lists they don't
understand. Rejected.

**C. A new self-describing slot kind (rpID and PIN flag in the file).** It would fix "the file does
not say which rpID a slot uses". But an older build reads it as opaque and cannot unlock with it: a
vault with the master password off, opened by an older build or restored from a backup into one,
would be down to its emergency code. It also means changing the native readers (core-rust,
Android's `VaultFormat.kt`). The rpID is recorded in the local key labels instead (below).
Rejected.

Two variants of A were also rejected:

- **A hidden entry as the carrier.** Entries are already sealed and checked to open. But every list,
  count, search and export (KeePass, CSV, `.bramble`) would have to skip it, and one that forgot
  would leak a slot into an export.
- **Sealing each record under a subkey of the vault key.** The payload is already encrypted at rest,
  sealed under a key from the vault key in the mailbox, and exchanged only with roster-authenticated
  peers. The seal would add a crypto-core export on every host and still leave the stamp outside
  it. A slot made by anyone without the vault key would unwrap only a key of its maker's choosing,
  which opens nothing.

## Design

### 1. Chrome registers security keys under `bramble.sh`

`rpIdFor("securityKey")` returns the shared rpID on every target. `implicitUsable` stays true on
Chromium, only for unlocking keys added before.

- `minimum_chrome_version` stays at 116. Claiming an rpID needs Chrome 122. On 116 to 121, adding
  a key fails with the existing "too old" message, as adding a platform key does today; keys
  added before still unlock there.
- The extension id is pinned by the manifest `key`, so Brave, Vivaldi and Edge installing from the
  Chrome Web Store share Chrome's implicit rpID today. A store with its own extension ids (Edge
  Add-ons) would not. After this, nothing new depends on the extension id.

### 2. Which keys travel

A key travels when all of these hold:

- It was added as a security key, and **a roaming authenticator answered**: the response's
  `authenticatorAttachment` is `cross-platform` and the backup flag is off. `selectionFor` sets no
  attachment for security keys today, so a browser can let Windows Hello or the Mac's own
  authenticator answer; that credential would travel and work nowhere else. The browser backend
  asks for `cross-platform` and records what answered. The native backends reach only security
  keys (authenticator-rs over USB, Windows' API with `CROSS_PLATFORM`, AuthenticationServices'
  security-key provider, yubikit-android).
- It is under `bramble.sh`.
- Its secret was read with the PIN (`uv: true`). Every key added since "Keys use their PIN" is
  ([security-keys-desktop-firefox.md](security-keys-desktop-firefox.md)).
- It is not held by Bramble Desktop.

Everything else stays on its device, exactly as today.

### 3. The record

Settings key `unlockKey:<slotIdB64>`. The value:

```ts
{ slot: string /* the 0x02 payload, base64 */, rpId: "bramble.sh", label: string, addedAt: number, addedBy: string /* roster id */ }
```

or, once removed, `{ removed: true }`.

- **A removal always beats the add.** The removing device witnesses the add record's stamp before
  stamping the removal, so the removal is higher on every build, older ones included. That matters
  because settings stamps are not witnessed today (`remoteStamps` in `apply-remote.ts` and the load
  loop in `useVault.tsx` cover entries, conflicts, tombstones and files only), so a removal stamped
  from the clock alone could lose to an add from a device whose clock is a few minutes fast. Builds
  with this also keep a removal over an add for this prefix whatever the stamps say, and witness
  settings stamps generally, which fixes the same ordering gap for every synced setting.
- **A record is written twice at most:** once when the key is added, once when it is removed. Keys
  cannot be renamed. If renaming is ever added, the name gets its own settings key, or a rename
  racing a removal could bring the key back on an older build.
- **Removal is final.** Slot ids are random and never reused.
- A removal from a device whose clock is more than 5 minutes fast is dropped by its peers, like any
  record it writes, until the clock-skew warning gets the clock fixed (`isFutureStamp`).
- `addedBy` (the roster id) lets the list say "Added on Firefox on Mac" from the synced device
  names, and `addedOn` is what the adding device called itself then, for one with no given name.
  It also tells apart two slots made for one key (below).
- Names live only in the encrypted payload, never in the file's clear slots.

### 4. Each device writes its own slots

One shared function, `reconcileUnlockKeys(blob, settings, labels)`, puts the records into the file.
It runs only in writes that keep the slot mark: `useVault`'s storage (`makeSlotGuard`), from an
effect on the open vault, so on unlock and whenever its settings, slots or labels change (a merge
reloading it, a key added or removed here). `unlockKeysPending` says from memory whether there is
anything to do, so nearly every open reads nothing more. The same slots, labels and records are
tried once per open, so a write that changed nothing on disk can't loop.

- An open add whose slot is not in the file is added. A removal whose slot is in the file is
  dropped. Slots with no record (password, emergency code, platform keys, Chrome's older keys)
  are never touched.
- **It never takes a device's last way in.** A removal that would leave no primary unlock, or only a
  key Bramble Desktop holds (`removeWebauthnSlot`'s two refusals), is not applied on that device.
  The key stays there and its row says why, with the way out: turn on a master password, then
  remove it. A synced vault can lack a master password: the guard that keeps one exists only since
  2026-11-04 (855290903), and the Sync panel still handles a vault without it.
- The desktop's and the phones' background merges write through storage without the slot guard
  (`roster.ts`, `sync-manager.ts`), so they leave slots alone. A reconcile there as they stand would
  make the next read refuse the file as older than the mark. They carry the records; the slots
  follow at the next unlock. If those writers get the guard later, they can reconcile too.
- It updates this device's key labels (`pref.securityKeyLabels`) for the slots it adds: kind
  `securityKey`, `uv: true`, `rpId: "bramble.sh"`, and a flag that the key travels with the vault
  (not `synced`, which already means "the provider backs this credential up"). Unlock reads labels
  before the vault opens, so this is what lets it ask the right way with one prompt.

So a key added elsewhere works on a device from its next unlock by other means (password,
biometrics, another key) after the record arrives. A joining device has it at once.

### 5. Limits

The file holds 16 slots, and older builds refuse a file with more, so the limit stays.

- At most **8 keys travel**. A ninth is still added, and stays on the device that added it ("this
  device only" in its list). That leaves 8 slots per device for its password, its emergency code and
  its own platform keys.
- A device with no room for a key (more than 8 of its own) leaves it out, keeps its own slots, and
  lists the key as not available on this device.

### 6. Keys already added

On the first unlock after updating, each device publishes a record for each of its own keys that
qualify (section 2), oldest first, up to the limit:

- The desktop app and the phones: every security key, since their backends reach nothing else.
- Firefox: the labels never recorded which authenticator answered. The next unlock with a key
  records it from the response, as `backfillKeyUv` records the PIN flag today, and a key that turns
  out to be a roaming authenticator is published then.
- Chrome: none. Its keys are under the other rpID (section 7).

The same YubiKey added separately on two devices is two credentials with two slots, and nothing
can tell they are one key. Both travel, and both work. The list shows where each was added so the
user can remove one.

### 7. Chrome's older keys

They stay in the file, unlock in Chrome as before, and never travel. Their row in Tap to unlock says
"this browser only", with an action to add the key again (two taps and the PIN, as for any new key).
The old one is removed only once the new one is in, so a cancelled add leaves the old key working.
The old credential is under the other rpID, so `excludeCredentials` does not block adding the same
key again. The same action shows on a key read without its PIN.

Until that is done, a Chrome vault with both kinds costs two prompts at unlock, as a vault with a
platform key and a security key does today (`getPrfSecretAcrossRpIds`). The labels now record each
key's rpID, so the order is exact rather than guessed for every key this device knows.

### 8. Removing a key

Removing a key that travels removes it on every device; the confirmation says so. Any device in the
group can do it. Removing a key that doesn't travel stays local, as today. A group device can
already delete every entry, so removing keys gives it nothing new.

### 9. Rotate secret and Pair again

- **Rotate secret** already drops security-key slots, because they wrap the old key. It must also
  write a removal for every key that travels: `rekeyPayload` carries the settings map across
  unchanged, so without removals the rotating device's own next reconcile would put the old-key
  slots back.
- **Pair again** takes key records from the arrived vault only. The device left behind may have
  added a key after the rotation, whose slot wraps the old key and which the group never removed;
  its records are dropped in the merge. Its own slots are already replaced by the arrived vault's.
- A key added again after a rotation is a new record and reaches each device as it pairs again.
- [group-key-rotation.md](group-key-rotation.md) drops keys on each device as it moves; it needs the
  same two rules.

### 10. Joining

The bundle's entries payload already carries the settings map, so a joining device has every key
record from the start. No wire field changes. It builds its file with the keys in it
(`withTravellingKeys`, the reconcile's adds), so a key works the moment the join is done. Their
labels follow at the first open, which writes nothing else. Writing the keys at that first open
instead, as first built, was a second write of the whole vault: on a phone with 2,000 entries it
waited behind the join's other writes and landed about 20 seconds later.

### 11. Older builds in the group

A build with synced settings keeps keys it doesn't know and passes them on
(`mergeSyncedSettings` keeps every key; [synced-settings.md](synced-settings.md)). It does not copy
them into its file, so a key added elsewhere unlocks there once it updates. Its own merge is
higher-stamp-wins, which is why removals are stamped above their add (section 3).

## Gotchas

What the design has to get right, and where each is handled:

| Gotcha | Where |
| --- | --- |
| The old-file guard assumes slots only change on the device itself. | 4: they still do, and only through guarded writes. |
| Background merges on desktop and phones write without the slot guard. | 4: they leave slots alone. |
| Settings stamps are not witnessed, so a removal could lose to its add under clock skew. | 3: the removal witnesses the add; builds with this keep removals and witness settings. |
| A removed key comes back from an offline device, a backup or Pair again. | 3, 9. |
| A restored backup still holds a removed key until it syncs. | Accepted: already true of any restore. |
| A synced vault with no master password loses its only key to a removal elsewhere. | 4: never applied there. |
| A key secret depends on whether the PIN was used. | 2: only `uv: true` keys travel; 4: labels record it. |
| Windows Hello or the Mac answering "add a security key" in a browser. | 2: ask for `cross-platform`, check what answered. |
| Key names, kind and PIN flag live in per-browser storage, not the file. | 3, 4: they travel in the record and are cached into labels. |
| The file does not say which rpID a slot uses. | 4, 7: labels record it. |
| 16-slot cap; older builds refuse more. | 5. |
| Rotation carries settings across, old-key records included. | 9. |
| Chrome 116 to 121 cannot claim the rpID. | 1. |
| Chrome's older keys would stop working if the rpID simply changed. | 1, 7: unlock still tries the implicit rpID. |
| Error copy says keys are per browser (`UNLOCK_FAILED`). | Rewrite it: only Chrome's older keys are. |
| Duplicate slots for one physical key. | 6: both work; the list shows where each came from. |
| A device that can't reach a key (Firefox before 150, iOS before 26.4, Firefox on macOS before 26.4). | The key is listed and Tap to unlock stays hidden, as today. |

## Measure first

Measured 2026-12-18 and 19 with a YubiKey 5C NFC: a key added in Firefox on macOS travelled and
unlocked the vault on Android (Pixel 8), in Chrome on macOS, in the desktop app on macOS and on iOS
(iPhone 16 Plus). That covers item 2 for those four, and item 1's unlock in Chrome on macOS. Still
to measure: Windows and Linux (items 1 and 2), and items 3 to 5.

The list, written before building:

1. **Chrome, a security key, explicit `rp.id: "bramble.sh"`, PRF at get**, on macOS, Windows (which
   goes through Windows' WebAuthn API) and Linux. Only platform keys were measured with the
   explicit rpID in Chrome.
2. **One secret everywhere.** Add a key in Chrome under `bramble.sh`, then read its secret with the
   same salt in Firefox, the desktop app (macOS, Windows, Linux), iOS and Android. Each applies
   WebAuthn's PRF hash in a different library (the browser, authenticator-rs, AuthenticationServices,
   yubikit-android). Only same-platform reads were compared so far.
3. **Chrome with restricted site access** (chrome://extensions, Site access "On click" or only some
   sites) and with an enterprise policy blocking `bramble.sh`. If claiming the rpID fails there,
   adding a key needs Firefox's kind of message (`RP_ID_REFUSED_FIREFOX`), not "too old". Platform
   keys have the same exposure today.
4. **What the browsers offer for a security key.** With a domain rpID and `cross-platform`, Chrome
   and Firefox may still offer a phone, Google Password Manager or iCloud Keychain. Check that
   `authenticatorAttachment` and the backup flag come back as section 2 expects for each, and try
   `hints: ["security-key"]`.
5. **Search** (WebKit running Chrome extensions) with the new rpID, from the popup.

## Tests

- Core: `reconcileUnlockKeys` (add, remove, untouched local slots, full file, the last-way-in
  refusal, a slot held by Bramble Desktop), publishing on update with the limit, the removal stamp
  above an add from a device whose clock is ahead, a removal kept over a higher-stamped add, Rotate
  secret writing removals, Pair again dropping the left-behind device's records, the join building
  the file with the keys, a slot whose key doesn't open the payload failing the unlock without a
  write. Each checked against a mutation.
- Sync e2e: a key added on one device shows on the other and is offered at its unlock; removed, it
  goes from both; a device offline during the removal drops the key when it reconnects. Chromium's
  virtual authenticator is per page. If one credential's PRF can't be shared between two of them
  over CDP, the e2e checks the unlock prompt names the key, and the tap across devices is a device
  check.
- Devices: one YubiKey across Chrome, Firefox, the desktop app and both phones, after the
  measurements above.

## Docs to update when built

- [security-keys.md](security-keys.md): the rpID section ("Security keys deliberately did not
  move").
- [p2p-sync.md](p2p-sync.md): "Slots: NOT merged".
- [vault-format.md](vault-format.md): "Slots never sync".
- [security-keys-desktop-firefox.md](security-keys-desktop-firefox.md): the roaming non-goal and the
  Chrome rpID anti-goal.
- [vault-key-rotation.md](vault-key-rotation.md) and [group-key-rotation.md](group-key-rotation.md):
  the removals and Pair again's rule.
- The comments at `rpIdFor` in `webauthn-ceremony.ts` and in the extension's `shell.ts`.
- The help center articles on Tap to unlock and security keys.

## As built

- The key list says where each key works: "all your devices", "this device only" or "this browser
  only" (Chrome's older keys). A key that travels is removed with "Remove from all devices". A key
  added elsewhere says "Added on ...", and one kept as the last way in says so.
- Keys are published whether or not the vault is in a group yet: the records then ride the first
  pairing's bundle.
- The desktop's and phones' background merges still don't write slots; keys arrive at the next
  open. Giving those writers the slot guard is left for later.
- The error for a key that matched nothing no longer says keys are per browser: it says a key from
  another device works once this one has synced while unlocked.
- The Chrome message for a refused rpID names both causes: Chrome before 122, and Bramble's site
  access cut back.
- A reconcile run always reads the key list back from the file, even when it wrote nothing: another
  window of the same vault may have written the keys first (found by the sync e2e, 4 runs in 20).
- A key that came from another device is **untried** until it has unlocked here once. Until then it
  doesn't count as this device's way in: turning off the master password needs a tried key, and a
  removal elsewhere is kept here if only untried keys would be left. The same secret is measured
  on macOS, Android and iOS only (see "Measure first"), so a key never used here may not work here.
- A removal is recorded even for a key not published yet, and a publish checks for a record right
  before it writes one, so a key removed while its publish was under way stays removed.
- Reconcile merges the records in memory with the file's own, read under the lock, so a window
  holding an old add can't put back a key another window removed.
- "Add again" leaves the old slot's credential out of `excludeCredentials`, or a key added without
  its PIN, under the same rpID, would refuse itself.
- `e2e/sync/security-keys.spec.ts` pairs two browsers: a key added on one is listed on the other,
  asked for at its unlock, and removed from both. Chrome's virtual authenticator can't carry a
  credential's PRF secret to a second authenticator, so the e2e checks the key signed for the second
  browser's unlock, not that the vault opened.
