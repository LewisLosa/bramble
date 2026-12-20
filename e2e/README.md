# End-to-end tests (Playwright)

Five suites, each with its own config, because they need different things attached. Only the first
two are CI-safe.

| Suite | Command | Needs | What it reaches |
| --- | --- | --- | --- |
| `extension/` | `pnpm test:e2e` | a built extension | popup + background/offscreen + storage glue |
| `extension/transport-race/` | `pnpm test:transport-race` | `FIREFOX_BINARY` for the Firefox project | the browser's own request/reply primitive |
| `sync/` | `pnpm test:e2e:sync` | a CLI build for `cli-pair` (servers auto-start) | two peers pairing over real WebRTC, or the relay |
| `android/` | `pnpm test:e2e:android` | a device attached | the **shipped** app: uniffi Rust core, native storage |
| `desktop-link/` | `pnpm test:e2e:desktop-link` | macOS (builds the desktop app) | the real desktop app and extension, linked over native messaging |

`ios/maestro/` holds [Maestro](https://docs.maestro.dev) flows instead, because Playwright can't
drive the iOS app. They are run by hand; see [below](#iosmaestro-the-ios-app-in-a-simulator).

`perf/page-blocking.mjs` is not a suite: it is a plain script (`node
e2e/perf/page-blocking.mjs [url]`) that loads a real site twice, once with the built Chromium
extension and once without, and prints the difference in main-thread blocking time. It needs the
network, so it is manual. It is what quantified issue #59 and what should be re-run after any
change to the content script's detection or its mutation handling.

`identity-site/` is not a suite either: it is a local site of form pages and import files for
trying identities by hand (`node e2e/identity-site/serve.mjs`, then http://localhost:8765/). Its
README says how. `extension/identity-site.spec.ts` walks the same pages, so what each page says it
does is checked.

`firefox/corner-prompt-typing.mjs` is not a suite either. It is the Firefox half of
`extension/corner-prompt-typing.spec.ts`: a plain script that drives a stock Firefox over WebDriver
BiDi through `firefox/driver.mjs`, because Playwright cannot load a Firefox add-on and web-ext
cannot type or click. Manual too, and worth a run before a Firefox release that touches the save
card:

```sh
pnpm --filter @vault/platform-extension build:firefox
FIREFOX_BINARY=/path/to/firefox node e2e/firefox/corner-prompt-typing.mjs
```

The transport-race gate lives under `extension/` but is `testIgnore`d from `playwright.config.ts`:
it loads its own tiny fixture rather than the built extension, so it needs no build and runs in
seconds.

## Prerequisites (once)

```sh
pnpm exec playwright install chromium   # the full build, not just the headless shell
```

Every suite launches a real extension profile, so build it after source changes:

```sh
pnpm --filter @vault/platform-extension build:chromium
```

## Writing a test that can't flake

A test that fails only sometimes has a race in it: in the app, or in the test's guess of when the
page was ready. There is no third kind. "Flaky, rerun it" is not an answer, and neither is a CI
retry: a test that passes only on retry (the "flaky" line in the CI log) is a failure, and gets
fixed before anything ships from that commit.

### Know the page before you drive it

Before writing a step, know what has to be true before the page acts on it, and what it does
after. In this app that is usually one of these:

- **Deliberate time windows.** The save card and the picker ignore a click until they have sat
  still for `EARLY_CLICK_MS` (500 ms, `clients/extension/src/content/legibility.ts`). In Chromium
  a click also needs the browser to have seen them fully visible (IntersectionObserver v2, which
  reports at most every 100 ms) for another 500 ms. On the save card, keys wait for the first
  window too; the picker doesn't time keys. **Any layout change starts the window over**,
  including the app's own, like the keyboard hint a refused click adds to the card.
- **Work after render.** React effects, `requestAnimationFrame` loops, debounces and animations
  finish after what's on screen has changed. Something drawn is not something done.
- **Round trips.** The page, its frames, the picker frame, the service worker and the offscreen
  document talk by messages. A state on one side reaches the other side later.
- **Boundaries.** Closed shadow roots (reached through CDP, see `withCornerNode`), cross-origin
  frames, a service worker that may have been stopped and started again.

Read the code a step drives, not just its UI. If you can't say which of these a step depends
on, you don't know when it's safe to take it.

### Wait for state, not the clock

- Wait with web-first assertions (`expect(locator).toHaveValue(...)`) and `expect.poll` on the
  thing that has to be true, never with `waitForTimeout` before checking it.
- Act at the speed of a user. A user doesn't wait for a message round trip they can't see, so
  neither does the test: press ArrowDown then Enter back to back. If the app loses that race,
  the app has the bug (the relayed picker did, 7c6cf4911). Fix the app, not the test.
- The one exception is a deliberate time window like the ones above. Wait it out in **one helper
  named for the window** (`waitOutPickerClickGuard`, `clickCornerAction`), sized from the app's
  constant with a margin CI's slow frames can't use up, and starting from the event that starts
  the window. Never write the number inline in a spec. Every way of acting on a gated control goes
  through its helper, keys included where the window covers keys: a press on the card that
  skipped it failed on CI (536350d2e).

### Prove a negative with a positive

"The click did nothing" can't be awaited. Check what the refusal leaves behind (the keyboard hint
appears, the pending capture is still there, a message count stays put), then do the thing that
should work and check that it did. A sleep before checking for absence only tells you something
if it is longer than the thing it is ruling out takes, and that comes from the code, not a guess.

What `helpers.ts` has for it:

- `browserSees` / `extensionSees`: the browser's own visibility check on the picker or the card,
  covered or shown. A new observer's first report can be wrong while a reopened menu animates in,
  so a view counts once it has held for one report period.
- `pickerStillUp`: a taken pick starts the menu's collapse in the same event, so right after a key
  or click this says whether it was taken. A taken save card click removes the card the same way.
- `countBackgroundMessages`: messages of a type that reach the background. One tab's messages
  arrive in order, so once a later one has, any sent before it has too: do the positive, then
  check the count is one.
- `watchContentScript` / `contentScriptCaughtUp`: the content script's own questions to the
  background, counted in its world through CDP. Once each has been answered and handled, a picker
  it called for is up. In focus mode nothing else on the page shows that an answer came back.
- `framesPass` / `framesFor`: animation frames in the page, for anything the extension does once a
  frame (the picker's tracking, its hit test every `HIT_TEST_MS`).

And `sync/fixtures.ts`, which records the phone's sync traffic from before its page loads:

- `syncSettled`: the phone and its peer have nothing left to tell each other, shown by two
  heartbeats each way since the last message that carried something.
- `phoneTicks`: a number of the phone's sync ticks (`REBROADCAST_MS`), counted in the heartbeats
  it sent, for a window the app measures in its own ticks.
- `phoneEvents` / `relayFanout`: the events the phone published, and how many sockets the relay
  passed each one to. Zero for every one shows nobody was listening.

### Before it lands

1. It fails without the change it covers. Check by reverting that change from a backup (not
   `git checkout --`), then restore it.
2. It still passes under load: `CI=true npx playwright test <spec>:<line> --repeat-each=20
   --workers=6 --retries=0`. The sync suite shares one relay and fixed ports, so it runs on one
   worker: the same command without `--workers`, with `-c playwright.sync.config.ts`.
3. Every wait was checked: shorten each one and watch the test fail for the reason you expect. A
   wait you can shorten without a failure isn't needed. A wait whose shortened failure surprises
   you is guarding something you haven't named.

A test you touch that sleeps with `waitForTimeout` gets the same treatment.

## `extension/transport-race/` — the document-bound transport gate

The security gate for GHSA-xm22-vwcg-9jqg. Two Playwright projects run the same three races:

```sh
pnpm test:transport-race --project=chromium     # no Firefox needed
FIREFOX_BINARY=/path/to/firefox FIREFOX_HEADLESS=0 pnpm test:transport-race --project=firefox
pnpm test:transport-race                        # both; needs FIREFOX_BINARY
```

- `transport-race/harness.ts` owns the fixture server and **every** assertion, so both browsers are
  held to an identical contract. Each spec supplies only a way to open a URL.
- Chromium is driven by Playwright directly. **Firefox is driven by `web-ext`**, because Playwright
  cannot install a Firefox add-on (extensions are Chromium-only, persistent-context-only). For that
  project Playwright is just the runner.
- The Firefox spec's `open()` returns only once web-ext reports the fixture installed, within its
  own 45 s startup budget, so the harness's 15 s per step times the race rather than the browser
  booting, as on Chromium. A cold first launch on a CI runner has run past 15 s by itself, which
  failed the first case with no events at all.
- Firefox must run headed (`FIREFOX_HEADLESS=0`) under Xvfb for the BFCache case to be meaningful;
  CI does this with `xvfb-run -a`, across both current Firefox and the 128 compatibility floor.
- A missing `FIREFOX_BINARY` **fails** rather than skipping. A silently skipped security gate is a
  hole.
- `retries: 0` on purpose: a race that only passes on retry is a failure. The harness makes one
  narrow exception, and it is not that: a **declined bfcache** (`pagehide persisted=false`) means
  the browser refused to STAGE the scenario, so no assertion has run and nothing was proven either
  way. That is retried up to five times, in `runCase`; every contract violation still fails on the
  first attempt. The Firefox 128 floor declined roughly one attempt in four (7 of 25 CI runs, and
  once two minutes apart from a pass on an adjacent commit), which five attempts takes to about one
  run in 600. Pinning `browser.sessionhistory.max_total_viewers=3` fixed the *always* case; what is
  left is most likely inherent, since A navigates while deliberately holding an extension message
  channel open and that channel is the thing under test.
- When it does give up, it runs a **control**: `probe-a.js`, the same navigate-away-and-back shape
  with no extension messaging at all. Whether the browser caches THAT decides which answer the
  failure gives - "this machine declines bfcache outright" or "this case specifically is
  ineligible" - so the next person reads a verdict rather than a symptom. It runs only on the
  failure path, so a green run pays nothing for it.
- Those two verdicts get different outcomes, and the difference is the whole point. **Control also
  refused** = the experiment could not be run here, so the case is SKIPPED, loudly (the reason is
  printed to the log, not just filed as a report annotation) and the job stays green: the same
  contract is still enforced on every environment that can stage it. **Control cached** = this
  browser can bfcache but refuses to do it for our page, which is a fact about the case rather than
  the machine, and that FAILS. Do not soften the second one; it is the only remaining way this gate
  can tell you something new.

The fixture holds an async `sendResponse` while a hostile parent replaces the same iframe with
same-origin and cross-origin B documents. The BFCache case uses a top-level A → B → Back navigation
because subframe history entries are not independently BFCache-restorable; it proves frame ID 0, a
stable restored-A nonce, and inert replies. Before asserting nobody saw the sentinel, the harness
first asserts the frame **was** reused by two documents with **different** nonces: that positive
control is what makes a green run mean anything, since it proves a frame-addressed reply would have
landed in B.

A replacement document must never observe the sentinel. A failure means this request/reply design
must not ship, and must not fall back to frame targeting. The only approved fallback is explicit
exact-`documentId` targeting with the Firefox support floor raised to 153.

The fixture is deliberately a tiny test-only extension, never Bramble: it proves the *browser's*
primitive. That Bramble uses that primitive is proven by the extension unit tests.

---

## `extension/` — the default suite

```sh
pnpm test:e2e:build      # build the extension, then run
pnpm test:e2e            # if dist-chromium is already current
HEADED=1 pnpm test:e2e   # watch it in a real window
```

- `fixtures.ts` launches a persistent Chromium with the extension loaded (`channel: "chromium"`,
  the new headless that runs MV3 service workers). `launchExtensionContext()` gives one throwaway
  profile = one independent "device".
- `helpers.ts` has the UI helpers (create/lock/unlock, the vault picker, the sync panel) and
  background-storage inspection. The other two suites import from here rather than duplicating.
- Serial (one worker): the persistent profile and fixed ports are shared resources.
- `autofill-rescan.spec.ts` is the cost suite for issue #59, and two of its cases assert on cost
  rather than behaviour: how many `AUTOFILL_QUERY` messages reach the background while a page
  churns (counted by an extra `chrome.runtime.onMessage` listener in the service worker, which
  answers nothing), and how much main-thread blocking a sentence typed into a textarea causes.
  **The churn in those fixtures is load-bearing.** A static page keeps the field model cached, so
  the regression does not reproduce and the test passes against the old code: verified by
  rebuilding at the parent commit, where the two cases report 8 stray queries and 4,467ms of
  blocking.

---

## `sync/` — two peers over a real relay

Pairs the extension with the mobile app — the same Vite SPA Capacitor wraps, loaded in a browser
context. Both run the shared `@core` transport, so the handshake, roster exchange and merge are the
production ones.

```sh
pnpm test:e2e:sync
```

The config starts the relay (`services/nostr-relay/node/relay.mjs`, port 7400) and the mobile dev server
(port 5199) itself. Nothing external is contacted.

**Rebuild the extension first.** The mobile peer is served by vite and picks up `@core` changes
live; the extension peer loads `dist-chromium`, so a core change that is not rebuilt makes the two
peers run *different code*, and the spec fails somewhere unrelated to what you changed.

`concurrent-edits.spec.ts` covers concurrent edits (docs/sync-conflicts.md): edits to different
fields made apart combine, and edits to the same field conflict. It separates the peers by
closing the mobile page while the extension edits and locks (locking stops its sync), then edits
on the mobile peer while the extension is still locked.
`roster-signature-backfill.spec.ts` covers the phase-1 roster migration: it pairs the peers, strips
the signatures out of both stored rosters to recreate the pre-2026-07-09 world, reopens the popup,
and asserts the extension re-signs itself through the real host and that the peer converges on that
signature. The unit tests mock the shell, so this is the only place a silently no-op backfill (a
mis-wired host declines, and the code returns rather than throwing) is caught.

`cli-pair.spec.ts` pairs the command-line app (docs/cli.md) with the extension, each way: the CLI
joins by the extension's short code, and the extension joins by the code `bramble pair --invite`
shows, spoken to the CLI's agent as a terminal does (`cli-helpers.ts`, which the desktop-link spec
uses too). Both check that the two show the same symbols before approving, and that edits cross.
The CLI has no WebRTC, so it all goes through the relay. Its folder is a temp `BRAMBLE_CLI_HOME`,
which touches no keychain. It runs the CLI's debug build (`cargo build` in `clients/cli/src-rust`,
after `pnpm --filter @vault/platform-cli run build`), or the binary `BRAMBLE_CLI_BIN` names, as CI
passes its release build from the `cli` job.

The specs that run against a released extension take it from `BRAMBLE_OLD_EXTENSION`: one build,
or several joined with `:`. Each names the versions it needs and skips, saying so, without one that
fits, so none passes against a build it says nothing about:

| Spec | Needs |
| --- | --- |
| `attachments-sync`: a browser that paired before attachments gets the file once it updates | before 1.34.0 |
| `group-admission-required`: a device added by a released build waits; a flagged inviter refuses a released joiner | before 1.45.0 (no admission) |
| `introduced-device`: a released build added while this one was away is heard out, and one that was away hears out a device this build added | 1.45.0 or later |
| `keys-at-rest`: a browser that paired with its sync keys stored plain seals them once it updates, and stays in its group | before 1.48.2 |
| `group-admission`, `mixed-versions`: a released or older extension pairs and syncs | any |

A release's zip, unpacked, is enough: a build without the dev `key` in its manifest is copied with
it, so it loads under this build's id and a profile relaunched on either is an update in place.

```sh
for v in 1.33.0 1.44.0 1.45.0; do
  mkdir -p /tmp/bramble-old/$v
  gh release download $v-chromium -R bramble-sh/bramble -p "bramble_chromium_$v.zip" -D /tmp/bramble-old
  unzip -q /tmp/bramble-old/bramble_chromium_$v.zip -d /tmp/bramble-old/$v
done
BRAMBLE_OLD_EXTENSION=/tmp/bramble-old/1.33.0:/tmp/bramble-old/1.44.0:/tmp/bramble-old/1.45.0 \
  pnpm test:e2e:sync
```

A worktree at the tag, after `pnpm install --frozen-lockfile && pnpm wasm:build && pnpm build`, gives
its `clients/extension/dist-chromium` instead.

Relaunching a profile on another build's `dist-chromium` keeps the **old** background: Chrome
reuses the stored service worker even when the manifest version changes, so the new pages talk to
the old worker. The test deletes the profile's `Default/Service Worker` between the two launches,
as a store update re-registers it. Without that, an old background quietly stripping new fields
looks exactly like a sync bug.

**Two traps, both of which fail silently rather than loudly:**

- **Set the relay AFTER creating the vault.** Creating the *first* vault calls `resetSyncState()`,
  which removes `sync.relay` along with the rest of the sync identity. Seeding it beforehand looks
  like it works and then quietly falls back to the **hosted** relay.
- **Only the inviter needs it configured.** The joiner takes the relay from the pairing code
  (`PairingCodeSchema.relay`).

Because that failure is silent, the spec decodes the pairing code and asserts it names the local
relay. To confirm the suite really depends on it:

```sh
SYNC_RELAY_URL=ws://localhost:7999 pnpm test:e2e:sync   # must FAIL
```

The entry assertion pins the **end-to-end outcome** (the joiner can read the inviter's data), not
the enrolment bundle: forcing the bundle to ship zero entries still passes, because the ongoing
merge delivers it. Measured, not assumed.

**Not covered:** mobile's native layer. In a desktop browser Capacitor falls back to the WASM
crypto core and the web Filesystem/Preferences — that's what `android/` is for.

---

## `desktop-link/`: the desktop app and the extension, linked

The desktop app's debug build and the extension in Chromium, linked on one machine as
docs/desktop-link-onboarding.md describes: the first-run banner, Settings with Combine (a file
included), approving and then leaving the screen, linking again after backing out, a browser that
granted the permission at link time (Settings taking the desktop's vault, and the app coming
forward and approving first), a browser listed only by the vault it linked to, and a link per
vault: two pairs in one browser profile with nothing crossing between them, a link abandoned at the
copy step leaving nothing on either side, a browser removed on the desktop dropping its link, and
two profiles pairing with one desktop vault; an empty desktop vault taking a named browser vault's
entries and file, all still there when the popup reopens; a window lending the worker a pipe, so
the link is back the moment it opens; and a worker from before the permission grant bringing the
link back by itself once the page that lent its pipe has closed. Some need no browser: Export
selection in the desktop app writing a .bramble that another of its vaults opens, passkeys included,
and the vault window refusing to load another page or take a link dropped outside a text field.
Each test is a flow that once failed when run this way.

`cli-shared-folder.spec.ts` needs no browser either: the command-line app in the desktop app's
folder as the app's own device (docs/cli.md, "Sharing the desktop app's vaults"). With the app
unlocked the CLI leaves sync to it; locked, the CLI pairs a second CLI (the laptop) into the app's
vault and syncs; unlocking takes the sync lease back, and the app syncs with the laptop on the same
keys and carries on with the device's mailbox, the real server (`services/mailbox`) on a port of
its own. Then through the mailbox with nobody online together, both ways. It needs the CLI's debug
build too (`cargo build` in `clients/cli/src-rust`). macOS ties a keychain item to the program that
made it, so the spec has the app drop its keys and puts new ones in the scratch keychain readable by
any program (`security add-generic-password -A`), then restarts the app: a real install asks once.

```sh
pnpm test:e2e:desktop-link
```

The script builds the extension and the desktop app (`cargo build`, a few minutes from clean), and
the config starts the local relay (port 7400, or `BRAMBLE_E2E_RELAY_PORT`) and the desktop's Vite
dev server on port 1420. Neither
is reused if something already holds the port: the debug build loads its window from 1420, so a dev
server already there is someone else's. macOS only; the tests skip elsewhere.

**What it touches.** The desktop app runs with `HOME` and `CFFIXED_USER_HOME` pointed at a scratch
directory under `/tmp`, with a throwaway keychain as its default, so its data, socket,
native-messaging manifests and keychain items stay out of your own install. The fixture refuses to
start if `security` would still read your keychain settings under the scratch HOME, and fails the run
if they differ afterwards. The desktop window appears on screen and is raised before each desktop
step, as a person would; the browser is headless. The desktop's update check is the one request that
leaves the machine. The extension's are asserted to stay local, and the vault copy to finish before
the extension touches the relay at all.

**How it drives the desktop.** Through the dev-only bridge
(`clients/desktop/scripts/vite-e2e-bridge.mjs`): the config mints a per-run token, Vite mounts
`/__bramble_e2e` only when given it, and the window runs what is posted there. None of it reaches a
release build (`clients/desktop/src/e2e-bridge.test.ts`). A native save panel can't be answered
from the window, so the debug build saves exports into `BRAMBLE_E2E_SAVE_DIR` instead of asking
(`fixtures.ts` points it at `<scratch HOME>/Saves`); a release build has no such switch.

**What bit while building it,** each handled in `fixtures.ts`:

- A window behind others counts as hidden. WebKit stops rendering it, so `innerText` comes back
  empty and work the window does in the background slows down. The helpers read `textContent` too,
  and each desktop step raises the window first.
- The app's socket path must fit in 104 bytes, hence the short scratch path under `/tmp`.
- Vite listens on `[::1]` only, so the bridge client calls `localhost`, not `127.0.0.1`.
- The extension asks for native messaging as an optional permission, and nothing can answer the
  prompt here, so the fixture loads a copy that requires it.
- That copy's worker can open its own pipe, which a real first link's cannot: the worker predates
  the grant (docs/desktop-link-optional-permission.md, finding 1), so everything rides a pipe a page
  lends it. `test.use({ borrowsPipe: true })` takes `connectNative` away from the worker before its
  code runs, which is that state. Two bugs only showed there: two requests on one lent pipe, and a
  vault copy with no pipe to ride.
- An attached debugger stops a worker going idle, and Playwright attaches to every worker it can
  see, so a worker being replaced cannot be seen under a fixture browser. `worker-restart.spec.ts`
  starts its own browser, drives the flow, disconnects, and then watches only the app's connected
  browsers. It takes about a minute and a half.
- The app's own log (`desktop-app.log`) lives in the scratch HOME and is attached to a failing test,
  since its stdout is cut off when the app is stopped.
- Playwright cannot see the offscreen document, where sync runs. A raw CDP connection watches the
  extension's contexts instead; a failing test gets its lines as `extension.log`, beside the
  desktop's `desktop-sync.log`.
- The app starts only for a test that asks for `desktop` (or `ext`, which needs it). One that
  drives the app through `desk` alone and asks for neither gets no app, and every call answers 504.
- Every spec in a worker shares one app. A spec that leaves it with more vaults on the relay sets
  `test.use({ ownApp: true })` and gets an app of its own, as `bramble-file.spec.ts` does.

**Not covered:** Firefox, Windows and Linux, and an older build on either side. To try main's
extension against this app, build it in a worktree and load its `dist-chromium` by hand.

---

## `android/` — the shipped app on a real device

Attaches to the app's WebView over its devtools socket, so the code under test is the one that
ships: the uniffi Rust core, Capacitor's native Filesystem/Preferences, real `.bak` rotation.

```sh
adb devices                    # exactly one, state "device"
pnpm test:e2e:android
```

Requires a **debuggable** build installed — Capacitor only opens the devtools socket for those. A
release build fails with `did not start (is it installed and debuggable?)`.

Overrides: `ADB`, `ANDROID_HOME`, `ANDROID_CDP_PORT` (default 9222), `ANDROID_APP_ID`,
`ANDROID_SERIAL` (the fixture refuses to guess between several devices).

Running part of it:

```sh
pnpm test:e2e:android -- --grep "pairs with"          # only the sync test
pnpm test:e2e:android -- e2e/android/smoke.spec.ts    # only the read-only ones
```

### What CDP can and can't see

It attaches to the WebView, so it sees the app's DOM and nothing else. Native UI — the Android
autofill sheet, biometric prompts, the system file picker — is invisible. Those need Espresso
(already declared in `android/app/build.gradle`) or a tool like Maestro.

### The extension ↔ device pairing test

`pair-with-extension.spec.ts` pairs the extension with the app on the device, over a relay on this
machine. It's the only test where the joiner rebuilds its vault natively.

Two environmental dependencies, both of which surface as ordinary test failures:

- `adb reverse tcp:7400 tcp:7400` (set up by the fixture) routes the **device's** localhost to this
  machine's relay. That also makes the pairing code's `ws://localhost:7400` valid verbatim on both
  peers, so the code the inviter produced is the one the joiner consumes.
- The WebRTC data channel needs a real IP route between phone and host. Same LAN is enough; a guest
  network with client isolation is not.

### Concurrent edits on the device

`concurrent-edits.spec.ts` runs `sync/concurrent-edits.spec.ts`'s three scenarios with the app on
the device as one peer, joined to a throwaway vault it deletes at the end. It keeps the phone apart
by force-stopping the app (`am force-stop`) and attaching again after relaunch, since a new process
is a new devtools socket.

The device's build must match the checkout, native libraries included: `jniLibs` and the uniffi
Kotlin glue are git-ignored build output, so after building another branch, rebuild them
(`scripts/build-crypto-ffi.sh android`) or Gradle fails on the glue, or worse, packages another
branch's crypto.

### The device holds real data

`smoke.spec.ts` is deliberately read-only — it navigates but never creates, edits or deletes a
vault, so it's safe against a device with real vaults.

`pair-with-extension.spec.ts` **mutates the device**: the joiner ends up with a real vault, which
the test then deletes. Verified self-cleaning — the device had 3 vaults before and after two
consecutive runs. A mid-test failure leaves a stray `e2e-*` vault for you to clear.

Anything else added here must create and delete **its own** vaults. A test that deletes "the first
vault" deletes somebody's passwords. There is no sandbox and no undo.

---

## `ios/maestro/`: the iOS app in a simulator

Maestro taps the real app through iOS accessibility, so these flows run the native crypto core and
native storage, and can reach system UI too. `rotate-secret.yaml` creates a vault, adds a login,
rotates the vault's secret, checks the emergency code changed and that the login opens after a lock,
then deletes the vault. `face-id-unlock.yaml` turns on Face ID, opens the vault with it twice and
reads a login each time.

The `autofill-*.yaml` flows use Bramble from Safari as its AutoFill provider
([docs/ios-generate-save-insert.md](../docs/ios-generate-save-insert.md)).
`autofill-sign-up.yaml` takes Bramble's strong password on two sign-up forms, one with password
rules, and checks both logins were saved, in the generator's style and to the site's rules.
`autofill-update-password.yaml` signs up, changes the password on another form, answers **Update
password** and checks the login has the new one. `autofill-insert.yaml` puts a login's password and
a card's number into a plain text field from the field's AutoFill menu. Saving and generating need
iOS 26.2 or later, inserting iOS 18.

```sh
brew tap mobile-dev-inc/tap
brew trust --formula mobile-dev-inc/tap/maestro
brew install mobile-dev-inc/tap/maestro   # plain "maestro" is an unrelated app
bash scripts/build-crypto-ffi.sh ios
pnpm --filter @vault/platform-mobile build
(cd clients/mobile && npx cap sync ios)
(cd clients/mobile/ios/App && xcodebuild build -project App.xcodeproj -scheme App \
  -configuration Debug -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
  ARCHS=arm64 -derivedDataPath /tmp/bramble-ios CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY=- \
  PROVISIONING_PROFILE_SPECIFIER=)
xcrun simctl install booted /tmp/bramble-ios/Build/Products/Debug-iphonesimulator/App.app
maestro --device <simulator udid> test e2e/ios/maestro/rotate-secret.yaml
```

`face-id-unlock.yaml` needs a simulator with a face enrolled, and one to show it. Maestro can't do
either, so run this first and stop it after:

```sh
xcrun simctl spawn <udid> notifyutil -s com.apple.BiometricKit.enrollmentChanged 1
xcrun simctl spawn <udid> notifyutil -p com.apple.BiometricKit.enrollmentChanged
while sleep 2; do xcrun simctl spawn <udid> notifyutil -p com.apple.BiometricKit_Sim.pearl.match; done
```

The `autofill-*.yaml` flows need their pages served beside the run, and Bramble turned on for
AutoFill after every install. In the simulator's Settings, under **General > AutoFill &
Passwords**, turn **Passwords** off too, or Safari saves there instead of in Bramble. Pages served
elsewhere: `-e SITE=http://<host>:<port>`.

```sh
node e2e/identity-site/serve.mjs 8770 e2e/ios/maestro/site
xcrun simctl spawn <udid> pluginkit -e use -i app.bramble.mobile.AutoFillProbe
maestro --device <udid> test e2e/ios/maestro/autofill-sign-up.yaml
```

On a real iPhone, AutoFill needs the pages over HTTPS. This serves them and opens a Cloudflare quick
tunnel to them (`brew install cloudflared`, no account), then prints the link to open in Safari. The
index lists the pages. Anyone with the link can open them while it runs, and Ctrl-C stops both.

```sh
pnpm run:example-site            # the iOS AutoFill pages
pnpm run:example-site <folder>   # another folder, such as e2e/identity-site
```

- **Never use `clearState` or `clearKeychain` here.** The app id is the same on Android, so a flow
  run with a phone attached would wipe somebody's vaults. A flow starts from an app with no vault,
  stops if there is one, and deletes the vault it made. One that failed part-way leaves its vault
  behind: `xcrun simctl uninstall <udid> app.bramble.mobile`, then install again.
- Text selectors match the whole label, not part of it: `Login` is the filter tab, and the item in
  the Add menu is `Login Add a new login`. `maestro --device <udid> hierarchy` lists the labels.
- The keyboard covers a form's lower buttons, so some flows press Enter to submit.
- Maestro can't see inside Bramble's sheet over Safari, only the keyboard. The flows type into the
  sheet's focused field and tap the rest by place, on an iPhone 17 (402 by 874 points):
  `common/insert.yaml` and the flows say where.
- Maestro's screenshots of the app come out black, since the app blocks screen capture.
  `xcrun simctl io <udid> screenshot <file>` shows it.

## The sync suite runs in CI now

`test:e2e:sync` pairs two peers over a real relay and is the only automated coverage of an actual
join. It used to be excluded from CI as unsuitable for a shared runner. That was wrong on both
counts: `playwright.sync.config.ts` starts the relay and the mobile dev server itself, and the
whole suite finishes in under a minute.

The cost of leaving it out: it sat red from 2026-07-09 to 2026-09-01 on a one-word selector bug.
`getByRole("button", { name: /Continue/i })` began matching two buttons the day a master-password
gate was added next to DesktopLinkSection's "Allow and continue", and Playwright's strict mode
refused to click either. Nothing was wrong with sync itself, and nobody could see it, because no
job ran it.

If you add a suite that CI does not run, it is not covered - it is only untested more slowly.
