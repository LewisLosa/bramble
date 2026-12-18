# Bramble design docs

High-level architecture and security design notes for the Bramble password
manager. These docs hold the reasoning that used to live in long code comments:
the "why" behind the crypto, the unlock flows, and the autofill behaviour. Code
comments point here instead of repeating it.

## Index

| Doc | Topic |
|-----|-------|
| [cryptography.md](cryptography.md) | The VEK / slot / KEK wrapping model, key derivation, verifier-based unlock, the password-change vs rotation tradeoff |
| [post-quantum.md](post-quantum.md) | Design: where X25519 alone guards a secret in transit, and the fixes: ML-KEM-768 seals the short code's full code, sync sessions take a PSK from the group key (KKpsk2), and rotation envelopes are hybrid or not sent |
| [vek-residency-hardening.md](vek-residency-hardening.md) | Plan: shrink where the in-memory VEK exists outside the Rust core (drop unused returns (built), MTE, a non-dumpable Linux app, native-only biometric gate (built), enrollment last) and why allocator hardening is declined |
| [auth-and-unlock.md](auth-and-unlock.md) | Unlock flows, the slot-policy invariant (always one primary method), verify-without-unlock, error sanitization |
| [security-keys.md](security-keys.md) | WebAuthn PRF / hmac-secret unlock, two-ceremony registration, one-prompt unlock across keys |
| [security-keys-desktop-firefox.md](security-keys-desktop-firefox.md) | Design: security-key unlock in Firefox and the desktop app (authenticator-rs on macOS and Linux, Windows' WebAuthn API), the YubiKey spike that proved it, and new keys always using their PIN so they keep unlocking |
| [security-key-sync.md](security-key-sync.md) | A security key added once unlocks on every device in the sync group, as a stamped record in the synced settings that each device writes into its own file, with Chrome moving to the `bramble.sh` rpID |
| [security-keys-mobile.md](security-keys-mobile.md) | Design: security-key unlock in the iOS app (AuthenticationServices, iOS 26.4+) and the Android app (yubikit-android over NFC and USB, no Play Services), and the device spikes that proved both |
| [totp.md](totp.md) | Stored authenticator keys: accepted input shapes and the "only digits reach the page" model |
| [totp-uri-handler.md](totp-uri-handler.md) | Appearing in iOS's and macOS's "Set Up Codes In" and Android's chooser by handling inbound `otpauth://` URIs (macOS planned), and why an arriving URI is both untrusted and a secret |
| [recovery-codes.md](recovery-codes.md) | High-entropy offline recovery codes (the UI's emergency code): format, entropy, normalization |
| [remote-erase.md](remote-erase.md) | Design: erasing a lost device with an order signed by a key from the emergency code, pinned per device, a reset that reaches every device, and the code vouching for a new master password |
| [sync-host.md](sync-host.md) | Design: the sync host the desktop and mobile apps each carried, moved into core for them and the CLI: what moves, the adapters, where the two had drifted and what the host does, the bugs found on the way |
| [sync-keys-at-rest.md](sync-keys-at-rest.md) | The extension's sync private keys sealed under the vault key: keys kept in memory during a join, the copy made when the vault key changes and when the old one goes, the keys of removed vaults, and what stays plain |
| [vault-key-rotation.md](vault-key-rotation.md) | Rotate secret: a new vault key that leaves the sync group (and the lost device) behind, attachment keys wrapped again, and pairing a device left behind again in place, keeping what it changed |
| [group-key-rotation.md](group-key-rotation.md) | Design: handing a rotated key to every remaining device over sync and the mailbox, sealed to each device, including offline ones |
| [vault-format.md](vault-format.md) | The VLT1 v2 on-disk binary layout and TLV slots |
| [password-changelog.md](password-changelog.md) | Superseded passwords kept on a login for propagation lag: the cap, who may write the field, and where it must not leak |
| [accept-risk.md](accept-risk.md) | Design: Accept risk on a weak, reused or breached login (#314), one login or a selection, tied to the password and warnings it was given for; the list of accepted logins is left to #378's dashboard |
| [open-vault-cache.md](open-vault-cache.md) | Design: the extension keeps a compressed decrypted copy of an unlocked vault in session storage, used only for the exact file it came from, so the popup stops decrypting the whole vault on every click |
| [custom-fields.md](custom-fields.md) | Custom field types (Text, Password, Link, Recovery codes, Login ID), their order, how a paste of codes is read, which links open, and how used codes sync |
| [autofill.md](autofill.md) | Index, matching, the fetch-on-pick fill model, corner prompt, password generation |
| [launch-and-fill.md](launch-and-fill.md) | Plan: opening a login's website from the extension fills that login once, in that tab, on a matching host (#141, #156) |
| [default-password-manager.md](default-password-manager.md) | Extension: switching the browser's own password saving and card autofill off (#135); the optional `privacy` permission as the stored choice |
| [field-detection.md](field-detection.md) | Page field detection heuristics and fixtures |
| [field-inventory.md](field-inventory.md) | Plan: collapse the repeated whole-page detector walks into one composed-preorder inventory per parse, without moving any detector result |
| [identities.md](identities.md) | Design: the Identity entry type (#175) and filling forms with it: slots, sections, the gate, fitting each value to its field, the public corpus that scores detection, and a guard release so older apps survive a new entry type |
| [storage.md](storage.md) | The chrome.storage.local vault backend, crash recovery, legacy FSA migration, durability |
| [encrypted-import.md](encrypted-import.md) | Encrypted imports: the `.bramble` portable vault, KDBX4 internals, Bitwarden encrypted-JSON handling, and the dedup every import shares |
| [firefox-import.md](firefox-import.md) | The Firefox CSV export: every value quoted, epoch-ms dates, the HTTP realm, and Firefox's own account row (its Sync key) left out |
| [credential-exchange.md](credential-exchange.md) | FIDO credential exchange (CXF/CXP) on iOS: the wire format, the OS handoff, and why Android is out |
| [passkey-import.md](passkey-import.md) | Importing passkeys from a file or an OS transfer: what is stored vs what arrives, and every reason one is skipped |
| [passkey-security-review.md](passkey-security-review.md) | Record: the 2026-11-01 adversarial review of the passkey provider and PRF, each finding's fix, and the decisions taken (including why iOS passkey identities skip the QuickType opt-in) |
| [passkey-prf.md](passkey-prf.md) | Plan: answer the WebAuthn PRF extension from Bramble's passkeys on every surface, and keep their PRF secrets through every import, export and credential exchange |
| [dashlane-import.md](dashlane-import.md) | The Dashlane CSV export: a zip of five CSVs known by header, a lone CSV from a Safari unzip, the columns that changed, identities and banks as notes |
| [lastpass-import.md](lastpass-import.md) | The LastPass CSV export format: two header variants, typed secure notes and their traps, note templates, and the Google signature collision |
| [msecure-import.md](msecure-import.md) | The mSecure 6 and 7 CSV export: no header row, each field read by its type number because labels are translated, three ways of writing a line break, cards by label |
| [onepassword-1pif-import.md](onepassword-1pif-import.md) | The 1Password 7 .1pif export: a folder read as data.1pif or zipped with its attachments, the Mac and Windows shapes, and items still in the 1Password 3 shape |
| [protonpass-import.md](protonpass-import.md) | The Proton Pass zip export: each website's autofill rule, Never websites kept out of autofill, and files named by a hash of their vault and file ids |
| [roboform-import.md](roboform-import.md) | The RoboForm CSV export format: what it leaves out (identities, cards), the spilled fields column, the escaped leading quote |
| [routing.md](routing.md) | Router guards, back navigation, pop-out handoff |
| [multiple-vaults.md](multiple-vaults.md) | Plan: parallel vaults on one device (local-id registry, one active vault at a time, active-vault-only sync, switching from the header, vault colours, moving and copying entries between vaults, keeping several vaults open (planned, #356)) |
| [multiple-passwords.md](multiple-passwords.md) | Design: several passwords for one vault, so a family shares a vault with a password each (synced password slots, one admission key per password, removal) |
| [family-permissions.md](family-permissions.md) | Design: admin passwords and security keys and can't-delete passwords on a family vault, enforced by devices checking signatures (an admin's key from a password or a security key's PRF, each device's own key on its deletes), and Recently deleted and Earlier versions keeping 30 days of deletes and edits on every device |
| [p2p-sync.md](p2p-sync.md) | Cross-device P2P sync: WebRTC transport, Nostr-subset relay, enrollment + roster-auth, the entry-level merge engine (HLC + tombstones) |
| [sync-rebroadcast.md](sync-rebroadcast.md) | Entry sync sends the vault when it changes plus a heartbeat, instead of every 4 s, because over TURN the resend is what would use up the free tier; resend on a failed merge, a 10-minute backstop, and counting the ICE guard's answers |
| [turn-credentials.md](turn-credentials.md) | Rationing the hosted TURN relay: why open-source clients can't be authenticated, the per-requester rate limit, short credentials, the free-tier ceiling and per-credential cap; signed requests and the self-hosted Node relay to come |
| [mailbox-service.md](mailbox-service.md) | Plan: store-and-forward sync for devices that are never online together; a server that holds sealed changes and files only until every device has them, self-hosted or paid for with a Mullvad-style account number, and the payment wall that keeps a card or crypto payment unlinkable to a mailbox |
| [mailbox-app-store.md](mailbox-app-store.md) | Design: an auto-renewing App Store subscription for the hosted mailbox in the iOS app, with the app creating the account number first, StoreKit carrying a random token instead of it, and billing crediting from the app, Apple's notifications and a daily catch-up |
| [sync-conflicts.md](sync-conflicts.md) | Plan: stop losing concurrent edits to one entry. Phase A keeps every concurrent version as version-vector siblings and shows the conflict; Phase B merges field groups inside the crypto core, falling back to a Phase A conflict when both sides changed the same group |
| [p2p-sync-testing.md](p2p-sync-testing.md) | Exercising device sync locally with two browser profiles + the relay |
| [short-pairing-code.md](short-pairing-code.md) | Design: a 16-digit code typed on the new device instead of carrying the full one, which it fetches over a CPace-checked, relay-only session so the short code can't be cracked offline; a self-hosted relay rides along in plain text |
| [pairing-hardening.md](pairing-hardening.md) | Follow-up to GHSA-x4f5: what a recheck confirmed, the joiner key held back until the inviter's checks out, the corrected pairing copy, what the emoji link replaced, and the advisory corrections |
| [sync-vault-pinning-and-quarantine.md](sync-vault-pinning-and-quarantine.md) | Plan: pin extension sync to one vault, silently quarantine entries a vault can't decrypt, refuse foreign entries at merge, calm unlock errors |
| [attachment-metadata-scrubbing.md](attachment-metadata-scrubbing.md) | Plan: Security → Attachments → "Scrub metadata" (synced, on by default): one Rust scrubber run beside the sealer on every target, per-format keep lists (EXIF, XMP, document properties, movie location), verify-or-keep-original, and a throwaway Worker for hostile-file parsing in the extension |
| [file-attachments.md](file-attachments.md) | Plan: files in a vault (entry attachments + standalone Files items); why the bytes cannot ride the entries payload, the immutable content-addressed blob store, per-file FEK + STREAM chunked AEAD, and the WebRTC-only transfer (direct or TURN, never forwarded by the signalling relay) |
| [notes-markdown.md](notes-markdown.md) | Markdown in every notes field: our own small parser and renderer (no HTML, no images, http(s)/mailto links only), the toolbar editor, and the rules that keep secrets in a note readable as typed |
| [cloud-storage-backups.md](cloud-storage-backups.md) | Planned scheduled encrypted backups: why the provider need not be zero-knowledge, and targeting S3 + WebDAV to cover Nextcloud/self-host and the privacy providers; desktop folder target and iOS iCloud folder; Google Drive on Bramble's Desktop-type OAuth client, or the user's own |
| [synced-settings.md](synced-settings.md) | Plan: a third `PrefScope` (`"synced"`) so a setting crosses devices by one word in the scope table; the stamped map it rides in, why absent must mean "no opinion", and why a locked-readable pref can never be synced |
| [email-aliases.md](email-aliases.md) | Plan: per-site email aliases from Addy.io, SimpleLogin and Fastmail (Forward Email deferred, paid-only), why plain `fetch` reaches them from every platform while Firefox Relay and DuckDuckGo cannot be, and why an alias suggestion cannot be pre-generated the way a password is , and a catch-all-domain provider that needs no account and makes the address locally |
| [firefox-port.md](firefox-port.md) | Firefox MV3 port feasibility and the filesystem-sync gap P2P sync fills |
| [mobile-port.md](mobile-port.md) | Capacitor mobile port feasibility; native autofill + biometric-unlock constraints |
| [ios-generate-save-insert.md](ios-generate-save-insert.md) | iOS AutoFill beyond filling (#357): passwords made to a site's rules, saving and updating logins (sealed to the vault while it is locked), and Insert on any text field |
| [screen-capture-blocking.md](screen-capture-blocking.md) | Keeping Bramble out of screenshots, recording and screen-reading assistants: on by default, a 10-minute pause, and what each OS can and can't do (FLAG_SECURE, the iOS layer redaction, WDA_EXCLUDEFROMCAPTURE, macOS's ScreenCaptureKit gap) |
| [fdroid.md](fdroid.md) | Getting the Android app on F-Droid with our own signature: the recipe, reproducible signing, the scanner, and reopening the merge request |
| [mobile-update-notice.md](mobile-update-notice.md) | The mobile apps' once-a-day version check: the vault-list card, App Store vs GitHub APK, and the Settings switch |
| [whats-new.md](whats-new.md) | The card after an update: the per-target notes file that is also the GitHub release summary, when it shows, and the vault list's one-card-per-open rule |
| [support-ask.md](support-ask.md) | The every-two-weeks donation card: its schedule, its place among the vault list's cards, and why iOS doesn't ask |
| [desktop-port.md](desktop-port.md) | Plan: Tauri 2 desktop app; the spotlight mini app, browser IPC over native messaging, auto-type, SSH agent |
| [ssh-agent.md](ssh-agent.md) | Plan: the desktop app as an SSH agent for the vault's SSH keys; a Hosts list on each key turned into an ssh config so each server sees only its key, no prompt while unlocked, the unlock screen when locked, one allow per server for `ssh -A`, and edits that keep fields an older app doesn't know |
| [cli.md](cli.md) | Design: `bramble`, a standalone command-line app; the TypeScript core run by QuickJS inside a Rust binary, an agent that holds the unlocked vault, relay-only sync, and signed releases of its own |
| [desktop-link-onboarding.md](desktop-link-onboarding.md) | Plan: link the desktop app from the setup screen and end with one vault (combine or keep separate); one emoji check and no code, all over the local link; each browser vault pairs with one desktop vault; security review |
| [windows-release-checklist.md](windows-release-checklist.md) | What CI and a scripted install already cover on Windows, and the human checklist for a release: SmartScreen, tray, autostart, browser pairing, updater, both uninstall answers |
| [desktop-biometric-unlock.md](desktop-biometric-unlock.md) | Plan: Touch ID and Windows Hello unlock in the desktop app; the key stays in Rust, the macOS keychain gate and its signing requirement, Windows Hello key derivation, and on Linux a session-only fprintd fingerprint that keeps the key in memory while locked |
| [macos-credential-provider.md](macos-credential-provider.md) | Plan: an AutoFill credential provider extension in the macOS app, for Safari and native-app fill of passwords, codes and passkeys; iterations by user capability, the verified Tauri packaging seam, and the blocker: Chrome and Firefox route passkeys through the system sheet, so Bramble must never hold or answer the extension's own `bramble.sh` unlock key; one copy per vault for several vaults (designed) |
| [windows-passkey-provider.md](windows-passkey-provider.md) | Plan: the Windows desktop app as a Windows 11 passkey manager (plugin API, passkeys only); identity from a sparse package signed through Azure, so NSIS and the updater stay (unsigned as a tested fallback), a sidecar COM server that brokers to the app, which signs; observed on Windows 11 ARM64 in Edge and Chrome |
| [release-signing.md](release-signing.md) | Chrome Web Store packaging + signing |
| [ci-releases.md](ci-releases.md) | Plan: move every build and signature to GitHub Actions, what it costs in trust, and the phases to get there |
| [reproducible-builds.md](reproducible-builds.md) | Rebuilding a release from its tag and getting the published bytes: which targets do, why the build runs as x86_64 Linux, and the daily check against the stores |
| [hosted-service-transparency.md](hosted-service-transparency.md) | The hosted mailbox and relay deploy only through CI; an hourly public check rebuilds each live commit, compares it with what Cloudflare serves, looks for anything else that sees its requests, and reads the audit log for changes made another way; what that still leaves to trust |
| [update-transparency.md](update-transparency.md) | Desktop updates install only if logged in public Sigsum logs: the targeted-update threat, the proof check, the monitor, and the keys |
| [website-split.md](website-split.md) | Design: the marketing pages move to a private repo while the help center, account page, legal pages and app endpoints stay here, with a router Worker on bramble.sh keeping every URL as it is |
| [apt-releases.md](apt-releases.md) | The Linux package channels end to end: the APT repository for Debian/Ubuntu and the RPM repository for dnf and zypper, R2 behind apt.bramble.sh, the container build, signing the indexes, and every failure hit getting there |
| [display-accessibility.md](display-accessibility.md) | Plan: following the OS text size, contrast, bold text, motion and transparency settings on every surface, plus a Text size setting in Bramble; why text scales through the root with spacing pinned, the layout rules the spike found, and each platform's source |
| [themes.md](themes.md) | Color palettes per vault (#48): the shareable JSON format, how a vault's palette syncs, applies and yields to Increase contrast, the WCAG AA pairs every built-in palette must pass, and how the Catppuccin flavors map |
| [entry-icons.md](entry-icons.md) | Design: site icons on entries (#98): a built-in pack, an opt-in fetch straight from the site with no proxy, and picking one yourself; icons stored on the entry so they sync, and never cause a conflict |
| [i18n.md](i18n.md) | Localization across core/iOS/Android/fastlane: Lingui macros, the LLM translation pipeline, commands, and CI/release gates |
| [store-reviews.md](store-reviews.md) | The review ask: the one object holding every threshold, why iOS gets the OS prompt and no card while the browser gets a card and no API, and what to check before shipping a change |

## Vocabulary

- **VEK** (Vault Encryption Key): the single random 32-byte key that everything
  in the vault ultimately encrypts under. Generated once at vault creation,
  never derived from a password.
- **KEK** (Key Encryption Key): a per-slot key that wraps a copy of the VEK.
  Derived differently per unlock method (Argon2id from a password, HKDF from a
  security key's secret).
- **DEK** (Data Encryption Key): a per-entry random key that encrypts one
  entry's plaintext. Wrapped under the VEK.
- **Slot**: one unlock method stored in the vault header (password, security
  key, or recovery code). Each slot wraps its own copy of the VEK.
- **Primary unlock method**: a master password or a security key. A recovery
  code is a backup, never a primary.
