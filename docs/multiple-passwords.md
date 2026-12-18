# Several passwords for one vault

Status: design, not built (2026-11-30). The admission part needs a security review before any code.
Roles (admin, can't delete) are designed in [family-permissions.md](family-permissions.md)
(2026-12-18).

A vault that more than one password opens. Each person who shares a vault types their own
password, on any device that holds it. This is how Bramble does families: no accounts and no
invitations by email. A shared vault is just a vault with a password per person.

It also fixes a gap for people who share nothing. Today a vault's master password is a slot each
device mints for itself ([p2p-sync.md](p2p-sync.md), "Slots"), so changing it on one device leaves
the others on the old one until it is changed there too (`othersOnOldPassword`). Once passwords
sync, a change reaches every device.

## What people see

The unlock screen does not change: any of the vault's passwords opens it.

Settings, where the master password section is today, lists the passwords once there is more
than one:

```
 Passwords
   Sam                      Change
   Alex                     Change   Remove
   + Add a password
```

With one password the section looks as it does now, plus the "Add a password" row.

**Add a password** is done in person, on a device that has the vault open:

1. The new person types a name and a password (twice). The first time, the existing password is
   given a name too ("Your name").
2. The next screen is the pairing code for their device. On their phone: Add a vault, Join, and
   their own password.

A shared family tablet stops after step 1: everyone unlocks the same vault with their own password.

**Forgot a password:** anyone else removes it and adds a new one. The emergency code still works
as it does now.

**Remove:** takes that password off every device, and the devices that joined with it leave the
group (see [Removing](#removing)).

## How it works

### Password slots sync

A password slot is `slotId | salt | verifier | wrapIv | wrappedVek` ([vault-format.md](vault-format.md)).
It wraps the VEK, which every device in the group already holds, so handing a slot to a group
member gives away nothing the member lacks. What it does allow is guessing that password offline,
which [p2p-sync-revocation-hardening.md](p2p-sync-revocation-hardening.md) already accepts for
devices on different passwords (see [Trade-offs](#trade-offs)).

Each password rides the vault's synced settings ([synced-settings.md](synced-settings.md)), one key
per password:

```
password.slot:<slotIdB64> -> { name, salt, verifier, wrapIv, wrappedVek } | null
```

The synced-settings rules give this most of what it needs for free:

- Per-key stamps, so two people changing two passwords both win, and the later change to one
  password wins.
- `null` is a removal. Absence is "no opinion", so an older build that strips the map can't remove
  a password from anyone else.
- Values are validated on read. A malformed slot is ignored, never written into the vault file.
- A joining device receives every password in the enrollment bundle's payload, with no new wire
  field.

Each slot's value crosses sealed under the VEK, not as a plain setting. Synced settings cross direct
sync sessions under X25519 alone, both with older builds and until Phase 2 of
[post-quantum.md](post-quantum.md) ships, and older builds pass on keys they don't understand. A
plain slot would let a recording, broken later, be used to guess that password offline.

The vault file's header stays the source unlock reads, because it must be readable while locked.
After any change to the synced passwords (a local write or a merge), the device rewrites its
header's password slots to match: add the ones it lacks, drop the ones set to `null`. Security-key
slots and the recovery slot stay device-local, as now.

`MAX_SLOTS` is 16 and covers every kind, so passwords are capped at 8. That leaves room for
security keys and the recovery slot.

**The password a device has before this ships** is an unsynced slot with no name. It stays as it
is until someone adds a second password. At that point the device publishes its own slot under the
name typed for it. Other devices on that same password then hold two slots for one password (their
own and the published one, each with its own salt). At their next unlock, the typed password opens
one of them. The device tries it on the other (one more Argon2id run), and if both open, drops its
own slot. Nobody is asked anything.

### Unlocking with several passwords

Each slot has its own salt, so checking a password costs one Argon2id run per slot. Unlock tries
the slot this device last opened first (`vault.lastPasswordSlot:<vaultId>`, a slot id, device-local),
then the rest. A right password costs one run, as now. A wrong one costs one run per password, so
a family of four waits about four times as long to see "wrong password".

Rejected: one salt shared by every password slot. One run would check every password, for the user
and for an attacker alike, which hands an attacker an N-fold speedup across the family's passwords.

`findPasswordSlot` returns the first password slot. About a dozen callers assume one: unlock,
restore, `.bramble` export, enrollment's password check, password change, admission and the iOS
AutoFill mirror (`vault/provider-mirror.ts`). Each becomes "find the slot this password opens".

### Joining with your own password

Pairing proves the password with a PAKE: both sides type a password, and the exchange tells each
only whether they typed the same one ([p2p-sync-revocation-hardening.md](p2p-sync-revocation-hardening.md),
"Pairing proves the password"). That stays exactly as it is. What changes is which password the
inviter's side types:

- **Add a password** keeps the new password in memory for the invite it starts, so the code it
  shows pairs with that password. Nothing derived from it is stored for later.
- **Add a device** (an existing person adding their own laptop) asks for "your password" and
  accepts any of the vault's passwords. The joiner types the same one.

The joiner's guard against an older inviter (the inviter's password slot must open with the typed
password, `enroll-host.ts`) checks every password slot in the bundle, not just the first.

### Admission: one key per password

This is the part that can go wrong, and it gets its own review.

Today a device trusts one admission key, derived from the group's one master password, plus every
key reached through `link` records signed at password changes. Trust never only grows, so a leaked
old password stops admitting devices once the password moves on.

With several passwords the trusted set is one key per current password:

- **Add** publishes an `add { from, key, sig }` record: the new password's admission key, signed by
  a key the group already trusts. Every device adds it to its trusted set.
- **Change** publishes `link { from, to, sig }`, as today, for that one password.
- **Remove** publishes `drop { from, key, sig }`, signed by another trusted key. Every device takes
  that key out of its trusted set.
- A device's trusted set is computed from its own key through the records, the way links are
  today, with `drop` taking a key out. A dropped key's later records count for nothing.

The questions for the review:

- **Order.** An `add` and a `drop` for the same key, or two people dropping each other at once.
  The records need stamps or an order every device computes the same way, and "re-add after drop"
  has to be a new key (a new salt), never the old one coming back.
- **Who may drop whom.** Only an admin password may drop one
  ([family-permissions.md](family-permissions.md)). Before roles were designed, any password could
  drop any other.
- **The last password.** Can't be dropped. Pairing needs a password.
- **The four-record cap.** A device with no key yet keeps at most four records per device and four
  links. A family adds `add` and `drop` records on top, so the caps need checking against a family
  of eight.

### Removing

A `null` slot and a `drop` record travel together. Every device that syncs the change removes the
slot from its header and the key from its trusted set. Devices admitted only under that key fail the
admission gate and leave the roster on every device.

**This is not a key change.** The removed person's devices still hold the VEK and their copy of the
vault, as with removing a device today ([p2p-sync.md](p2p-sync.md), "VEK rotation is deferred").
Remote erase ([remote-erase.md](remote-erase.md)) and a "start fresh" vault (move everything into
a new vault, re-add everyone else) are the follow-ups. The confirm dialog says it plainly:

```
 Remove Alex's password?
 Alex's devices stop syncing.
 They could have saved what they saw.
```

### Changing

Changing a password re-wraps that password's slot under the new password and replaces its synced
value (same slot key, new stamp), and publishes a `link` for its admission key. Every device picks it
up. Today the card asks for the same change on each device; for any vault that has published its
passwords, that card goes away.

### The emergency code and Face ID

Unchanged. The emergency code is one per vault and reaches joiners as now. Face ID, Touch ID and
the Android fingerprint cache the VEK per device and per vault, so they work with any password.

## Trade-offs

- **The vault is as strong as its weakest password.** Someone holding a stolen device can attack
  whichever password is easiest. "Add a password" holds new passwords to the same strength check
  as creating a vault.
- **Every device holds every password's slot,** so one member can guess another's password offline
  (Argon2id, 64 MiB). That matters if the password is used somewhere else, and for an admin's
  password, which a member who guesses it can act as. The add screen says "Use a password only for
  this vault."
- **A wrong password is slower** by one Argon2id run per password.
- **Everyone sees everything** in a shared vault. What one person should not see goes in a vault
  that only that person's password opens.

## Rollout

Two releases, on every target. Mobile lags worst on updates, so the gap matters.

1. **Read side.** Every build understands synced password slots, several password slots in one
   header, and `add` / `drop` records. Nothing offers to add a password.
2. **Write side.** "Add a password" appears.

An older build in the group sees only the first password slot in its own header, so it opens with
that one only. It does not understand `add` records, so it refuses devices admitted under a newer
password's key. The fix is to update it, as with admission today.

## Not doing

- **Read-only members.** Anyone with the vault key can write. An honest read-only would need every
  device to check who signed each edit. Separate vaults cover it. A password that can't delete,
  checked by signed deletes, is designed in [family-permissions.md](family-permissions.md).
- **Accounts or email invites.** These need a server holding vaults, which Bramble doesn't run. A
  family admin doesn't: devices check an admin's signature themselves
  ([family-permissions.md](family-permissions.md)).
- **Linked vaults** (one password opening a second vault on the same device). Considered for the
  same problem and dropped: a password per person on the shared vault is simpler.
