# Sync keys at rest in the extension

Each vault the extension syncs has two private keys of this device's own: the Noise static key that
proves the device in a sync session (`sync.deviceKeypair:<id>`) and the Ed25519 key that signs its
roster entry (`sync.signingKey:<id>`). Until this change both sat in `chrome.storage.local` as plain
values, next to the group key, so a copy of the browser profile was enough to act as the device in a
sync session with the user's other devices. The desktop and mobile apps keep these keys in the OS
key store.

## The rule

The private halves are sealed under the vault's VEK. The public halves stay readable: the roster
carries them anyway, and the UI reads them while the vault is locked.

A record is `{ publicKey, sealed: string[] }`. Each sealed copy is base64 of a version byte (1), a
12-byte IV and the AES-256-GCM ciphertext of the private key's base64 text. The AES key is
HKDF-SHA256 of the VEK with the info `bramble/sync-key-at-rest/v1`. The additional data binds the
copy to its kind, its vault and its public key, so a copy can't be moved to another record. There is
more than one copy only around a vault key change (below).

The background does this with WebCrypto. It already holds every unlocked vault's VEK
(`vek-store.ts`), and the WASM core lives in the offscreen document, which keeps no key state.

The record format (parsing, sealing and opening a copy) is core's `sync/sync-key-seal.ts`, so the
CLI's agent keeps its keys the same way; where records live and when they are sealed stays with
each host (`background/device-keys.ts` here).

## When keys are sealed

- **Made while the vault is unlocked** (an invite, the Devices page): sealed at once. If that can't
  be stored, the key isn't kept and the ask fails.
- **Made with no VEK yet** (joining into a new vault: the handshake needs the keys before the vault,
  and so its key, arrives): kept in `chrome.storage.session` until the joined vault unlocks, then
  sealed. Session storage is memory only, like the VEK. A lock doesn't drop them: a lock while the
  user compares the symbols would otherwise leave the joined vault without its keys.
- **Unlock:** plain records from older versions are sealed, and so are keys kept from a join.
- **Flat records** from before multiple vaults are copied to the vault's own records by the storage
  migration and sealed at its unlock. Flat ones a cut-short migration left behind are deleted the next
  time an extension page starts.

## Vault key changes

Rotate secret and Pair again replace a vault's VEK while it is unlocked, and keep the device keys.
Right before the background installs the new VEK, while it still holds the old one, it opens each
key and adds a copy sealed under the new VEK, keeping the old copy. A key not sealed yet gets a copy
under each. Nothing else reads or writes the keys until the new VEK is in, so none is made or sealed
under the old one alone. If that write fails, the key change is refused before anything changed.

A vault locked since the change began has no old VEK to open the keys with, so the new one is
refused and the change fails with nothing changed. The background knows a rotation by its op; Pair
again says so on its unwrap (`replacesKey`), which an unlock doesn't. A lock or unlock elsewhere
meanwhile can also turn the reply into an error with the new VEK already in, so both flows lock
after a failed change unless the loaded VEK still opens the vault on disk
([vault-key-rotation.md](vault-key-rotation.md)).

Afterwards the old copy goes, but only once the vault on disk opens under the VEK loaded for it,
checked under the vault write lock. Both key changes run inside that lock, so the check runs once
one is written or undone. A rotation that fails and is undone keeps the old copy, which the restored
vault's key opens; the unused new copy is dropped at the next unlock. The check runs after installing
a VEK, never on opening a key, so a signature doesn't cost a decrypt of the vault.

The keys themselves stay the same. Once the old copy is gone, a profile copied after the change
doesn't open them under the old VEK, but one copied before does.

## When a key can't be opened

A vault restored under another key, or a copy lost some other way, leaves a record no copy of which
opens. Sync doesn't start. Out of a group, the next ask for the key makes a new one in its place, as
for a missing key. In a group, whose roster has the old public key, the Devices page says this device
can't read its sync key: disconnecting takes it out of the group, so joining again makes a new key.

## Keys of vaults no longer here

Deleting a vault from this browser deletes its keys. An older version could still leave a failed
join's keys, in the clear, beside a record that never got its vault file, or under an id the
registry no longer lists. The storage cleanup that drops such a record takes its sync keys too. On
each install or update the background also deletes the records of ids the registry doesn't list. It
lists the records before it reads the registry, which gets a vault before its keys, so a vault added
meanwhile keeps them. The first storage migration writes keys before the registry, so with no
registry, one that doesn't read, or a vault record from the last five minutes, it deletes nothing.

## Left plain on purpose

- **The group key.** Alone it lets a stranger knock, which puts it on the waiting list and gets it
  nothing. It can't finish a session as a member, sign roster entries or reach the mailbox, whose
  address and keys come from the VEK. The UI reads it in many places while locked, and the mobile
  app keeps it outside the key store too.
- **The desktop-link key, relay settings and the roster.**

## Limits

- A profile copied before the update still holds the plain keys. The browser's storage files can
  also keep an overwritten value until their database compacts it (LevelDB in Chromium, SQLite in
  Firefox). Pairing again, or disconnecting and joining again, keeps the same keys: a join reuses
  the vault's. Replacing them takes a new device: delete the vault in this browser (from this device
  only), join it again with a code from another device, and remove the old entry from the Devices
  list there.
- A vault not unlocked since the update keeps its plain keys until it is.
- Plain records are still read, for browsers updating from older versions. Someone who can write to
  the profile could plant a key of their own, which the next unlock seals as this device's.
- Keys made during a join live only in memory until the joined vault first unlocks, which the join
  does right away. A browser closed in between loses them, and the device pairs again. A join that
  fails leaves them in memory until the browser closes.
- Whoever has the VEK (the master password, an unlock key) can open the keys, and the vault too.
- While a vault is unlocked, its VEK and any opened key are in the background's memory.

## Tests

Unit tests cover sealing, the copy made at a key change and its refusal once locked, dropping old
copies, keys kept from a join, replacing a key that can't be read, deleting the keys of vaults no
longer here, the migration and the background's handlers. `vek-install.test.ts` runs a rotation and a pairing through the background's
real key store and installer, and a lock while the keys are carried. `e2e/sync/keys-at-rest.spec.ts` pairs two extensions,
closes both browsers and searches every file of each profile for a private key that matches a public
key in the roster. Its second test updates a browser that paired on an older build in place: the
first unlock seals the plain keys, and it still syncs as the same device. `e2e/firefox/sync-keys-sealed.mjs`
(manual) checks the sealing, the refusal while locked and the unlock in Firefox's event page.
