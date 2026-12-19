# Desktop biometric unlock: Touch ID, Apple Watch, Windows Hello and fprintd

Plan for unlocking the desktop app with Touch ID or an Apple Watch on macOS, Windows Hello on
Windows and a fingerprint on Linux instead of the master password. Asked for repeatedly, most
recently in #180, which also covered the browser extension; that half shipped separately (the
extension's passkey unlock gained "Unlock on open"). The Apple Watch came with #291, for Macs
without a Touch ID keyboard.

Status: **built 2026-11-03; Windows Hello and Touch ID both work in the app.** Core flag and
labels, the desktop adapter, the Rust module, the macOS gate and the Windows Hello gate. On a
Windows 11 VM (unsigned cross-built installer, local account, PIN), the app armed the gate,
unlocked with it, prompted on open, did not prompt after the Lock button, and brought the Hello
dialog to the front. On a Mac, a build made by `scripts/build-macos.ts` (Developer ID, the
entitlement and the embedded profile; see docs/release-signing.md) armed the gate, unlocked with
one Touch ID sheet, and prompted once on open. An unsigned build reports the gate unavailable,
which a test pins. CI needs the `APPLE_PROVISIONING_PROFILE` secret before the next desktop
release. Nothing is released.

The Apple Watch (#291, 2026-11-29) is built but not tried on a device: the Mac it was written on has
Touch ID and no watch. Unit tests cover the labels, the policies and that macOS accepts every access
control; whether a watch opens each kind of item, and the silent upgrade of older items, need a Mac
with a watch.

Linux, a fingerprint through fprintd that holds the key only for the session, is built.
[Linux](#linux) says what was tried on a real reader and what was not.

## What already exists

Almost everything above the OS. Mobile's biometric unlock is built against one interface,
`BiometricUnlock` in `packages/core/src/adapters/biometric.ts`, and everything around it is shared
and platform-blind: the unlock button and its labels (`Auth.tsx`), the Settings section
(`BiometricSection.tsx`), "Unlock on open" (`auto-biometric.ts`), the passcode-fallback choice,
re-arming after an unlock, and tearing down a gate whose cached key no longer opens the vault
(`vault/biometric-unlock.ts`). `useVault` turns all of it on when `platform.biometric` is defined.

The desktop app does not define it (`clients/desktop/src/main.tsx`: "Touch ID / Windows Hello is
phase 1"). That is the whole gap: one native implementation per OS, and a few labels.

## The model

The same as mobile. Per vault, the VEK is cached on the device in a place the OS releases only
after Touch ID or Windows Hello. It is a convenience in front of the vault, not a slot in it:
nothing is added to the vault file, other devices know nothing about it, and the master password
keeps working. Losing the gate (new fingerprints, Windows Hello reset) costs a password unlock,
never the vault. Linux has no such place; see [Linux](#linux).

## The key stays in Rust

On desktop the VEK already lives in the Rust process (`src-tauri/src/crypto.rs`), so the gate can
read the key from the crypto session to arm itself and install it there on unlock, without the
key ever entering the webview. That is item 4 of
[vek-residency-hardening.md](vek-residency-hardening.md) ("native-only biometric gate"), and
desktop is where it is worth most: that doc ranks macOS and Linux first because they have real
swap and real core dumps.

Desktop was the first to work this way, behind a `holdsKeyNatively` flag on `BiometricUnlock`.
Mobile followed on 2026-12-10 and the flag is gone: no gate hands the key to JS.

## Native commands

A `biometric` module in `src-tauri`, one implementation per OS behind the same commands:

| Command | Does |
|---|---|
| `biometric_status` | Available, the modality (`touchId`, `windowsHello`), and whether a biometric is enrolled |
| `biometric_is_enabled(vault_id)` | Whether this vault has a cached key, without prompting |
| `biometric_enable(vault_id, allow_passcode)` | Reads the VEK from the session and caches it behind the gate |
| `biometric_unlock(vault_id, allow_passcode)` | Prompts, then installs the cached VEK into the session |
| `biometric_disable(vault_id)` | Deletes the cached key |

Errors reach JS as `{ code, message }` objects, so the codes the core already reads
(`cancelled`, `interrupted`, `invalidated`, `lockout`) work unchanged. A gate that cannot work on
this build (see signing below) reports itself unavailable, so the UI hides the feature rather
than offering a toggle that fails.

## macOS

The iOS design (`clients/mobile/ios/App/App/BiometricVault.swift`), in Rust:

- A generic-password item in the **data protection keychain**, one per vault, access group
  `BHGR3PP64J.app.bramble.desktop`, accessible only when the Mac is unlocked and only on this
  device.
- Access control fixed when the item is written, and named in the item's label so an unlock can
  pick the matching prompt without reading the item (a read can prompt):

  | Gate | Access control | Prompt (`LAPolicy`) |
  |---|---|---|
  | Touch ID or Apple Watch | `.biometryCurrentSet` or `.watch` | biometrics or watch (4) |
  | Apple Watch, on a Mac without Touch ID | `.watch` | watch (3) |
  | Passcode fallback on | `.userPresence` | device owner (2) |

  `.biometryCurrentSet` can only be written while Touch ID is set up, so arming tries the first
  gate and falls back to the watch alone only when Touch ID can't answer. With the lid closed on
  an enrolled Mac the first one is tried anyway, as KeePassXC does, so Touch ID comes back with the
  lid. A change to the enrolled fingers kills Touch ID's half: a Touch ID unlock then fails to read
  the item, which goes, surfacing as `invalidated`. `.userPresence` on macOS is Touch ID, a paired
  watch or the login password (Apple's `deviceOwnerAuthentication` docs), so that gate needed no
  change.
- Items written before the watch carry the plain label "Bramble vault key": Touch ID alone, or
  `.userPresence`, and the core's passcode setting picks the prompt as before. After one of them
  opens, it is re-armed with the gate the setting asks for, using the context that opened it with
  `interactionNotAllowed`, so it never prompts: a delete that would need UI fails and the old item
  stays. Should writing the new item then fail, the old access control is written back.
- Unlock evaluates an `LAContext` first, so cancel and lockout are told apart, then reads the item
  with that authenticated context, as iOS does. Without the password in the gate, the prompt's
  "Use Password…" could only end it, so it is hidden (an empty `localizedFallbackTitle`).
- Every other read must not prompt, and on macOS even an attribute read can (its generic "needs
  to authenticate to continue" sheet). The existence check passes a context with
  `interactionNotAllowed`, and "would have needed you" counts as present, as iOS's check does.
- Re-arming deletes the old item, and macOS guards that with Touch ID, so desktop declares
  arming not silent and the core never re-arms after an unlock. A passcode-fallback change
  re-arms from Settings, where a prompt is expected.
- Availability from `LAContext.canEvaluatePolicy`. **Decision:** offered only when Touch ID is
  enrolled or a paired watch can answer ("Use Apple Watch to unlock apps and your Mac"). With
  neither, the only gate would be the login password, which is mostly a weaker master password;
  iOS offers its passcode-only gate because a phone's passcode is the everyday unlock, which a Mac
  password typed at login is not. The watch is not that: macOS releases the item only after the
  unlocked watch on the user's wrist approves.
- A Touch ID lockout still counts as enrolled, as on iOS: macOS wants the login password first,
  after too many tries or on its own timer, and answers `canEvaluatePolicy` with -8. Reported as
  missing, Settings showed the switch off with "Set up Touch ID", which read as the setting turned
  off by itself. Offered, the unlock button says how to get out of it.
- The modality is what can answer now: `touchId`, `appleWatch`, or `touchIdOrWatch` when both can
  (and when neither, so the greyed-out switch names both ways to turn it on). With the lid closed,
  a MacBook reports the watch.
- The AutoFill extension reads the same labels to pick its prompt, and offers the gate only when
  that prompt can answer and Touch ID or the watch is there, as the app does.

Crates: `security-framework` (already in the tree through `keyring`) for the keychain and access
control, `objc2` messages for `LAContext`.

**Signing is a hard requirement.** The data protection keychain needs the app signed with a
`keychain-access-groups` entitlement and its provisioning profile embedded in the bundle.
`scripts/build-macos.ts` does both for a Developer ID signed build, and moves the browser-link
helper to `Contents/Helpers` so Tauri cannot sign the entitlement onto it; the details are in
[release-signing.md](release-signing.md). The same profile serves the macOS credential provider
([macos-credential-provider.md](macos-credential-provider.md)). An unsigned or dev build gets
`errSecMissingEntitlement` (-34018), which the module reads as "unavailable".

## Windows

Windows Hello's own key API, `Windows.Security.Credentials.KeyCredentialManager`, so the unlock is
bound to the Hello check cryptographically rather than trusting a yes/no answer:

- On enable, open (or create) a Hello key credential named per vault, and sign a fresh random
  challenge with it (this is the Hello prompt). The signature is handed to the core's
  `wrap_vek_webauthn` as if it were a security key's hmac-secret: the same HKDF, verifier and
  AES-GCM wrap, so this adds no crypto of its own. The challenge, slot id and wrapped VEK go in
  Credential Manager under the app's service, where the uninstaller's sweep finds them.
- On unlock, sign the same challenge again (prompt) and hand the signature to
  `unwrap_vek_webauthn`, which checks the verifier before loading the VEK. A verifier mismatch
  means the Hello key changed, reported as `invalidated`.
- **It relies on the signature being identical every time, and it is.** Checked 2026-11-03 on
  Windows 11 for Arm (VMware Fusion, virtual TPM) with a local account and a PIN: one 32-byte
  challenge signed twice, then again through a reopened key, gave the same 256-byte RSA
  signature all three times. The check was a PowerShell script against `KeyCredentialManager`,
  not the app. Hello also works for a local account, not only a Microsoft one.
- Every signature prompts, except one made right after the key is created, which rides on the
  creation prompt. So arming costs one prompt (new key or existing), and so does each unlock.
- Hello always accepts its PIN, so there is no passcode-fallback choice to offer: the capability
  is off on Windows and the Settings row hides. The label is "Windows Hello".
- A reset or removed Hello key fails to open, which surfaces as `invalidated`.
- Windows opens the Hello dialog without the foreground, so even from the app it sat minimised
  and flashing in the taskbar, and `KeyCredentialManager` takes no owner window. The fix, as in
  KeePassXC: once a request starts, find the dialog by its window class
  (`Credential Dialog Xaml Host`) and raise it, which Bramble may do because it is the foreground
  app when it asks. Confirmed in the app on the Windows VM: the dialog now comes forward. Any
  program can make a window with that class name, so only one whose program is
  `CredentialUIBroker.exe` in the system directory is raised (the owner a Windows 11 VM reported
  for the real dialog); others are passed over.

Crate: `windows` (already in the tree at 0.62) with the `Foundation`, `Security_Credentials`,
`Security_Cryptography` and `Storage_Streams` features.

## Linux

**Decision (2026-12-10):** a fingerprint through fprintd that holds the key only for the session,
with the trade-off spelled out in Settings. Built in `biometric_linux.rs`.

Tried on NixOS (dwl, Wayland) with a Synaptics reader: after an idle auto-lock the unlock screen
shows "Touch the fingerprint reader" and an enrolled finger opens the vault. After the Lock button,
a screen lock or an app restart, only the master password does. Three wrong fingers wipe the key.
Not tried: sleep (that machine does not suspend), GNOME, KDE and the Flatpak.

There is no hardware-backed equivalent. fprintd only answers whether a finger matched, and Secret
Service and the kernel keyring hand their secrets to any program running as the user, so nothing
is stored. The VEK stays in the app's memory while the vault is locked, and the fingerprint only
decides when it goes back into the session. That is weaker than macOS and Windows, where a locked
vault's key is not in the app at all.

- **fprintd directly**, on the system bus through zbus (already in the tree), fingerprint only.
  polkit was the other way, and is not used: it needs an action file installed as root, which an
  AppImage or a Flatpak can't ship, and it accepts the login password too, which is mostly a
  weaker master password (the macOS decision above).
- **Offered only when fprintd and logind both answer**, since the wipes on screen lock and before
  sleep come from logind. A Flatpak needs both names in its permissions, or the switch hides.
- **Session only.** After every start, the master password opens the vault. Nothing goes to disk,
  Secret Service or the kernel keyring.
- **Kept through an idle auto-lock only.** With the switch on, the inactivity auto-lock moves the
  VEK from the slot into a cache in the desktop process, in `mlock`ed memory of its own: it sits
  idle while locked, so it would otherwise be a swap candidate. The process is non-dumpable
  ([vek-residency-hardening.md](vek-residency-hardening.md), item 3), which keeps other non-root
  processes out.
- **Every other lock wipes it:** the Lock button, the screen locking, another user taking the
  screen, sleep, a failed-scan limit and a time cap. For sleep, a logind delay inhibitor holds
  suspend until `PrepareForSleep` has wiped the cache, so it never reaches a hibernation image.
  Without that inhibitor (no reader at start, or logind refuses it) no key is kept.
- **Unlock** claims the default device and verifies any enrolled finger. Only `verify-match` from
  the current owner of `net.reactivated.Fprint`, on the device the app claimed and while its own
  verify runs, counts, since the system bus lets any process send the app a signal. A scan runs
  only while the app's window has focus, so the reader stays free for the lock screen and sudo. If
  the reader is busy, missing, or has no finger enrolled, the master password is the way in.
- **Core.** The Settings switch can't follow `isEnabled`, which is false after every start: it
  needs a stored preference, while `isEnabled` keeps telling the unlock screen whether a key is
  cached. The passcode-fallback row hides, as for Windows Hello, and `BiometryType` gains a
  fingerprint label.
- **Copy.** The Settings row says in one short line that the key stays in memory while locked, and
  that a restart needs the master password.

As built, three details differ from the list above:

- **Arming lives in memory.** Rust cannot tell which vault a password unlock opened, so the core
  arms the gate again after every password unlock while the stored switch is on. The cache keeps
  a key at an idle lock only if it hashes to the armed one.
- **The unlock screen listens instead of asking.** While the window has focus, the screen runs a
  scan beside the password field with no time limit, and starts another after a miss. Focus loss
  ends the scan. "Unlock on open" is hidden, since a scan is already running whenever it could
  fire.
- **Limits.** Three failed scans and 8 hours after the idle lock wipe the key, and so does a clock
  set back.

## Core and UI changes

- `BiometryType` gains `"windowsHello"`, with its own label where Touch ID has one.
- The desktop flags enable `biometricPasscodeFallback` on macOS only.
- `clients/desktop/src/adapters/biometric.ts` maps the commands to the interface and is wired
  into `main.tsx`.
- Later: the spotlight panel's locked-vault prompt (desktop-port.md) offers Touch ID too.

## Order

1. Core flag and labels, the desktop adapter, and the Rust module's command surface with the
   macOS implementation. Testable end to end only on a signed build.
2. Windows Hello, tested on a real Windows machine: first that two signatures over one challenge
   match, then the prompt's placement over the app window.
3. The spotlight prompt.
4. Linux, after item 3 of vek-residency-hardening.md, tested with a real fingerprint reader. Built.

Paired extension unlock through the desktop ("Deferred: extension unlock delegation" in
desktop-port.md) builds on this, but also needs desktop sync first.
