# VEK residency hardening (design note)

Status: **items 1 and 4 and item 3's `load_vek` built 2026-12-10, the rest planned** (scoped
2026-09-04). Ordered list of changes that shrink where and how long the in-memory VEK exists outside
the Rust core, with what each one costs. Assumes the reader knows the key hierarchy in
[cryptography.md](cryptography.md) and the enrollment flow in [p2p-sync.md](p2p-sync.md). This
supersedes the "Deferred hardening: VEK never in JS" paragraph in cryptography.md, which described
the goal without an inventory.

Platform facts are dated **September 2026**, item 3's **December 2026**; re-verify before acting
on them later.

## Why this list looks the way it does

The prompt was GrapheneOS's memory hardening. Most of it does not transfer, and saying why fixes
the scope:

- **hardened_malloc's layout defenses** (out-of-line metadata, guard slabs, randomized slots,
  quarantine, canaries) make heap corruption non-exploitable in C/C++. `core-rust` has no `unsafe`,
  and on the extension it runs in WASM linear memory, which has no page protection, no ASLR, and
  addresses starting at zero. There is no corruption bug to contain and no page to guard.
- **The process boundary they assume is absent on the extension.** Code running as the extension
  reads `WebAssembly.Memory.buffer` directly. No allocator changes that.

What does transfer is the *residency* half: keep the key in as few places as possible, for as
short a time as possible, and out of swap and dumps. Every item below is one of those.

## Where the VEK lives today (inventory)

The Rust core holds it in one place, `vek_slot()` in `packages/core-rust/src/lib.rs`: a static
`Mutex<Option<Zeroizing<[u8; 32]>>>`, so the bytes sit inline in the library's data segment and
are wiped on drop. KEKs, DEKs, file keys, decrypted plaintexts and AES key schedules are wiped too.
Every copy outside the core is a base64 **string**, and a string in JS, Swift or Java is immutable,
GC-copied, and cannot be wiped. The crossings that mint one:

| Crossing | Where | How often |
| --- | --- | --- |
| Enrollment, inviter | `sync-manager.ts` (mobile) and `sync/transport.ts` (desktop) call `exportVek()` explicitly and pass `vekB64` to `sendBundle`, which puts it in the bundle JSON | Every pairing |
| Enrollment, joiner | `receiveBundle` keeps `bundle.vek` for the whole vault rebuild: `loadThen` re-injects it before every wrap because the single global slot can be clobbered by a concurrent op | Every pairing |
| Extension session | `vek-store.ts` holds a `Map<vaultId, base64>` mirrored to `chrome.storage.session`; every VEK-scoped op ships the key to the offscreen scratch slot over `chrome.runtime` messaging | Every crypto op |

Facts checked:

- `chrome.storage.session` is never widened with `setAccessLevel`, so it stays
  trusted-contexts-only and content scripts cannot read it.
- No unlock hands a key to the UI on any platform: `unwrapVekPassword` returns a bool, and the
  biometric gate loads the key natively (item 4). `CryptoAdapter` has no call that returns the key.
- Every open extension page can still reach the key (measured 2026-12-10 in Chromium). It can read
  `chrome.storage.session`, it gets the key in `storage.session.onChanged` events, and it receives
  the background's messages to the offscreen document, key included. Keeping the key out of a reply
  to the UI therefore removes a copy. It does not protect the key from code running in a page.

**The bridge cannot carry bytes, on any platform.** `chrome.runtime` messaging is JSON. Capacitor
serializes plugin calls as JSON, `WKScriptMessageHandler` bodies are plist types, and Android's
`@JavascriptInterface` takes strings. So "pass a `Uint8Array` instead of a string" is not
available; the only achievable form is **the VEK does not cross at all**. Each item below removes
a crossing rather than changing its type.

## Update order

| # | Item | Scope | Effort | Removes |
| --- | --- | --- | --- | --- |
| 1 | Stop returning unused VEKs | **Built 2026-12-10.** `generateVek` / `rotateVek` resolve with nothing on every platform; the extension's `CRYPTO_EXPORT_VEK` is gone | done | Two crossings, no behaviour change |
| 2 | Android manifest hardening | `android:memtagMode="sync"`; decide `allowBackup` | ~1 hour + one device check | Nothing about residency; MTE coverage of native code |
| 3 | Non-dumpable Linux app | **Built.** `PR_SET_DUMPABLE=0` in the Tauri app on Linux, after one portal read over GTK's D-Bus connection; `load_vek` writes in place | ~half a day + a GNOME, KDE and Flatpak check | Same-user reads of the open VEK and core dumps on Linux; the stack copy `load_vek` left |
| 4 | Native-only biometric gate | **Built 2026-12-10.** The native plugins arm and open the OS-gated cache themselves; JS only triggers | done | The most frequent crossing (twice per iOS unlock) |
| 5 | Enrollment without a JS copy | Session-scoped VEK holder in Rust that adds the key to the bundle and takes it out again | ~3 to 5 days, not prototyped; same wire format | The last avoidable crossing |

Items 2 to 4 are independent of each other. Item 5 is a separate decision (see below) and is
deliberately last.

