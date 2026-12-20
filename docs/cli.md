# Command-line app

Design for `bramble`, a command-line Bramble that works on its own: no desktop app, no browser,
no GUI. Issues #114 and #390.

Status: being built. Phases 1 (the runtime), 2 (the local vault) and 3 (sync) are done; phases at
the foot, each lands on main when its checks pass.

## Why

People asked for a Bramble they can use from a terminal and from scripts: read a password or a
code in a shell, fill a config file, run on a server with no desktop. The earlier idea on #114, a
thin client that asks the desktop app for every secret, is dropped: the CLI is a full Bramble
device of its own, so it works where the desktop app isn't installed.

## Goals

- A standalone binary, `bramble`, for macOS, Linux and Windows.
- Its own device in a sync group: create a vault, or pair with an existing one, and stay in sync.
- Read and write the vault from the terminal and from scripts: list, search, get a field, a 2FA
  code, add, edit, delete, generate, import, export. Output for people and `--json` for scripts.
- Signed on every platform, released on its own schedule, later in Homebrew, apt, dnf and Nix.
- Reproducible: anyone can rebuild a release from its tag and get the bytes we published, signatures
  aside, as for the other apps (docs/reproducible-builds.md).
- The same vault format, merge rules and crypto as every other app, from the same code.

## Non-goals (v1)

