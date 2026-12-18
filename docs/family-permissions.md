# Family permissions

Status: design, not built (2026-12-18). Builds on [multiple-passwords.md](multiple-passwords.md),
which isn't built either. The admin part decides who may remove whom, so it joins that doc's
admission review before any code.

A family vault has a password per person. This adds two things on top. A password or a security
key can be an **admin**, and only an admin can remove a person, someone else's device or another
admin. A password can also be set so its holder **can't delete** entries. Both are enforced by signatures
the other devices check, not only by the app hiding buttons. Every vault also gets **Recently
deleted** and **Earlier versions**, which keep what a delete or an edit removed for 30 days on every
device.

This reverses "no roles" in multiple-passwords.md (decided 2026-12-18).

## What can be enforced

Every device holds the vault key, so a device can always read every entry, change its own copy and
leave the group. Nothing stops that. What can be enforced is what the other devices accept: a change
carries a signature, and a device drops a change whose signer may not make it, the way it drops a
device no admission record names today
([p2p-sync-revocation-hardening.md](p2p-sync-revocation-hardening.md), "Group admission key").

Two kinds of key sign:

- **An admin key** signs admin actions. It comes from an admin password, typed each time, or from
  an admin security key, touched with its PIN each time (see [Security keys as
  admins](#security-keys-as-admins)). It is never stored, so a device where that password was never
  typed, or that key never touched, can't sign as the admin.
- **A device's own signing key** signs its deletes. Every device already has one: the `sigKey` in
  its roster entry, kept on the device ([sync-keys-at-rest.md](sync-keys-at-rest.md)). The `admit`
  record that let the device in names it under one password's key, so a device's deletes carry that
  password's role. Nobody types anything to delete.

Every device holds every password's slot, so a member can guess an admin's password offline and then
act as the admin. Making a password an admin holds it to a stronger strength check than the other
roles. A security key can't be guessed, so a family that wants no way around its admins makes two
security keys the admins and every password a Member.

Whatever signs, it hands its power to the app it's used in. An admin who types their password into,
or touches their key on, a device running a modified app has given that app what it needs to act as
them. Admin actions belong on the admin's own devices.

## What people see

Settings, Passwords:

```
 Passwords
   Sam       Admin             Change
   Alex      Admin             Change   Remove
   Robin     Can't delete      Change   Remove
   + Add a password
```

Add a password and each row's menu offer three roles: Admin, Member and Can't delete. A Member can
do everything but the admin actions below. Can't delete is a Member whose deletes other devices
refuse: Delete, bulk delete, removing an attachment and Move to another vault. The app hides those.

Settings, Security keys, once a vault has a second password:

```
 Security keys
   Sam's YubiKey     Admin     ⋯
   Alex's key                  ⋯
   + Add a security key
```

A key's menu has Make admin or Remove admin, and Remove. A security key is an admin or it isn't. It
has no Member or Can't delete, because a device's role comes from the password it joined with, not
from how it's unlocked.

Admin actions ask for an admin's password or an admin security key each time, also on a device
unlocked with Face ID. One prompt takes either: type the password, or touch any admin key.

- Add or remove a password, or change its role
- Make a security key an admin, or remove one
- Remove a device that isn't your own
- Delete forever from Recently deleted or Earlier versions
- Show the emergency code or make a new one

Anyone can change their own password, add their own devices and remove their own devices.

A vault with one password works as it does now: no roles, nothing checked, and removing a device
asks for nothing new. Recently deleted and Earlier versions are the changes it sees.

## Who is an admin

### The records

Roles ride on the admission records from multiple-passwords.md, merged by union in the roster:

- `add { from, key, role, slot?, sig }` names a new password's admission key and its role, or, with
  `slot`, a security key's admin key (below). `from` must be an admin key.
- `role { from, key, role, hlc, sig }` changes a password's role, or makes a security key an admin or
  not. `from` must be an admin key.
- `drop { from, key, hlc, sig }` removes a password. `from` must be an admin key.
- `link { from, to, sig }`, a password change, carries the old key's role to the new key.

`role` and `drop` records apply in stamp order, ties broken by record id, and one that would leave
no admin, password or security key, is skipped. Two admins demoting each other at once leaves the earlier change standing and
one admin. The future-stamp guard (`isFutureStamp`) applies to these stamps as to the roster's.

A device named by `admit` records under more than one password's key takes the highest of their
roles. Only a password's own key can sign an `admit` under it, so a device can be raised only by
someone who knows a higher password.

### The first admin

Every device pins the **founding key**: the admission key of the vault's password at the moment a
second password is added. Until then the group has one password, so each device in it finds that
key itself, in its own `sync.admission`. A device that joins later gets it in the enrollment
bundle, as the erase key travels ([remote-erase.md](remote-erase.md)), and nothing that arrives by
sync replaces it. The founding key is an admin, its links carry that forward, and every other admin
comes from an `add` or `role` record that leads back to it.

A joiner trusts the founding key from the device that paired it, and pairing a device means typing
your own password into the device showing the code. So a child's device can plant a false founding
key only on a device whose owner typed their password into the child's device. A device that hears
a different founding key from a member keeps its own and says so in the sync log.

### Security keys as admins

A security key's admin key comes from the key's PRF, the secret Bramble already reads to unlock with
it ([security-keys.md](security-keys.md)), under a salt of its own:

    adminSalt = SHA-256("bramble/admin-prf/v1\n" + foundingKey)
    adminKey  = Ed25519(HKDF(PRF(credential, adminSalt), "bramble/admin-key/v1"))

- **The same on every device.** Only keys that travel ([security-key-sync.md](security-key-sync.md))
  can be admins: under `bramble.sh`, a roaming key, its secret read with the PIN. One credential
  answers on every device, and the salt comes from the pinned founding key, so every device derives
  the same admin key and the salt never changes.
- **One salt for every admin key.** PRF output differs per credential, so one salt still gives each
  key its own admin key, and one prompt can ask for it from whichever admin key is plugged in. The
  device derives the public half and finds the admin record that names it.
- **Apart from unlocking.** Unlocking reads the key's PRF under its slot's salt; only an admin action
  reads it under `adminSalt`. Our app never derives the admin key at unlock.
- **Making a key an admin** takes an admin action plus a touch of that key, with its PIN, to derive
  its public half. The `add` names it, with `slot` pointing at the key's `unlockKey:<slotId>` record
  so the list can show its name.
- **Removing the key** from the vault drops its admin role, and is an admin action while it is one.
- **Lost key.** Another admin removes it. With no admin left who can sign, the emergency code makes
  one (below). The app nudges a family to keep two admins.

Admin keys need `securityKeySync` on, since a key that doesn't travel answers on one device only.

### What devices refuse

Once a vault has a second password, an updated device drops:

- A device removal signed by neither an admin key, nor the key the removed device was admitted
  under (removing your own device), nor the removed device itself (Stop syncing this device). Roster
  tombstones gain `by` and `sig`, and a signed copy beats an unsigned one at the same stamp.
- An `add`, `role` or `drop` not signed by an admin key.
- A changed password slot (`password.slot:<id>`) unless a `link` from that slot's current key names
  the new one, and a `null` slot unless an admin's `drop` names it. Slots ride synced settings, so
  without this any member could replace an admin's slot and the admin's password would stop opening
  the vault on every device.
- A security key's removal ([security-key-sync.md](security-key-sync.md)) unless it's signed by an
  admin or by the password that added the key, and only by an admin if the key is an admin. Key
  records gain the adding password's key.
- A group key rotation ([group-key-rotation.md](group-key-rotation.md)) not started by an admin, so
  nobody can rotate an admin out.
- A delete from a Can't delete password (below).

Older builds keep taking unsigned changes until they update, as with admission today. When one
passes such a change on, updated devices still drop it, because the missing signature travels with
it.

### The emergency code belongs to admins

The emergency code unlocks the vault and vouches for a new password ([remote-erase.md](remote-erase.md)),
so whoever holds it can reset an admin's password and become the admin. Settings shows the code
only to an admin, and making a new one is an admin action.

It is also the way back when no admin can sign: every admin password forgotten, every admin key
lost. The code derives one more key under its own label, pinned on each device as the erase key is,
and that key may sign a `role` record making any password or security key an admin.

## Can't delete

Every build signs its deletes from the release that brings this, in every vault, so a vault already
has signed history when it gets a second password.

- **A delete carries `by` and `sig`.** `by` is the deleting device's roster id, and `sig` is its
  signing key over the delete's id, stamp and history (`id`, `hlc`, `vv`, `floor`). File deletions
  (`fileTombstones`, `fileCascades`) are signed the same way.
- **Deletes stay separate.** Today two deletes of one entry join into one tombstone
  (`mergeTombstones` in `vault-merge.ts`), which can't carry two signatures. A tombstone keeps each
  signed delete, and the tombstone a device acts on joins only the deletes it accepted.
- **A device checks each delete.** It verifies `sig` against the device's `sigKey`, finds the
  password that admitted the device, and drops the delete if that password is Can't delete, or if
  the delete is unsigned once the vault has a second password. The entry stays on every updated
  device. The deleting device shows it gone until the entry's next edit reaches it.
- **Move to another vault** is a delete in the vault it leaves, so it's refused too.

Edits aren't signed, and a Can't delete password can edit. A modified app could overwrite an entry
with nothing, so Earlier versions keeps what every edit replaced (below), and nothing is lost.

## Recently deleted and Earlier versions

On every vault, family or not.

- When a delete removes an entry from this device, whether made here or merged in, the device
  keeps the last sealed version it held: **Recently deleted**.
- When an edit or a conflict choice ([sync-conflicts.md](sync-conflicts.md)) replaces the version
  this device held, it keeps the replaced one: **Earlier versions**, shown on the entry.
- Both live on this device only, in a per-vault store beside the quarantine store
  ([sync-vault-pinning-and-quarantine.md](sync-vault-pinning-and-quarantine.md), Task 3), with the
  time the change reached this device. The time is this device's, so a change stamped in the past
  can't make anything expire sooner.
- Kept 30 days, sealed as it arrived; nothing is decrypted to keep it. A key rotation re-seals it
  with the rest of the vault, and deleting the vault deletes it.
- A deleted entry's files keep their records already (a delete only marks them, `fileCascades`), and
  their blobs are kept the same 30 days, so a restore shows them again (`shownFiles`).
- Restore writes the kept version back as a new version whose history includes what replaced it
  (`heldVersions` in `vault-merge.ts` already returns the tombstone and siblings), so `survivors`
  keeps it in every merge and it reaches the other devices as an ordinary edit. Anyone can restore.
- Delete forever clears it on every device with a `purge` record, carried with the admission
  records. On a family vault an admin signs it; on a one-password vault it's a confirm, unsigned.
  Once a vault has a second password, devices drop unsigned purges.

Entries are a few KB, so 30 days of edits costs little. Files are records of their own that point at
their entry ([file-attachments.md](file-attachments.md)), so an edit copies no file data.

## The mailbox

Nothing here needs the mailbox, since devices check every signature themselves. The mailbox gets
removals and records to devices that are rarely open at the same time, which is why there's a 5 GB
size ([mailbox-service.md](mailbox-service.md), "Sizes").

## Rollout

1. **Recently deleted and Earlier versions,** on their own. Nothing changes on the wire.
2. **Read side,** with multiple-passwords.md's read side: every build signs its deletes, keeps
   signed deletes apart, learns the role records and pins the founding key. Nothing is refused yet.
3. **Write side:** roles appear, and devices start refusing in vaults with a second password.
   Admin security keys appear where `securityKeySync` is on.

## Not doing

- **Signed edits,** so a Can't delete password couldn't edit, or members who can only read. A
  signature would have to cover the sealed entry, which recording a use rewrites without a new stamp
  (`touch`), and combined edits are written by no device (`MERGE_WRITER_PREFIX` in `causal.ts`).
  Earlier versions keeps what an edit replaced, so nothing is lost without it.
- **Hiding entries from a password.** Anyone with the vault key reads everything. What one person
  shouldn't see goes in a vault only their password opens.
- **Signing with the security key's own WebAuthn signature.** It would keep the signing key in the
  hardware, but it buys little: a touch on a modified app still signs the one record that app asks
  for, and "make Robin an admin" is one record. A security key slot keeps no public key (only
  `credentialId` and its salt, [vault-format.md](vault-format.md)), so every admin key would be
  registered again, and each app builds the signed data its own way. A key from the PRF works like a
  password's.

## Open for the review

- Trusting the founding key at pairing, and what a device does when two members name different ones.
- Stamps on `add` as well as `role` and `drop`, and re-adding a dropped password as a new key.
- Record caps: a device with no key keeps four records per device and four links. `role` and
  `purge` records come on top, so check the caps against a family of eight.
- Keeping signed deletes apart against the merge's laws (commutative, associative, idempotent) and
  older builds that join them.
- One `adminSalt` for every admin key: check one prompt reads it from whichever key answers on each
  backend (browsers, authenticator-rs, Windows, AuthenticationServices, yubikit).
