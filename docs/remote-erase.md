# Erasing a lost device

Status: design, not built (2026-11-29).

Removing a device from sync stops it syncing, but the vault stays on it, encrypted
([p2p-sync.md](p2p-sync.md), "Revoke is not a remote wipe"). This design lets another device in the
group tell a lost one to delete its copy, and lets the same code vouch for a new master password.

## What it is for

An erase helps when the person holding the lost device doesn't know your master password. It takes
the vault off the device before the password leaks later, or before someone gets past a weaker
unlock (biometrics). If they already have the password, they can export everything before the order
arrives, and an erase doesn't help.

It deletes one device's local copy. The vault lives on in the group, so a mistaken erase costs one
device's copy, never your data.

## Who can send one

An order needs the **emergency code** (called the recovery code before 2026-11-29; see
[recovery-codes.md](recovery-codes.md)), typed on an unlocked device in the group.

The code derives two separate keys, each under its own label:

| | Recovery key | Erase key |
|---|---|---|
| Job | Unwraps the VEK from the recovery slot | Ed25519 key that signs erase orders |
| Kept on each device | The recovery slot | The public half, outside the encrypted vault |
| Derived | At unlock with the code | When the code is typed to send an order; the private half is never stored |

The code has 150 bits of entropy, so the erase key comes from HKDF alone, with no Argon2id. The
public half can be published without giving anyone an offline guess.

The master password is not part of the order. The sending device is already unlocked, the code is
the second secret, and checking "which password" would bring back the password-change tracking that
admission needed ([p2p-sync-revocation-hardening.md](p2p-sync-revocation-hardening.md)).

## Each device pins its erase key

A device stores the erase key's public half next to its recovery slot and accepts it from only two
places:

- **Pairing.** It arrives in the enrollment bundle with the recovery slot, which already travels
  there (`sync-enrollment.ts`, `enroll-host.ts`).
- **The code typed on this device:** at vault creation, at a reset, or when confirming another
  device's reset (below).

Nothing that arrives by sync can replace it. Someone with your master password and one of your
devices has nothing to swap, so an erase needs no waiting period. A delay window with a cancel was
considered and dropped.

## An order

- It names one device's id and keys.
- It never names the device sending it, so the group always keeps a copy.
- It travels with the roster (P2P and mailbox), and it also removes the device from the group.
- The lost device checks the signature against its pinned key without unlocking, then deletes its
  local copy.

## A reset reaches every device

Today a reset changes only the device it is done on. With erase, every device is asked to take the
new code:

1. The resetting device asks for the new code to be typed back once, so it is known to be saved.
2. It publishes a fingerprint of the new erase key in the roster. The fingerprint is a notice, not
   authority: it makes no device trust anything.
3. Every device whose pinned key doesn't match shows "Your emergency code was changed on another
   device. Enter the new one here." on the vault list and in **Settings → Security**, at every
   unlock until it's done. It never blocks using the vault.
4. The typed code must match the fingerprint (which catches typos). The device then replaces its
   recovery slot, pins the new erase key, and publishes that it is up to date.
5. The resetting device shows how many devices have the new code.

Typing the code on each device is also the proof that it was saved. A fake fingerprint only makes a
prompt nobody can complete; no code ever arrives by sync.

This also fixes recovery itself: the code on paper opens every device again after a reset.

## The code also vouches for a new password

Today, setting a new master password with the code leaves the other devices trusting the old one:
no link can be signed, because the old password is forgotten. A device added afterwards waits on
them until each one is moved to the new password by hand.

With the pinned erase key, the device that was reset signs the link from the old admission key to the
new one with the code's key instead. The other devices check it against their pinned key and accept
the new password, so a reset with the code works like a normal password change:

- New devices join right away. Nothing waits.
- Each other device shows "Your master password was changed on another device. Change it here too."
  as it does after any change. Its own unlock, including biometrics, keeps working until then.

The cost: someone holding the code and one of your devices can add a device of their own. With
those two they can already open the vault, so what they gain is future changes. The code alone, with
no device, still gets nothing.

## Costs

- Until a device confirms, the old code still opens it and still erases it. If the reset was because
  the old code leaked, that window matters, and the prompt should say so.
- A device lost before confirming can only be erased with the old code.
- A group with no emergency code (vaults made before codes existed) can't send orders until one is
  generated.
- It fails toward not erasing: a missing or wrong key means no erase, never lost data.

## Open questions

- Where the fingerprint and the "up to date" mark live in the roster. Older builds strip fields they
  don't know, and only an entry's owner can re-stamp it, so this likely belongs in a top-level list
  merged by union, like admission records.
- How each host receives an order while locked: the extension's service worker, mobile in the
  background, the desktop app closed to the tray.
- What "its local copy" covers on each host: the vault file, attachments, quarantine, keychain
  items, autofill and passkey provider stores, and the sync identity.
- How long an order is kept for a device that stays offline.

## Rejected

- **A delay before an erase or a key change, with a cancel.** The user didn't want one; pinning
  removes the reason for it.
- **A second password the user makes up.** Its public key would sit in the roster, so any member
  could guess a weak one offline, and it would be forgotten by the time it was needed.
- **Letting the master password replace the erase key.** Then anyone with the password could swap
  the key and erase.
- **Naming it "security code" or "vault code".** "Security code" is the card CVV label, in the app
  and everywhere else; "vault code" doesn't say what it's for.