- Passkeys, autofill, security keys, biometrics, cloud backups, key rotation.
- Attachments: they move peer to peer over WebRTC, which the CLI doesn't have (see Sync).
- A second copy of a vault on a machine that has the desktop app: the CLI shares the desktop's
  files instead (Sharing the desktop app's vaults).
- Syncing while locked. Merging needs the vault key, and the device keys that authenticate to the
  group are sealed under it.

## Anti-goals

- A second implementation of the vault format or the merge rules. Every device must merge
  identically (`COMBINE_RULES_VERSION`); a port that drifts can damage vaults.
- A CLI that is easier to read secrets out of than the other apps.

## Approaches

| | For | Against |
|---|---|---|
| Port the core to Rust (#390) | Small native binary | ~16,200 lines of vault, sync and mailbox code and ~32,500 lines of tests to mirror; two copies of the merge rules until every app moves |
| The TypeScript core in a Node 26 single binary | Most tested engine; least new code | ~140 MB; the single-binary feature is still marked experimental; no Intel Mac; Node needs Apple's JIT exception; any npm code in the bundle has full file and network access |
| **The TypeScript core inside a Rust binary, run by QuickJS (chosen)** | Likely under 10 MB; Rust owns the process, so JavaScript can only do what the host allows; the vault key stays in Rust; full Apple hardening; a path to move pieces into Rust (#390) one at a time | We write and maintain the web platform layer; QuickJS is far less tested than V8; slower (fine for everyday use) |

Deno was dropped because its runtime is being wound down (deno.com/blog/cloudflare, October
2026); Bun because one company owns it, the same risk.

Checked before choosing: all 204 tests in 12 core sync files (merge, combine, causal history,
HLC, settings merge, two-device) pass inside QuickJS-ng 0.18 with no changes. A bare QuickJS
process uses about 10 MB of memory against Node's 44 MB.

## Layout

Same seams as the desktop app: core's adapter interfaces, implemented in TypeScript, calling Rust
commands through one `invoke`.

```
clients/cli/
  package.json          @vault/platform-cli: the TypeScript half, bundled into one file
  vite.config.ts        bundles src/main.ts (and core) into dist/bramble-cli.js
  src/
    main.ts             entry inside QuickJS: web layer first, then the request handler
    host.ts             the typed bridge to Rust: invoke() and the primitives below
    web/                the web platform core expects (TextEncoder, crypto, URL, timers, ...)
    adapters/           core's seams: storage, crypto, http, ... (as clients/desktop/src/adapters)
    session/            the headless vault session: open, unlock, lock, commit
    commands/           one module per command, pure over a session
    sync/               roster sync and pairing, through the shared sync host
  src-rust/             the `bramble` binary (crate bramble-cli)
    src/main.rs         argument parsing, then client or agent
    src/engine/         rquickjs: runtime, limits, the bundle, the host primitives
    src/commands/       what invoke() reaches: storage, crypto, sync crypto, net
    src/agent/          the background process: socket, peer checks, idle lock, hardening
    src/client/         prompts, talking to the agent, printing
packages/vault-store/   vault files and meta.json on disk, shared with the desktop app
```

The desktop's filesystem layer (vault files, `.bak` snapshots, quarantine, `meta.json`, owner-only
permissions, atomic writes) moved into `packages/vault-store` with its tests; the desktop reads it
through its old name, `storage::ops`.

## The runtime

- rquickjs (MIT, binds QuickJS-NG) on a single-threaded tokio runtime. One runtime, one context.
- The TypeScript bundle is compiled into the binary. Core is bundled in, as for every other app.
- `invoke(command, args, bytes?)` returns a promise; Rust runs the command and resolves it. Bytes
  travel as `Uint8Array`, never as JSON number arrays.
- Rust primitives, each small and unit-tested in Rust: UTF-8 encode and decode, random bytes,
  SHA-256/384/512, HMAC, HKDF, AES-GCM (raw keys only), URL parsing, sleep and cancel, logging.
- The web layer (`src/web/`) builds the globals core uses from those primitives: `TextEncoder`,
  `TextDecoder`, `crypto.getRandomValues`, `crypto.randomUUID`, `crypto.subtle` (only `digest`,
  `importKey("raw")`, `sign`/`verify` for HMAC, `deriveBits` for HKDF, `encrypt`/`decrypt` for
  AES-GCM; anything else throws `NotSupportedError`), `URL`, `URLSearchParams`, timers,
  `EventTarget`, `AbortController`, `WebSocket` and `fetch` (phase 3).
- No `Intl`. Core uses it only for display (dates, sizes, country names); the CLI formats those
  itself. `localeCompare` falls back to code-point order, which only affects sorting for display;
  the merge code folds tags without the locale.
- Limits: a memory cap and a stack cap on the runtime. Later, the bundle is compiled to bytecode
  at build time so the context can run without the `Eval` built-in.
- An unhandled rejection is logged only if nothing handles it once the jobs queued meanwhile have
  run, as a browser decides; QuickJS reports it at the moment of rejection.
- Measured on an M-series Mac, release build: the binary is 2.6 MB (0.9 MB compressed); unlocking
  takes about 85 ms; `bramble selftest` (create, save, lock, a wrong password, unlock, read back)
  about 0.3 s, most of its 77 MB peak being Argon2's 64 MiB.

## Processes

- `bramble` is a client. It parses arguments, asks questions on the terminal and prints; it never
  touches the data dir. Every command goes to a background agent over a socket, which starts on
  first use. One process owning the files means no two writers and no cross-process locks; a lock
  file in the data dir stops a second agent from starting.
- The agent holds the open vault (key in Rust), one at a time, runs sync while unlocked, and
  locks after an idle timeout (default 15 minutes, configurable). `bramble lock` locks at once. A
  locked agent exits once it has been idle for a few seconds, so a run of commands doesn't start
  one each time.
- An update replaces or moves the program file while its agent runs on with the old code. So a
  request names the program file that sent it (path, size, modification time), and an agent
  started from another one steps aside: it removes its socket, frees its lock and hangs up
  without taking the request, and the command's retry starts an agent from the new file. The
  vault that was open is locked by it, so the command asks for the master password. Two
  installs used in turn take over from each other the same way.
- The protocol is newline-delimited JSON. A request carries the command, its arguments and whether
  the client has a terminal. The agent answers with a result (data, plus the text to print), or
  with a question first: a command's code asks for the master password, a confirmation or an
  approval mid-way, and the client answers from the terminal. Without a terminal a question is an
  error that names the flag to pass instead (`--master-password`, `--yes`). `--json` prints the
  data instead of the text.
- The socket: `agent.sock` in the data dir, which is owner-only (0700, every file in it 0600); a
  named pipe limited to the user on Windows (phase 4: until then the CLI runs on macOS and Linux).
  The agent checks the caller's user id on every connection and logs which program asked (its
  executable and pid) to `agent.log`, by command name only, never the arguments.
- The idle lock defaults to 15 minutes and a locked agent exits after 10 seconds;
  `BRAMBLE_CLI_IDLE_LOCK_SECONDS` and `BRAMBLE_CLI_EXIT_AFTER_SECONDS` change them (scripts, tests).
  `config idle-lock` sets the idle lock (Config, below).
- Hardening in the agent: no core dumps; not dumpable on Linux (so other programs of the same user
  can't read its memory); no debugger attach on macOS; the vault key is wiped on lock.
- The agent starts with nothing open but `/dev/null` on its standard streams: the client marks
  every other descriptor it inherited close-on-exec before starting it. Otherwise a pipe that
  whatever ran the client leaked (a CI runner, `expect`) would stay open as long as the agent ran,
  and the program reading it would wait.
- What this does not stop: a program running as you can still ask the unlocked agent for a
  secret, or replace the `bramble` command. The idle lock and the record of callers narrow it.
  Later: an allow-list of programs that may ask.

## Non-interactive use

Every question has a flag, so scripts and servers never need a terminal:

- `--master-password <P>` on `init`, `unlock`, `pair` and any command that would unlock. Asked for
  by the user. An argument is visible to other users' `ps` on most systems and lands in shell
  history, so the same value is also taken from standard input (`--master-password-stdin`) or the
  `BRAMBLE_MASTER_PASSWORD` environment variable, which only the same user can read.
- `--yes` for confirmations (`rm`, `vault remove`).
- `--json` for output a script can read (Output, below).
- `--name` for the vault name on `init`, `--device-name` for how this device appears to the others.
- Inviting a device has no flag to skip the symbol comparison (Pairing, below).

## Pairing

The CLI is usually the new device: a server or a laptop joining a vault a phone or a browser
already has. The device that has the vault shows a code; the CLI takes it.

```
bramble pair 4821-0937-5562-1847 [@ relay.example.org] [--master-password P] [--device-name N]
```

- The 16-digit short code is the CPace courier (docs/short-pairing-code.md): it fetches the full
  code over a channel CPace has checked. A pasted full code works too, though the CLI doesn't
  mention it. Then enrollment runs as in the apps: the pinned inviter key, the master-password
  exchange, the symbols, Approve.
- The symbols (SAS). In the apps the joining device only shows them (`onSas` in
  `sync/transport/enroll-host.ts`); the device that has the vault shows the same ones and asks
  for Approve (`approve`). The terminal is the joining side, so it prints and waits; nothing is
  typed:

  ```
  Check that your other device shows these, then approve there:

    🐶 Dog   🌵 Cactus   🍄 Mushroom   🚀 Rocket   🐙 Octopus   🌷 Flower   🐢 Turtle
    Or the digits: 4821 0937 5562

  Waiting for approval...
  ```

  Names beside the symbols, the apps' own (`sas-emoji-names.tsx`, in the terminal's language), so
  they can be read out and a terminal font without emoji still works. The digits are the same
  bits, for a terminal that can't draw the symbols and a device on an older version. This works over SSH and with every answer given as a flag, because the comparison
  and the approval happen on the other device, the one the vault leaves.
- Inviting from the CLI (`bramble pair --invite`) is the other side: it prints the short code
  (the full code only if the relay couldn't open the short code's room; after five wrong tries the
  invite ends), and when a device arrives prints the symbols and that device's name and asks
  `Do these match the other device? [y/N]`. No flag skips this: the comparison is what stops a
  relay in the middle, so inviting needs a terminal.

## Vaults

```
bramble vault create [--name N] [--master-password P] [--backup-file F]   also: bramble init
bramble vaults                                                         also: bramble vault
bramble vault remove <vault> [--yes]                                   also: vault rm
bramble select <vault>                                 the vault later commands use
bramble unlock [vault] [--master-password P]           the selected vault when none is named
```

- `vault create` makes a vault as the apps do: a password slot and an emergency-code slot,
  registered in `vault.registry`. It prints the emergency code once (and in `--json`), to write
  down. The new vault is selected and left unlocked.
- `--backup-file` creates it from a backup instead, as the apps' Restore screen does
  (`backup/restore.ts`: `readPickedBackup`, `checkBackupPassword`, `commitRestore`): a plain vault
  file or an archive, opened with the master password it had when it was backed up. Attachments in
  an archive are counted but not kept in v1 (the CLI has no attachment store); the vault still
  lists them.
- The agent reads only the file named on that command: the client sends the absolute path, the
  agent grants it for that one request, as the desktop's path grants do. JavaScript gets no other
  file access.
- `vault remove` matches the apps' removal from the unlock screen: no master password, since
  nothing is open, but the vault's name typed to confirm (or `--yes`). It removes the vault from
  this device only; other devices keep it. An open vault is locked first. Not in the desktop
  app's folder (Sharing the desktop app's vaults, below).