### 1. Stop returning unused VEKs

Built 2026-12-10. `useVault.tsx` creates and rotates without using the new key, so
`generateVek()` and `rotateVek()` return nothing:

- **Mobile and desktop.** The native plugins and the Tauri commands resolve with nothing; the
  native slot already holds the key. The core still returns it as a string, which Tauri wipes.
  Swift and Kotlin hold it for the length of one call.
- **Extension.** The offscreen still returns the key to the background, because `vek-store.ts` is
  the durable copy there. The background caches it and answers the page with `null`.
  `CRYPTO_EXPORT_VEK` had no callers and is removed, so `exportVek` became optional on `CryptoAdapter`,
  and item 4 removed it.

Built with it, the copies the core itself left behind. `packages/core-rust/verify.ts` scans the
WASM memory for the key after a lock and fails if it finds one:

- `unlock_with_vek`, `generate_vek` and `rotate_vek` wipe their decode and random buffers, and
  `load_vek` writes in place (from item 3).
- `aes` is built with its `zeroize` feature, so an AES key schedule, which contains the key, is
  wiped on drop. A compile-time check fails the build if the feature goes missing.

Left over: a password unlock leaves one copy of the key in the cipher library's stack space until
a later crypto call overwrites it, and wasm-bindgen frees the string `generate_vek` and
`rotate_vek` return without wiping it.

### 2. Android manifest hardening

`compileSdk` is 36 and `memtagMode` is present in the android-35/36 platform attrs, so
`android:memtagMode="sync"` on `<application>` compiles today and is inert on hardware without
MTE. It covers the app's own processes, including `:autofill`; the WebView renderer is a separate
system-spawned process and is unaffected. With zero `unsafe` in our Rust the payoff is bounded to
dependencies and whatever is C-compiled underneath, so treat it as cheap insurance, not a defense.
Confirming it engages needs a Pixel 8 or newer.

`allowBackup` is currently `true`. Flipping it is one line but a product decision: it also
disables device-to-device transfer of app data, so users rely on Bramble's own backup and sync,
which is arguably right for a password manager. Decide it in the same change.

### 3. Non-dumpable Linux app

Reshaped 2026-12-10 from "pin the slot page", which was `mlock` and `MADV_DONTDUMP` on
`vek_slot()` plus `PR_SET_DUMPABLE=0` in the Tauri app. Only the last is kept, so core-rust stays
free of `unsafe`:

- `PR_SET_DUMPABLE=0` at startup on Linux, through rustix's safe
  `process::set_dumpable_behavior` (rustix is already in the Linux tree through zbus, `process`
  feature included). Other non-root processes can then neither ptrace the app nor read
  `/proc/<pid>/mem` (Yama blocks both only where `ptrace_scope` is 1 or more), and the kernel
  writes no core dump for it. `execve` resets the flag, so the WebKit web process, which holds the
  decrypted entries the page shows, is not covered.
- **It shuts the app out of the desktop portal, except on connections the portal already knows.**
  xdg-desktop-portal identifies a caller by opening `/proc/<pid>/root`, which a non-dumpable
  process denies, and refuses rather than guess, but it remembers each D-Bus connection it has
  identified. Measured 2026-12-10 on Debian trixie (xdg-desktop-portal 1.20.3, GTK backend): a
  connection that made one call before the switch kept working after it, `FileChooser.OpenFile`
  included. A new connection, or a process that switched before its first call, got "Portal
  operation not allowed: Unable to open /proc/<pid>/root" on every call tried (`Settings`,
  `NetworkMonitor`, `FileChooser`). `SettingChanged` still arrived.
- **So the one read before the switch goes over GTK's connection.** Our own portal call is the
  text size (`display.rs`), asked for on each page load over a new zbus connection. Read it once
  at setup instead, through gio's shared session bus (`gio::bus_get_sync`; gio is already in the
  tree through Tauri), serve `display_settings` from that value, keep it current from
  `SettingChanged`, and go non-dumpable right after, in any case before the first unlock. In the
  Flatpak, GTK opens every file picker (attachments, imports, save dialogs) through the portal,
  from the app process and on that shared connection, so without this they stop opening. Native
  packages use GTK's own dialog unless `GTK_USE_PORTAL=1` is set.
- This leans on the portal's memory: if xdg-desktop-portal restarts while the app runs, the
  Flatpak's file pickers stop until the app restarts too. A later feature that needs a portal
  method (Wayland global shortcuts, say) uses the same connection or calls from another process.
  Check dark mode and the file pickers on GNOME and KDE, in the Flatpak as well.
- Built: `display.rs` reads the text size once over `gio::bus_get_sync` and `lib.rs` switches
  right after. On NixOS (dwl, xdg-desktop-portal 1.22.1 with the GTK and wlr backends) the app's
  `/proc/<pid>/mem` is closed to the same user, the shared connection still answers the portal and
  a new one does not, and the attachment and import pickers open. GNOME, KDE and the Flatpak are
  not checked.
