# Family permissions

Status: design, not built (2026-12-18). Builds on [multiple-passwords.md](multiple-passwords.md),
which isn't built either. The admin part decides who may remove whom, so it joins that doc's
admission review before any code.

A family vault has a password per person. This adds two things on top. A password can be an
**admin**, and only an admin can remove a person, someone else's device or another admin. A
password can also be set so its holder **can't delete** entries. Every vault also gets **Recently
deleted**, which keeps a deleted entry for 30 days on every device, so nothing a child deletes, with
our app or a modified one, is lost.

This reverses "no roles" in multiple-passwords.md (decided 2026-12-18).

## What can be enforced

Every device holds the vault key, so a device can always read every entry, change its own copy and
leave the group. Nothing stops that. What can be enforced is what the other devices accept. A change
that needs an admin carries a signature from an admin password's key, and a device drops a change
whose signature doesn't check out, the way it drops a device no admission record names today
([p2p-sync-revocation-hardening.md](p2p-sync-revocation-hardening.md), "Group admission key").

The admin key comes from the admin's password and is never stored, so a device where that password
was never typed can't sign as the admin. Every device holds every password's slot, though, so a
member can guess an admin's password offline and then act as the admin. Making a password an admin
holds it to a stronger strength check than the other roles.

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
do everything but the admin actions below. Can't delete is a Member without Delete, bulk delete and
Move to another vault.

Admin actions ask for the admin's password each time, also on a device unlocked with Face ID or a
security key:

- Add or remove a password, or change its role
- Remove a device that isn't your own
- Delete forever from Recently deleted
- Show the emergency code or make a new one

Anyone can change their own password, add their own devices and remove their own devices.

A vault with one password works as it does now: no roles, nothing signed, and removing a device
asks for nothing new. Recently deleted is the one change it sees.

## Who is an admin

### The records

Roles ride on the admission records from multiple-passwords.md, merged by union in the roster:

- `add { from, key, role, sig }` names a new password's admission key and its role. `from` must be
  an admin key.
- `role { from, key, role, hlc, sig }` changes a password's role. `from` must be an admin key.
- `drop { from, key, hlc, sig }` removes a password. `from` must be an admin key.
- `link { from, to, sig }`, a password change, carries the old key's role to the new key.

`role` and `drop` records apply in stamp order, ties broken by record id, and one that would leave
no admin is skipped. Two admins demoting each other at once leaves the earlier change standing and
one admin. The future-stamp guard (`isFutureStamp`) applies to these stamps as to the roster's.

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

### What devices refuse

Once a vault has a second password, an updated device drops:

- A device removal signed by neither an admin key, nor the key the removed device was admitted
  under (removing your own device), nor the removed device itself (Stop syncing this device). Roster
  tombstones gain `by` and `sig`, and a signed copy beats an unsigned one at the same stamp.
- An `add`, `role` or `drop` not signed by an admin key.
- A group key rotation ([group-key-rotation.md](group-key-rotation.md)) not started by an admin, so
  nobody can rotate an admin out.

Older builds keep taking unsigned removals until they update, as with admission today. When one
passes such a removal on, updated devices still drop it, because the missing signature travels
with it.

### The emergency code belongs to admins

The emergency code unlocks the vault and vouches for a new password ([remote-erase.md](remote-erase.md)),
so whoever holds it can reset an admin's password and become the admin. Settings shows the code
only to an admin, and making a new one is an admin action.

## Can't delete

The app hides Delete, bulk delete and Move to another vault from a Can't delete password. That's
all the enforcement there is: a modified app can still delete. Recently deleted covers it, since
what a modified app deletes stays on every other device.

Edits aren't covered. The password changelog ([password-changelog.md](password-changelog.md)) keeps
the old password when our app changes one, but a modified app can overwrite an entry and its
changelog. Backups cover that.

## Recently deleted

On every vault, family or not.

- When a delete removes an entry from this device, whether made here or merged in from another
  device, the device keeps the last sealed version it held. So does a conflict choice that drops a
  version ([sync-conflicts.md](sync-conflicts.md)).
- Kept on this device only, in a per-vault store beside the quarantine store
  ([sync-vault-pinning-and-quarantine.md](sync-vault-pinning-and-quarantine.md), Task 3), with the
  time the delete reached this device. The time is this device's, so a delete stamped in the past
  can't make it expire sooner.
- Kept 30 days, sealed as it arrived; nothing is decrypted to keep it. A key rotation re-seals it
  with the rest of the vault, and deleting the vault deletes it.
- Files the entry held stay for the same 30 days: the cascade that removes them waits.
- Restore writes the kept version back as a new version whose history includes the delete
  (`heldVersions` in `vault-merge.ts` already returns the tombstone), so `survivors` keeps it in
  every merge and it reaches the other devices as an ordinary edit. Anyone can restore.
- Delete forever clears it on every device with a `purge` record, carried with the admission
  records. On a family vault an admin signs it; on a one-password vault it's a confirm, unsigned.
  Once a vault has a second password, devices drop unsigned purges.

## The mailbox

Nothing here needs the mailbox, since devices check every signature themselves. The mailbox gets
removals and records to devices that are rarely open at the same time, which is why there's a 5 GB
size ([mailbox-service.md](mailbox-service.md), "Sizes").

## Rollout

Recently deleted first, on its own. It changes nothing on the wire, and it's what protects a family
from a modified app on a Can't delete password.

Roles follow multiple-passwords.md's two releases. The read side learns the records, pins the
founding key and refuses unsigned removals in vaults with two passwords. The write side shows
roles.

## Not doing

- **Signed entry writes**, so devices could refuse a Can't delete password's deletes, or members who
  can only read. Every write and delete would carry its author's signature through the merge, the
  combining of concurrent edits, and older builds that rewrite the payload. Recently deleted gets a
  family the same result, nothing lost, for a fraction of the work.
- **Hiding entries from a password.** Anyone with the vault key reads everything. What one person
  shouldn't see goes in a vault only their password opens.

## Open for the review

- Trusting the founding key at pairing, and what a device does when two members name different ones.
- Stamps on `add` as well as `role` and `drop`, and re-adding a dropped password as a new key.
- Record caps: a device with no key keeps four records per device and four links. `role` and
  `purge` records come on top, so check the caps against a family of eight.