- `<vault>` is a number, an id, a name (any case) or the start of a unique name. `--vault <vault>`
  picks one for a single command without changing the selection.
- The number is the one `bramble vaults` shows (`bramble select 2`): the registry's `number`, the N of
  "Vault N", given when the vault is added and kept. Removing vault 2 leaves 1 and 3, so a number
  a script already uses never moves to another vault. A name made only of digits is reached by its
  id or its number.

```
$ bramble vaults
  1  Personal
* 3  Family     unlocked
  4  Vault 4
```

- `*` is the selected vault: the one `select` chose, or the last one created or unlocked here
  (unlocking selects, even a vault already open). The CLI keeps it under its own key,
  `cli.selected-vault`, never the desktop's `active-vault`: in the desktop's folder that key is the
  vault the running app has open, and the app's sync, pairing and autofill follow it, so writing it
  from the CLI would point them at a vault the app isn't in. With nothing selected here, the CLI
  starts from the app's open vault (read only), else the only vault.

## Import and export

```
bramble import <file> [--from APP] [--file-password P] [--key-file F] [--include-similar]
bramble export <file> [--format bramble|kdbx] [--file-password P] [--force]
```

**Import** adds a file's entries to the vault in use, as the apps' Import screen does, through the
same core code (`packages/core/src/import`):

- From every app the Import screen reads: `bitwarden`, `1password`, `proton-pass`, `lastpass`,
  `dashlane`, `enpass`, `roboform`, `msecure`, `aliasvault`, `keepass` (a .kdbx), `keepass-xml`,
  `apple`, `google`, `firefox`, and `bramble` (a Bramble export or backup). The file comes first
  and `--from` names its app, which the file's name settles for .1pux, .1pif, .kdbx, .xml and
  .bramble. A .csv, .json or .zip could be several apps', so in a terminal a picker asks (then the
  tip shows the line with `--from`); a script gets an error listing the names. A file left out is
  asked for in a terminal, before the request goes, since the request must grant it.
- A KeePass or Bramble file's password: asked in a terminal, `--file-password` or
  `BRAMBLE_FILE_PASSWORD` otherwise. A KeePass key file: `--key-file`, granted with the database.
  The database is opened in Rust from its path (`fs_open_kdbx`), so it never crosses into
  JavaScript whole.
- Exact copies of entries already in the vault (or repeated in the file) are left out, counted.
  The same login in another app's shape is held back as the Import screen holds it back: a
  terminal is asked whether to add those too, a script adds them with `--include-similar`.
  Running the same import twice adds nothing the second time.