- Built 2026-12-10: `load_vek` writes the key straight into the slot (`Option::insert`, then copy)
  instead of moving a stack `Zeroizing` in. A move leaves the source bytes behind, unwiped.

Dropped:

- `MADV_DONTDUMP`: once the process is non-dumpable there is no core dump to keep the page out
  of. It also needed a page-aligned address, which the slot's is not.
- `mlock`: the slot's page is read on every crypto op while the vault is open and holds zeros once
  it is locked, so it is a poor swap candidate. Pinning it would mean the first `unsafe` in
  core-rust (rustix's `mlock` is `unsafe` too) or exporting the slot's address to the desktop
  crate. macOS encrypts swap, iOS has no swap file, and Android swaps to zram. A hibernation image
  takes locked pages too.

### 4. Native-only biometric gate

Built 2026-12-10. `BiometricUnlock` carries no key: `enable(vaultId, allowPasscode)` stores the open
session's key behind the gate, and `unlock(vaultId, allowPasscode)` prompts, loads the key into the
session and resolves with nothing.

- **iOS and Android.** `BiometricVault.swift` and `BiometricVaultPlugin.java` call the uniffi
  `exportVek` and `unlockWithVek` themselves.
- **Desktop** already worked this way ([desktop-biometric-unlock.md](desktop-biometric-unlock.md)).
  The `holdsKeyNatively` flag that told it apart from mobile is gone.
- **The key is read first**, before the old gate is deleted and before Android's prompt. A locked
  vault then keeps the gate it has, and a lock or a vault switch under the prompt can't change which
  key is stored. The cost is that on Android the key sits in a Java byte array while the prompt is
  up, as it did before.
- **A lock can land between the native unlock and the entries loading** (leaving the app right after
  Face ID). `biometricUnlockFlow` took any failed load for a stale key and turned the gate off; it
  now checks whether the vault is locked first, and leaves the gate alone if it is.
- **At rest, nothing changed.** Both plugins still store the base64 string's UTF-8 bytes, so gates
  armed by an older build keep working.

Residual: a Swift or Java `String` inside the app process for the length of one call, no longer a
copy in the WebView process's heap. uniffi `bytes` (`Data` / `ByteArray`) would not fix that: the
app can wipe its own array, but the generated converters and Rust's own `Vec<u8>` leave copies it
can't reach. A `String` argument does become Rust's own buffer without another copy, so
`unlock_with_vek` wipes that one.

### 5. Enrollment without a JS copy (separate decision)

The bundle is JSON with the key as one of its fields, encrypted in Rust. No protocol change is
needed to keep that field out of JS: Rust adds it just before encrypting and takes it out just after
decrypting, and the bytes on the wire stay the same. So old and new devices keep pairing, and each
app can move on its own. (Corrected 2026-12-10: this used to call for a frame of its own and a
coordinated release.)

On the inviter, the key has to be captured in Rust when the invite starts, because another vault can
be loaded by the time the bundle goes out. The larger cost is the **joiner**. `receiveBundle` holds `bundle.vek` in JS for the entire vault rebuild and
re-injects it through `loadThen` before every wrap, because the single global slot can be
clobbered between ops. Removing that copy needs:

- a session-scoped Rust object that holds the group VEK privately and exposes
  `wrap_vek_password` / `encrypt_with_vek` on itself, replacing `wasmSlotCrypto`;
- an encrypt that takes the bundle without the key and adds it, and a decrypt that moves the key
  into the holder and returns the bundle without it;
- that surface on every binding: wasm-bindgen, uniffi + Swift + Kotlin + `native-crypto.ts`, and
  the Tauri commands + `sync-crypto.ts`;
- `enroll-host.ts` on both sides, and pairing tests across iOS, Android, Chrome, Firefox and
  desktop, against released builds too.

It buys little: while two devices pair, JS on both sides also holds the master password and every
entry. Until it is built, this is the known remaining crossing.

## Not scheduled (considered, with the reason)

- **Zero-on-free global allocator in `core-rust`.** The most literal hardened_malloc borrow that
  works in WASM: a `#[global_allocator]` that wipes in `dealloc` would catch every temporary the
  targeted `Zeroizing` misses (base64 reallocs, wasm-bindgen's copy of the password argument), and
  WASM linear memory never shrinks, so freed pages stay readable. One file, small perf cost.
  Parked only because it is orthogonal to the crossings above; worth doing on its own.
- **Absolute session ceiling.** The GrapheneOS lesson that matters most is reboot-to-BFU: evict
  the key rather than fortify its home. Auto-lock is idle-reset with a `Never` option and no
  ceiling. A wall-clock cap independent of activity, and on mobile a lock that ends the
  `:autofill` process rather than dropping a reference, is a product/UX change and is tracked
  separately from this list.

## What remains after all five

- **Extension per-op shipping.** `chrome.runtime` is JSON and the per-vault design injects the key
  into the offscreen scratch slot on every op on purpose (the multi-vault race fix in
  [multiple-vaults.md](multiple-vaults.md)). This is the platform floor for a browser extension;
  lock policy bounds it, not storage location.
- **Transient native strings** inside the app process (item 4 residual).
