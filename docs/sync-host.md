# One sync host in core

The desktop app (`clients/desktop/src/sync/{roster,transport,keys,bus}.ts`) and the mobile app
(`clients/mobile/src/sync/sync-manager.ts`) each carry the code that runs a vault's sync once it is
in a group: which vault syncs, the roster session and its serialised merges, the enrollment host,
the device's keys, the status bus, and the reset. The two are near-identical and have drifted. The
CLI (`docs/cli.md`) needs the same host, so it moves into core once and each app wires it to its
own adapters, rather than the CLI becoming a fourth copy (the extension's background is a different
shape and stays as it is).

Enrollment's UI half is already plain: `createSyncEnrollment` (`sync/sync-enrollment.ts`), which
`useSyncEnrollment` wraps. The key-at-rest record format the CLI needs is core's
`sync/sync-key-seal.ts` ([sync-keys-at-rest.md](sync-keys-at-rest.md)).

## What moves, what stays

Core already has the sessions and the rules (`startRosterSync`, `startBlobSync`, `startEnroll`,
`withSyncGroupLock`, `applyRemotePayload`, `createInProcessMailbox`, the admission store). What
moves is the glue the two apps repeat:

- which vault syncs (`active-vault`), and the group stored for it;
- the clock and the entries store, pinned to one vault for a session's life (issue #27);
- start, restart, stop and retarget, with the generation that stops a merge from a session since
  left from writing, and the one chain every merge runs on;
- the refused versions per vault, the "last synced" stamp, `mailboxVaultDeps`;
- the status and event bus with its 50-line history;
- the enrollment host's state (the invite, the approval waiting, the join);
- the rules for this device's keys (never made while the device is in a group: an error, not a new
  identity), and the reset.

Stays in each app: the desktop's browser link (`link-peers.ts`, `link-blob.ts`, the link invite
branch, `publishSyncIdentity`), its blob mover, the mobile's native-or-WASM sync crypto and the move
of its old plaintext keypair, the mailbox's tick and wake-up wiring, and every store of keys.

## The adapters

A host is made with what the platform provides:

- `storage`: the metadata store (`StorageAdapter`);
- `crypto`: `isLocked`, `exportVek`;
- `syncCrypto()`: the sync primitives (a static object on desktop and in the CLI, resolved per call on
  mobile, where an old native plugin may lack `roster_verify` and an unverified roster is the
  answer);
- `keys`: this device's Noise and signing keypairs for a vault. Desktop and mobile keep one pair for
  every vault in the OS key store (core gives them the shared rules over a get/set/remove store);
  the CLI keeps a pair per vault, sealed under its VEK, in the agent's metadata;
- `slotMarks`, and `files` (absent in the CLI, which keeps no attachments: no blob session);
- `onVaultState` (lock and unlock) and `notifyExternalChange` from the app's vault session;
- desktop's extras: more peer sources and blob sources beside the relay's (the link), a hook on a
  peer authenticated, and on the roster changing here.

## Where the two had drifted, and what the host does

- Two starts in quick succession: desktop shares the one under way; mobile ran both and orphaned
  the first. The host shares it (desktop's, the newer, commit 4c98aa34a).
- An app that opens onto a vault already unlocked: desktop starts sync (its key outlives the
  window); mobile only listened for unlocks. The host checks once at start, as the mailbox does.
- The error for a key that can't be read: "can't be read", as mobile and the extension say.
- A secure-store read that fails: the store adapter decides (desktop's throws on a value that isn't
  JSON; mobile's plugin reports errors as absent); the host's rule that a device in a group never
  makes a new key stands either way.
- The reset: desktop's order (stop, settings, keys), the adapter deciding whether a failed delete
  stops it; mobile's adapter keeps clearing its old flat records.
- Sessions: one relay session; the desktop adds its link session through the extras.

## Bugs found in both, fixed in the host (each its own commit, with a test)

1. A stop (lock, vault switch) while a start is still under way leaves the new sessions running: they
   are stored before the generation check, every merge is then dropped, and the next unlock starts
   nothing because sessions exist. The host stops sessions a torn-down start made, and an unlock
   that came during that start starts again once it is done. **Fixed.**
2. Desktop: when the link session fails to start, the relay session already started is never
   stored, so nothing stops it; and a relay that fails to start costs the link session. The host
   starts each session on its own and keeps those that started; with no relay, files go over the
   link only. **Fixed.**
3. A lock while an invite's handshake is starting: desktop leaves the new session where a later lock
   can't close it; mobile marks the invite waiting only after. The host gives each invite and join
   a ticket that a close, a full stop or the next enrollment moves on, and stops a session that
   arrives for one since moved on (a join's too). **Fixed.**
4. Desktop: a full stop, a reset or a join leaves the `link-paired` listener running, so a browser
   linking later would still be sent the vault. The wait is the host's now (`InviteLink`), and those
   end it. **Fixed.**
5. The "last synced" throttle is one value across vaults, so a vault switched to within 30 seconds
   of another's sync isn't stamped; the host keeps one per vault. **Fixed.**

## Order

1. The host in core, from the desktop's code (the newer side, and its 1,700 lines of tests pin the
   behaviour). **Done:** `sync/host/{bus,roster-host,enrollment-host,device-keys}.ts`; the
   desktop's `sync/{bus,keys,roster,transport}.ts` are its wiring, with the same exports, and its
   tests run unchanged against core's code (one mock now targets `@core/sync/apply-remote`, where
   the host imports the merge from).
2. The bug fixes above, one commit each. **Done.**
3. Mobile onto the host; its tests of key rules stay with its store adapter. **Done:**
   `sync-manager.ts` is its wiring, with the same exports, and its tests run against core's code
   (the same mock moved as the desktop's). Mobile gains what the desktop had (one start shared,
   sync started for a vault already unlocked) and the fixes above. The host takes its sync crypto
   as a function, resolved when needed, and both apps now say a key "can't be read".
4. The CLI: its key store, `pair`, `sync`, `devices`.