- What comes in is tagged `#imported-<day>-<time>` (#209), as the apps tag it, so
  `bramble search '#imported-2026-12-18'` finds it.
- Attachments are counted and left out: the CLI has no attachment store yet. KeePass attachments
  are dropped in Rust without being written anywhere (core-rust `open_kdbx4_entries`). The result
  says how many, and that the desktop app keeps them.
- Files are capped at 50 MB as in the apps, except a Bramble backup, which is read a piece at a
  time.

**Export** writes the vault in use to a file, as the apps' Export does:

- `--format bramble` (the default): a backup, the vault's sealed bytes under its master password,
  which any Bramble app restores and `bramble vault create --backup-file` makes a vault from.
- `--format kdbx` (the default for a .kdbx name): a KeePass database under a password chosen for
  the file, asked twice in a terminal or `--file-password`. The entries leave under a password of
  the holder's choosing, so the master password is asked again first, as the apps ask, unless the
  same command has just unlocked the vault with it.
- Only the file the command names is written: the client grants it for writing (`writes` in the
  request, beside the read `grants`), and the agent writes it beside the name and renames it into
  place once whole. The agent runs with an owner-only file mask, so the export and its temporary
  file are 0600 from the start.
- An existing file is replaced only with `--force`, or once a terminal says yes.
- A vault with attachments (one in the desktop app's folder) isn't exported from the CLI: the
  export would be missing them, and the apps' rule is a backup whole or not at all. The error says
  to export it from the desktop app.
- No plain-text export (CSV, JSON): the apps have none either.

## Config

```
bramble config                      every setting, its value and what it can be
bramble config idle-lock            one setting's value
bramble config idle-lock 30         change it
bramble config language de          the language bramble speaks; `auto` follows the terminal
```

`config <setting> <value>`, as `git config` reads, rather than `--set`: one shape for every
setting, and the one a script can't get wrong.

- `idle-lock`: how many minutes an unlocked vault stays open with nothing asked of it. Whole
  minutes from 1 to 1440, 15 by default. No "never": an agent holding the key until logout is a
  standing risk, and a day covers a working session.
- `language`: `auto` (the default, the terminal's language) or one the apps ship, by its code,
  the language alone (`pt` is `pt-BR`) or its own name (`Deutsch`). It wins over the terminal's; `--json` stays English.
- Kept in `meta.json` under the CLI's own keys (`cli.idleLockMinutes`, `cli.language`), so in the
  desktop app's folder they sit apart from the app's settings. The agent reads the idle lock
  afresh each time it sets its timer, so a change applies from the next command; the client reads
  the language itself, since `--help` and the menu are drawn before any agent runs. A value edited
  by hand to something the setting doesn't take is ignored. `BRAMBLE_CLI_IDLE_LOCK_SECONDS` still
  overrides the idle lock (tests, scripts).

## Output

- `--json` works on every command, actions included, and prints one object: `{"success": true}`
  plus what the command produced (`bramble init --json` gives the vault and its emergency code).
  A failure is `{"success": false, "error": "..."}` on standard output, with a non-zero exit code,
  so a script reads one stream either way.
- Without `--json`, text for people; errors on standard error.
- Short forms for the common commands: `ls` (list), `find` (search), `show` (get), `rm` (remove,
  also `delete`), `new` (add), `gen` (generate), `vault rm`. `ls` is only ever entries: the vaults
  are `bramble vaults` (or `bramble vault` on its own, as `git branch` lists branches), so the two
  are never mixed up.
- `ls` and `search` name the vault over what they list (`Work: 12 entries`) for a person at a
  terminal: on standard error, so `bramble ls | grep` gets only the entries, and not with
  `--json`, whose object carries the vault instead.

## Localization

Everything the CLI says to a person is translated, in the languages the apps ship
(`scripts/i18n/locales.mjs`). It mirrors the desktop app, which keeps the text its Rust draws (the
tray, the menu bar) apart from the Lingui catalogs its webview reads.

- **The language** is `bramble config language`'s when one is chosen ("Config"), else the
  terminal's: the first of `LC_ALL`, `LC_MESSAGES` and `LANG` that is set (`de_DE.UTF-8` reads as `de-DE`; `C` and `POSIX` as English), matched to a shipped
  language by core's `resolveLocale` rules ("pt" is Brazilian Portuguese, "es-419" Spanish).
  Windows has no such variables; it gets the system's language in phase 4.
- **What commands say** (results, questions, errors, the symbols' names) is in the TypeScript, as
  Lingui messages: `msg` descriptors, English inline as in core. They have a catalog of their own,
  `clients/cli/src/locales/<code>/messages.po`, beside core's in `lingui.config.ts`, so
  `pnpm i18n` extracts, translates and compiles both. Every language is in the bundle (15 to 30 KB
  each); a binary carries no files beside it.
- **Per request, not per agent.** The agent runs commands from several terminals at once (an
  invite waiting in one, `bramble ls` in another), so one global language would leak one
  terminal's into another. Each request carries its terminal's language; the command gets a
  Lingui instance for it (`ctx.i18n`). An error thrown where no command context reaches (the
  session, the vault list) carries its message as a descriptor (`CliError`), translated where
  the request answers. A message ambiguous alone ("Note", the entry type) carries a comment for
  the translator, `msg({ message, comment })`, which the model is given.
- **The same words as the apps.** Before the model translates the CLI's catalog, a message that
  core's catalog already translates takes that translation: "vault" stays "caja fuerte", and the
  symbols' names match the other device's screen word for word. The names move out of
  `SasDisplay` into `sas-emoji-names.tsx`, which both catalogs extract. The model is also handed
  core's translations of the shared terms ("Master-Passwort", "Tresor") for everything else.
- **What the Rust draws** (`--help`, the command menu, the picker's hints, the client's own
  errors) is in flat JSON, `src-rust/locales/<code>.json`, embedded with `include_str!` like the
  desktop's `i18n.rs`, the English being the key (as with Lingui). The English stays in the code,
  in the doc comments and the `tr`/`tr_with` calls (`en!` marks it in a `const`): `en.json` is
  written from them, and a test fails when it falls behind
  (`BRAMBLE_WRITE_LOCALES=1 cargo test --lib en_json` rewrites it). `scripts/i18n/cli-rust.mjs` translates
  the rest, as `pnpm i18n:native` does every other native surface, and `pnpm i18n:check` fails on
  a missing key.
- **Not translated:** `--json`, errors included, so a script reads the same words in any
  terminal; the agent's log; the hidden `selftest`; and clap's own errors ("unexpected argument")
  and tokens (`[OPTIONS]`, `[aliases: rm]`), which clap can't translate. Its headings ("Usage",
  "Options") and its `--help` and `--version` text are, through the help templates. Core's own
  English (an import provider's description, a KeePass error) shows as the apps show it.
- **Width.** Korean takes two terminal cells a character and Bengali's vowel signs none, so
  columns and the picker measure cells (`columns.ts`, `columns.rs`), not characters: a line that
  wrapped would throw the picker's redraw off.
- QuickJS has no `Intl`; Lingui needs it for plurals, so the web layer adds the two pieces it
  uses: `PluralRules` (cardinal, for the shipped languages) and `NumberFormat` (plain digits).

## Data

- With the desktop app installed, the CLI uses the desktop's folder and vaults: one copy of each
  vault per machine, edits in either app seen by the other, no pairing a computer with itself.
  Otherwise a folder of its own: `~/Library/Application Support/app.bramble.cli` on macOS,
  `$XDG_DATA_HOME/bramble-cli` on Linux, `%APPDATA%\Bramble CLI` on Windows. `BRAMBLE_CLI_HOME`
  overrides both (tests use this).
- The vault files are the same format as every app, through `packages/vault-store`.
- In its own folder, sync private keys are sealed under the vault key, as the extension does
  (`docs/sync-keys-at-rest.md`), so the CLI needs no OS keychain there. In the desktop's folder it
  is the desktop's device and uses the desktop's keys, in the OS credential store (see Sharing).

## Sharing the desktop app's vaults

Users with the desktop app expect `bramble ls` to show the vault they already use, so the CLI
shares the desktop's files rather than keeping a second copy. Two processes writing one vault need
a lock between them; without one, two saves in the same instant lose one of them, or one renames
the other's half-written temp file into place.

- **One writer at a time, across processes.** `packages/vault-store` takes an operating-system
  file lock on `vault-write.lock` in the data dir around every write, and core's
  `withVaultWriteLock` takes the same lock for the whole read-merge-write through the platform's
  `setProcessWriteLock` (`storage_hold_writes` / `storage_release_writes` on the desktop and in the
  CLI). Every thread of a process shares one hold: the desktop runs commands on its main thread,
  which a held section needs for its next write. The operating system releases the lock if its
  holder dies. Temp file names are unique to each process too. A test with two agents writing one
  vault at once loses entries without the lock and none with it.
- **Seeing the other app's changes.** `vault-store` notes each vault file as this process last
  read or wrote it; `changed_elsewhere` says when another process has replaced it since. The
  desktop asks when its window comes forward and reloads the open vault, as after a sync merge.
  The CLI asks before each command.
- **Only a desktop that takes the lock.** The desktop records `storage.sharedWrites` in its
  meta.json at startup. Until the CLI sees it, it keeps to its own folder, so a desktop from
  before the lock is never written under. Vaults already made in the CLI's own folder stay there.
- **Removing a vault is the app's.** In the desktop's folder `vault remove` is refused and says
  to remove it in the app. The app keeps things for a vault outside these files, which only its own
  removal clears: the Touch ID key, backup credentials in the system's credential store (plain
  text there, and unreachable once the vault's list of them is gone), the browser link and
  AutoFill's copy. And a running app with the vault open writes its file back on the next save or
  sync merge, outside the registry. The desktop's folder is the usual place, or any folder with the
  app's `storage.sharedWrites` mark (`BRAMBLE_CLI_HOME` pointed at it).
- **One device, one sync at a time.** In the desktop's folder the two apps are one device in each
  vault's group: one device id, one group record, one mailbox state. Either may sync, never both
  at once, since two sessions as one device would number its mailbox messages twice. Whichever
  syncs holds `sync.lock` in the data dir (`vault-store`). The desktop comes first: while it has a
  vault unlocked it holds `sync-desktop.lock` and waits for `sync.lock`; the CLI checks every five
  seconds and, seeing that, stops, lets a merge or mailbox round in flight finish, and lets go. So
  the CLI syncs whenever the desktop is closed or locked. Both apps' sync hosts follow core's
  sync gate (`sync/host/sync-gate.ts`), which says "unlocked" only while the vault is unlocked
  and that app holds the lease.
- **The desktop's keys.** The CLI reads the desktop's two sync keys from the OS credential store
  (`app.bramble.desktop`, `sync.deviceKeypair` and `sync.signingKey`, and no other name), through
  `vault-store`'s `credentials`, which the desktop uses too, so both look in one place. macOS ties a
  keychain item to the program that made it: the first time the CLI reads the desktop's keys, macOS
  asks to allow it ("Always Allow" ends that), and keys the CLI made first ask the desktop the same
  once. Reads are cached for the agent's life, as the desktop caches them.
- **Only a desktop that takes it.** The desktop records `storage.sharedSync` beside
  `storage.sharedWrites`. In a folder without it (a desktop from before the lease), the CLI leaves
  sync to the app, as before: `pair` and `sync --now` say to update the app.
- The agent's own files (socket, lock, log) go in `cli/` inside the data dir, apart from the
  desktop's. `bramble status` says which folder is in use.

## Sync

- Relay transport only: without `RTCPeerConnection`, `sync/transport/mesh.ts` already falls back
  to forwarding through the relay, as Firefox does. Proven in a test between two processes.
- The network (built): the web layer's `WebSocket` (`src/web/websocket.ts`) is the browser's
  class over four host calls, `wsOpen`, `wsNext`, `wsSend`, `wsClose`, which `src-rust/src/net/ws.rs`
  serves with tokio-tungstenite: one reader task per socket queuing events in order, a 16 MiB
  message cap, at most 16 sockets. `core`'s mesh opens it with `new WebSocket(url)` unchanged. The
  mailbox's `HttpTransport` (`src/adapters/http.ts`) is the `net_send` command over reqwest,
  mirroring the desktop's: no cookies, no redirects, replies capped at 32 MiB, http and https only.
  TLS for both is rustls on aws-lc-rs (which prefers post-quantum key exchange) with the operating
  system's certificate checks (rustls-platform-verifier), as the desktop's reqwest has it. WebRTC
  isn't offered, so ICE is never fetched and `fetch` isn't needed. Tested inside the engine against
  the repo's Node relay (`tests/network.rs`), and the class in Node (`websocket.test.ts`).
- The host (built): core's sync host (docs/sync-host.md), wired in `src/sync/host.ts` to the
  agent's session. It runs while a vault is unlocked, for the open vault, over the relay only, and
  moves no files (the CLI keeps no attachments). In its own folder each vault has its own pair of
  sync keys, sealed under its VEK in the agent's metadata (`src/sync/keys.ts`, the extension's
  format, docs/sync-keys-at-rest.md); a join's keys wait in the agent's memory until its vault
  opens. In the desktop app's folder it is the desktop's device, with its keys, while the desktop
  isn't syncing, as Sharing says.
- A command waiting on the network (an invite, a join waiting for approval) checks every two
  seconds that its terminal is still there (a `ping` the client ignores), so a closed terminal ends
  it rather than holding the agent until the code expires.
- `sync` says how many devices the open vault syncs with, when it last did, and how the mailbox's
  last round went; `sync --now` starts again, waits up to ten seconds for a device, and runs a
  mailbox round. `devices` lists them, this device first. In the desktop's folder while the
  desktop syncs, `sync` says so, and `pair` and `sync --now` say to lock it there first.
- The relay: a full code carries its own; a short code is claimed on the default relay unless
  `@ relay` or `--relay` names another; an invite uses `--relay`, else the vault's stored one.
- The mailbox (built): store and forward over HTTP, for devices that are rarely online together;
  see Mailbox.
- Pairing: the CLI joins an existing group with the short code another device shows, or shows one.
- Before this, the code each app keeps for its sync host moves into core. Enrollment is done:
  `createSyncEnrollment` (`sync/sync-enrollment.ts`) is the plain factory, and `useSyncEnrollment`
  wraps it for VaultProvider, rebuilt as its inputs change with the inviter's listener in a ref.
  Next, the desktop's `sync/{roster,transport,keys}.ts` (mobile has a copy in `sync-manager.ts`)
  becomes a shared host that each app wires to its adapters. The CLI would otherwise be the
  fourth copy.
- `openEntries` (decrypt, recover, combine versions, set aside what can't be read) moves out of
  `useVault` into a plain core function that both use.

## Mailbox

The mailbox (docs/mailbox-service.md) as the apps' Mailbox card has it: which mailbox and the
account number are the vault's synced settings, so setting them on any device sets them for the
group; on or off is each device's own.

```
bramble mailbox                    which mailbox, how its last round went, the account, this device
bramble mailbox account            Bramble's hosted mailbox, with an account number
bramble mailbox server URL         a server of your own, with its access token if it has one
bramble mailbox on | off           this device only; on, where the vault has none, is Bramble's
bramble mailbox stop [--yes]       every device stops using it
```

- **Secrets come in on standard input.** The account number and the access token are never
  arguments, which shells keep in their history and `ps` shows: piped in
  (`pbpaste | bramble mailbox account`), or typed unseen at a terminal. With
  `--master-password-stdin` standard input is the password's, so the command says to unlock
  first. Without a terminal or a pipe, `account` says how to pipe the number in.
- **The mailbox is the group's.** A vault in no group has nothing to set up, as the apps' "Add a
  device first" says: these say to pair first.
- **A round answers.** `account`, `server` and `on` run a round at once and print how it went, in
  the apps' words ("The mailbox doesn't recognize this account number"); `sync --now` runs one
  too, and `sync` adds the mailbox's line. `mailbox` shows the account's active date and storage
  from the last round only when they were read for the number the vault has now. The number
  itself is never printed.
- **Rounds** run as in the desktop app (`createInProcessMailbox`): on unlock, after a change, every
  five minutes while it is on, and on `sync --now`; only while this app holds the sync lease
  (Sharing). The hosted mailbox follows the desktop's `mailboxHosted` switch: in its folder the two
  are one device.
- **No files.** The CLI keeps no attachments, so its mailbox engine has no file store: it wants
  none, uploads none, and acknowledges each delivered file without downloading it, as it does a
  file it holds. Other devices' files still reach them.

## Commands (v1)

```
bramble vaults | vault ... | init | select   see Vaults
bramble pair <code> | --invite     see Pairing
bramble                            the command menu (Interactive mode)
bramble unlock [vault] | lock | status
bramble list [--type T]            also: ls
bramble search [query]             also: find
bramble get [entry] [--password|--username|--website|--totp|--notes|--field F]   also: show
bramble totp [entry]
bramble add [type] [name] [--username U] [--url U] [--password P | --generate]   also: new
bramble edit [entry] [--set F=value ...]
bramble rm [entry] [--yes]         also: remove, delete
bramble generate [--length N] [--words N] [--no-symbols]   also: gen
bramble import [file] [--from APP]  see Import and export
bramble export [file] [--format F]
bramble sync [--now] | devices
bramble mailbox [account | server URL | on | off | stop]   see Mailbox
bramble config [key] [value]
bramble completions [shell]        bash, zsh, fish, powershell, elvish; $SHELL's by default
```

`completions` prints a script from the command line's own definition, so it never drifts from
the commands: every command and short form, the values of `--from`, `--format` and `--type`, and
file names where a file goes. The hidden `agent` and `selftest` are left out, and so is the
menu's row for it. Printed to a terminal, a line on standard error says where to save it; the
packages (phase 5) will install it. Entry and vault names aren't completed: that would mean asking
the agent at every Tab, which was weighed and left out.

`<entry>` is a name, a unique prefix of one, or an id. Ambiguous matches list the candidates and
fail; scripts can pass an id. Any command that needs the vault open asks for the master password
when it is locked. Password prompts show a `*` for each character typed. An argument in brackets
is asked for in a terminal when left out (Interactive mode); without one, leaving it out is an
error that names it.

`get` shows the whole entry: each field with a value under its label, the 2FA code as it is now
rather than its key, and the secrets (password, CVV, private key, passphrase, hidden custom
fields, recovery codes) masked beside the flag that prints them; a card's number shows its last
four. So a plain `get` never puts a secret on a shared screen or in scrollback. `--password`,
`--username`, `--website` (one per line when there are several), `--totp`, `--notes` and
`--field <name>` print that one field as it is, for a script or a pipe; only one at a time.
`--json` without one gives every field, secrets included, since a script asked for it.
`add` takes `--website` as another name for `--url`.

`--help` groups the commands as `vp --help` does: the header, the usage line, "Entries" and
"Vaults" with each command's short forms beside it, then the options. The groups are `GROUPS` in
`cli.rs`, which the menu shares; a test fails if a command is in neither.

## Interactive mode

After `vp` (Vite+), whose command line people like: in a terminal, nothing has to be remembered.

`bramble` on its own opens the command menu, on the whole screen under the header, as `vp` does:

```
Bramble - The password manager you own.

Select a command (↑/↓, Enter to run, type to search):

  › get: Show an entry, or print one of its fields with --password, --username, --website, ...
    totp
    search
    list
    ...
    vault remove
```

- The commands in the `--help` order, `vault` as its two and `init` left out (it is
  `vault create`). Only the selected one shows what it does. Typing matches the start of a name, a
  word in it or a short form (`ls` finds `list`, `show` finds `get`), not fuzzily: a menu of fifteen
  wants the exact few. Enter leaves the menu, which leaves nothing behind, and runs the command as
  if typed after whatever flags came first (`bramble --vault Work` then `get`).
- Without a terminal, `bramble` alone prints the help and exits 2; with `--json`, the usual
  failure, "Name a command".

Leaving out an argument a command needs asks for it instead of failing:

- `get`, `totp`, `edit` and `rm` with no entry, `unlock`, `select` and `vault rm` with no vault
  when there is more than one, and a name that matches several entries: a picker.
- `search` with no query: "Search for:".
- `add` with no name: the type (a picker), the name, then for a login the username, the website
  and the password, where empty generates one; for a note, its text.
- `edit` with no `--set`: the entry, then the field (a picker of the type's fields, the custom
  fields, name, notes, tags and "New custom field"), then its value. A secret shows a `*` for each
  character typed; an empty new password generates one.
- `vault create` (and `init`) with no `--name`: the name, where empty keeps the apps' "Vault N".

```
$ bramble get
Select an entry (↑/↓, Enter to choose, type to search): git

  › GitHub    me@example.com     github.com
    GitLab    work@example.com   gitlab.com

Tip: run this directly with `bramble get GitHub`
```

- In a picker, typing filters fuzzily (the name counts for more than the detail beside it). In
  both, ↑/↓, Tab, Ctrl+P/N and Page Up/Down move, "↑ more" and "↓ more" say the list goes on, Esc
  clears the search, and Ctrl+C cancels with exit code 130 and does nothing.
- Each run ends with a tip: the line that does the same next time, quoted for a shell. A secret
  never goes in it, so never into the scrollback: `--set password=<value>`, `--notes <text>`, and
  `--generate` where one was generated.
- With nothing named, the entry picker shows even when one entry would do: a password manager
  shouldn't print a secret nobody chose. A name that matches exactly one entry needs no picker.
  `totp` offers only the logins that have a code.
- The header, over the menu, the first picker and `--help`: "Bramble" in bold in
  `oklch(64% 0.14 0)`, then " - The password manager you own." running from there to Old
  rose, `oklch(82% 0.075 12)` (packages/theme/theme.css), one shade per character, as `vp` runs
  its blue to violet. The chosen row's name is Old rose, the pointer and details grey, the help's
  headings Old rose. 24-bit colour where `COLORTERM` says so, the nearest of 256 otherwise (macOS
  Terminal), plain with `NO_COLOR`, with `TERM` unset or `dumb`, or into a pipe.
- Never without a terminal or with `--json`: those keep the error that names what to pass.
- Drawn on the terminal (standard error), with the result on standard output, so
  `bramble get | pbcopy` picks and copies.
- The pickers and prompts are questions the TypeScript side asks (`select`, with the choices),
  like the password and confirmation; the Rust client draws them with crossterm. The menu is the
  client's own, since it runs before there is a request. Command logic stays in TypeScript.

## Testing

- TypeScript: vitest in Node for the web layer, adapters, session and commands, with a fake host,
  as the desktop's adapters are tested with a fake `invoke`.
- Rust: unit tests for every primitive and command; integration tests that run the binary against
  a temp `BRAMBLE_CLI_HOME`.
- Conformance: core's sync and merge tests run inside the CLI's own runtime, with the Rust
  primitives, in CI. This is what keeps QuickJS merging exactly as the other apps do.
- Sync: two CLI agents through the local relay (`services/nostr-relay/node/relay.mjs`), and a CLI
  against a core peer in Node.
- With the browser extension (`e2e/sync/cli-pair.spec.ts`, in CI's sync job on the `cli` job's
  release build): the CLI joins by the extension's short code and the extension by the CLI's,
  the symbols checked equal on both screens before approving, then edits cross both ways through
  the relay.
- The mailbox, end to end (`tests/mailbox.rs`): two agents never unlocked together sync an entry
  through the repo's in-memory server (`services/mailbox/src/test/serve.ts`) with the relay gone;
  `server`'s token comes in on a real pipe, wrong, missing and right, and is nowhere in the clear
  after; `off`, `on` and `stop` across both agents; the account number's input paths. The hosted
  mailbox with an account, its figures, an unknown number and back, against the repo's server
  standing in for Bramble's: a debug build takes `BRAMBLE_TEST_HOSTED_MAILBOX` for its address
  (core's `hostedUrl`), a release build has no such thing, and the test skips itself under
  `--release` rather than reach Bramble's.
- With the real desktop app (`e2e/desktop-link/cli-shared-folder.spec.ts`, macOS): the two take
  turns on the sync lease as one device, through the real mailbox server too (e2e/README.md).
- The desktop's folder (`tests/desktop_folder.rs`): an older desktop app is left to sync alone,
  everywhere. The rest reaches the OS credential store, so it runs only on Linux with
  `BRAMBLE_TEST_KEYRING=1`, in CI under its own gnome-keyring: the CLI syncs as the app's device
  with the app's keys (none of its own in `meta.json`, read back by a new agent, through the
  mailbox), and hands sync over while the app wants it. It passed against the kernel keyring too,
  by hand (2026-12-18).
- Fuzzing (`cargo-fuzz`) where outside data enters: agent requests, relay messages, imports.

## Release and signing

- Own target, own version (`clients/cli/src-rust/Cargo.toml`), tags `X.Y.Z-cli`, its own workflow
  `cli-release.yml` on the existing pattern: tested, build jobs without secrets, publish jobs in
  an environment with a required reviewer. Touches `scripts/release.ts`, `release-paths.ts`,
  `publish-release-notes.ts`, `cargo-audit.ts`.
- Built by `scripts/build-cli.ts`, packaged by `scripts/cli-packages.ts`, checked by
  `verify-release.ts <version>-cli`, released by `pnpm run release cli <version>` through
  `cli-release.yml` (docs/ci-releases.md, phase 5). Built: all of that, every file reproducible
  (docs/reproducible-builds.md, "Command-line app"); not yet run on GitHub. Two approvals: macOS
  signing in `cli-release`, then the RPMs and `SHA256SUMS.asc` (`scripts/sign-sums.ts`) in
  `apt-release`. The publish job holds no signing key. Left: Windows, the apt and dnf
  repositories, and adding `--live cli` to `verify-releases.yml` once a release exists.
- macOS: one universal binary (`lipo`) for macOS 11 and later, compiled at its own fixed path,
  signed with the Developer ID certificate (identifier `app.bramble.cli`), hardened runtime with
  no entitlements, notarized with `notarytool` from a zip. A bare binary has nowhere to staple the
  ticket, so Gatekeeper asks Apple for it the first time the binary runs. The keychain import and
  `codesign` helpers moved out of `scripts/build-macos.ts` into `scripts/macos-signing.ts`, which
  both use. Its own `cli-release` environment with copies of the Apple and App Store Connect
  secrets, so the desktop's updater key stays where it is. GitHub never reads a secret back, so
  they come from where the desktop's came from: `pnpm run ci:secrets --only cli-release --p12
  <file>`, with the Developer ID certificate exported from the login keychain (and its password in
  `APPLE_CERTIFICATE_PASSWORD`), the App Store Connect key from its wrapper (one YubiKey touch) and
  the signing identity from `.env.local`.
- Windows: x64 and arm64 `.exe`, signed through `windows-sign-round.yml` (Azure Artifact
  Signing, `installer: false`).
- Linux: built in the desktop's Debian 12 image, so glibc 2.34 and later (Ubuntu 22.04, Debian 12,
  RHEL 9), which the build checks. x64 and arm64 tarballs (the binary, the licence, completions);
  `.deb` and `.rpm` packages named `bramble-cli`, completions installed, the RPMs signed
  with `rpmsign`, both in the existing repos at apt.bramble.sh (signed indexes). `SHA256SUMS`
  signed with the same key (detached `.asc`). The `publish-apt`/`publish-dnf` scripts learn the
  `-cli` tag. The CLI package must not ship the desktop's keyring path.
- Every artifact gets a GitHub build-provenance attestation (`gh attestation verify <file> -R
  bramble-sh/bramble`).
- **Reproducible**, as the desktop's builds are (docs/reproducible-builds.md, "Desktop"), and checked
  by `verify-release.ts <version>-cli`:
  - The bundle (`dist/bramble-cli.js`) comes out the same from any checkout path.
  - The binary needs a fixed build path. Rust paths are remapped with
    `scripts/rustflags-reproducible.sh` and C paths with `-ffile-prefix-map` (QuickJS, aws-lc and the
    built-in libdbus compile C; rquickjs copies QuickJS's sources into the target folder, so the
    target folder stays inside the checkout, where that mapping covers it).
  - Even so, Cargo hashes `packages/core-rust` and `packages/vault-store`, which sit outside the CLI's
    own workspace, by their absolute paths, and the binary changes with them. Measured on arm64
    Linux (2026-12-18): two clean builds at one path gave the same binary to the byte, and so did a
    second checkout moved to that path; built where it was, it differed, with no path left in it.
  - So Linux and Windows build in a pinned container at a fixed path, as the desktop's do, and macOS
    at the canonical path (`scripts/canonical-path.ts`); the signatures are set aside when comparing
    (`macho-normalize.ts`, `pe-normalize.ts`). The `.deb`, `.rpm` and tarballs take their times from
    `SOURCE_DATE_EPOCH`, the commit's time (`deb-reproducible.ts`).

## Distribution (last)

Package name `bramble-cli` everywhere, since `bramble` is the desktop app's package in apt, dnf,
Homebrew and Nix. The command is `bramble`.

- Homebrew formula `bramble-cli` (in the tap), apt and dnf (above), a Nix package (darwin too),
  winget, and an AUR package.
- No self-update; package managers update it. Maybe later: a quiet notice from
  `updates/cli/latest.json`, never `/releases/latest`.
- Help articles at bramble.sh/docs.

## Dependencies added

Rust (new crate only): rquickjs, tokio, clap, serde, serde_json, url, libc (Unix),
crossterm (the interactive mode and password prompts), clap_complete (shell completions, from clap's maintainers), and
the RustCrypto crates core-rust already uses (sha2, hmac, hkdf, aes-gcm, getrandom, base64).
Phase 3 adds a WebSocket client (tokio-tungstenite on rustls) and reqwest (already in the
desktop), with rustls, rustls-platform-verifier and futures-util named directly at the versions
those already bring. keyring comes in through `vault-store`'s `credentials` feature
(the version and per-platform backends the desktop already uses), for the desktop's sync keys in a
shared folder. On Linux the CLI builds libdbus in (`credentials-vendored`, the dbus crate's own
`vendored`), so the binary needs no libdbus on a server or in a container, and building it needs
only a C compiler. TypeScript: `@lingui/core` (the version core uses, for the CLI's own
messages); the conformance harness uses chai and `@vitest/expect`, already in the lockfile
through vitest.

## Phases

1. **Runtime (done).** `packages/vault-store`; the crate, rquickjs with limits, the Rust
   primitives, the web layer, `invoke` with storage and crypto, the bundle build, `bramble
   selftest`, and the conformance run: core's 204 sync and merge tests and the web layer's 39 pass
   inside the binary's engine, in CI.
2. **Local vault (done).** `openEntries`, `readDecodedBlob`, `eraseVaultData` and
   `makeVaultScopedStorage` into core; the headless session; the agent (socket, protocol with
   questions, path grants, peer checks, idle lock, exit when locked, hardening); `vault
   create` (with `--backup-file`), `vault remove`, `vaults`, `init`, `select`, `unlock`, `lock`, `status`, `list`,
   `search`, `get`, `totp`, `add`, `edit`, `rm`, `generate`, with `--json` and the
   non-interactive flags; sharing the desktop app's vaults (the lock across processes, in
   `vault-store`, core and the desktop); the interactive mode; `import`, `export`, `config`,
   `completions`.
3. **Sync (done).** The shared sync host and enrollment factory in core
   (docs/sync-host.md), which the desktop and mobile apps run on too; WebSocket and fetch; keys
   per vault sealed under its VEK; `pair` with the short code and the full code, `pair --invite`
   with the symbol prompt, `sync`, `devices`; two agents pairing and syncing over the local relay
   (`tests/pairing.rs`); every message translatable, in the apps' languages ("Localization"); the
   mailbox, with two agents never unlocked together syncing through the repo's test server
   (`tests/mailbox.rs`); syncing in the desktop's folder as its device, one app at a time (Sharing);
   pairing with the browser extension both ways (`e2e/sync/cli-pair.spec.ts`).
4. **Release and signing.** The release target and workflow; macOS signing and notarization,
   Windows signing, Linux packages and signatures, attestations; reproducible builds and their
   check; fuzzing in CI; the bytecode build without `Eval`.
5. **Distribution.** Homebrew, apt, dnf, Nix, winget, AUR; help articles.

## Left to the builder

- The exact JSON shapes of `--json` output (stable once released).
- Whether `get` copies to the clipboard (`--copy`) in v1.
