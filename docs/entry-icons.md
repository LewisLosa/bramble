# Entry icons

Logins should show the site's icon so a long list is quicker to scan (#98). The person who asked
wanted it without giving up Bramble's privacy: no third-party favicon service and no central proxy
that would learn which sites someone has accounts on.

**Status (2026-12-13):** step 1 is built: the pack and its scripts in `scripts/entry-icons/`, the
lookup in `packages/core/src/entry-icons/builtin.ts`, card networks, and icons in the vault list,
the entry screen, the overview's recently used list, the extension's autofill menu and the
desktop quick-access panel. Step 2 is built too: the `icon` field (`entry-icons/saved.ts`), its
combine rule (rules version 2), and picking an icon from the tile beside the name (`entry-modes/icon.tsx`,
`entry-icons/encode.ts`). Step 3 is dropped (see below). Step 4 is built in core and every
app (2026-12-18: redirects followed once checked; the mobile transports checked in an Android
emulator and an iOS simulator against a live site).
From 2026-12-14 to 2026-12-17 all of it waited behind an `entryIcons` flag, built off; the flag is
gone and icons show in every app. A device on an older release keeps drawing the coloured letter,
and an icon saved elsewhere still syncs to it and survives an edit there.

## Where an icon comes from

When an entry is drawn, the first of these that exists wins:

1. **An icon the user picked.** Their choice always wins.
2. **The built-in pack.** Hand-checked icons for common sites, shipped with the app. No network.
3. **An icon saved on the entry automatically**, fetched from the site if the user turned
   fetching on.
4. **The letter tile** we show today (`packages/core/src/app/components/entry-icon.ts`).

The pack beats a saved favicon because the pack's icons are checked and sharp, while a site's
favicon is often 16 or 32 px. The fetch only runs for sites the pack doesn't cover, which also
keeps the vault small.

## The built-in pack

One sprite sheet of 64 px WebP icons with 2 clear pixels between them, so a tile drawn at
another size doesn't pick up its neighbour's edge. A small second sheet holds dark-theme
versions for the icons that need one, and a JSON index describes both:

```json
{
  "size": 64,
  "gap": 2,
  "sheets": [{ "cols": 25, "rows": 25 }, { "cols": 16, "rows": 1 }],
  "icons": { "github.com": [204, 7], "google.com": [214] },
  "names": { "twitter.com": "Twitter" },
  "aliases": { "x.com": "twitter.com" }
}
```

- Each icon is its tile number in the main sheet, then in the dark sheet when it has one. An icon
  without a dark tile is used on both themes.
- `names` are display names where the domain isn't one, for the "use a built-in icon" picker.
- `aliases` point another domain at an icon. `x.com` shows the Twitter bird; there is no X icon.
- The app draws a tile as a CSS background with percentage size and position, so one sheet
  serves every tile size (`builtinIconStyle`, and `.site-icon` in `styles/theme.css`).

**Size.** The pack has 608 icons: 415 KB for the main sheet at WebP q70, 7 KB for 16 dark
versions and a 12 KB index. q70 looks the same as the original at 32 px, which is what 64 px is
for (2x screens); q80 was a third bigger. 48 px would save more but goes soft above 24 px. For
scale, the Chromium extension build is 6.6 MB.

**What's in it.** Sites people have logins for, not the most visited domains (those lists are
full of CDNs): email and accounts, social, shopping, payments and investing, banks (Canada, the
US, the UK, Germany, the rest of the EU, Austria and Switzerland), streaming and news, games,
developer and cloud tools, work tools, learning, travel, food, phone and energy companies,
government, health and insurance, jobs, housing and dating, privacy tools, devices and shipping.
German services get extra depth because many users are German. No other password managers.

**Finding an icon for a host.** Try the full host, then drop the leftmost label and try again:
`accounts.google.com`, then `google.com`. Aliases are checked at each step. No public suffix list
is needed because the keys are explicit. The build checks that no key is a public suffix,
including the private section (`github.io`, `vercel.app`), so `someone.github.io` can never pick
up an icon meant for a whole suffix. Logins use the host of their first URL and passkeys their
rpId. Entries with neither get the letter tile.

**Cards.** A payment card shows its network's icon, which is in the pack under the network's own
site (`visa.com`, `global.jcb`). The network comes from the brand the card was saved with, which
can be an import's free text ("American Express"), or else from the number's leading digits
(`cardSite`). Visa, Mastercard, Amex, Discover, JCB, Diners Club, UnionPay, Interac and girocard
have one. Interac and girocard can't be told from the number, so only an imported brand shows
them. A card from any other network keeps the card tile.

**Building it.** A script in the repo takes the site list, fetches each site's icons (the page's
`<link rel="icon">` and `apple-touch-icon`, its `manifest.json`, `/favicon.ico`), picks the
largest, and writes 64 px PNGs. For each icon it then:

- flags it if it barely shows against the dark or the light theme,
- turns a flagged one-colour icon white for the dark sheet,
- flags one that comes out empty or is under 32 px for a person to replace.

About one in seven sites block scripts, and some icons come out wrong (a photo, a game sprite, a
cropped wordmark), so a person replaces those with a file of their own. `hand-pick.txt` lists the
wrong ones so the fetcher leaves them alone. The pack covers 608 of the 770 sites in
`sites.txt`. The outputs are committed, so building the app never touches the
network. Strip metadata from every committed image. The pack's README says the logos belong to
their owners and aren't covered by Bramble's license.

## Icons saved on the entry

An optional field on any entry:

```ts
icon?:
	| { source: "user" | "fetched"; type: "image/webp" | "image/png"; data: string } // base64
	| { source: "builtin"; key: string }; // a pack key, from "use a built-in icon"
```

`data` is capped at 4 KB. Encoding lowers the quality until it fits. Where the canvas can't
encode WebP (check WebKit on iOS), the icon is stored as PNG, which is why `type` is there.

**It syncs with the entry.** Entries sync whole, and code that reads or edits an entry keeps
fields it doesn't know (`entry-normalize.ts`, `merge-edit.ts`), so older builds pass the icon
along untouched. `partsOf` (`vault/parts.ts`) makes `icon` its own part, so an icon change and a
password change on two devices combine cleanly.

**Icons never cause a conflict.** Two devices setting an icon on the same entry at once would
today turn the whole entry into a conflict, which is far too loud for an icon. `icon` gets its own
combine rule: a user's icon beats an automatic one, otherwise the newer stamp wins. That is a
combine rules change, so it bumps `COMBINE_RULES_VERSION` (`sync/combine.ts`) with a new golden
test.

**Size in the vault.** After base64, encryption and base64 again, a stored icon costs about
5.5 KB of sync data. A thousand of them is about 5.5 MB, well under the mailbox caps (16 MiB a
message, 12 MiB a send part), but past the 4 MiB compaction threshold, so compaction runs more
often. The whole vault is re-encrypted on every save, another reason to skip icons the pack has.

**Where it doesn't go.** The autofill index, the search text and the KDBX export pick fields by
name, so the icon stays out of the content script, the native AutoFill providers and searches.
The portable `.bramble` export copies whole entries and keeps it. So the autofill menu and the
desktop quick-access panel show the site's pack icon, not one saved on the entry; a built-in pick
(just a key) is the cheap one to add to their indexes if that's wanted.

## Not doing: the open tab's icon

The plan was to keep the open tab's icon when a login is saved from a page, without a network
request. Only Chromium can do that (its `_favicon` store, behind the `favicon` permission, which
adds no install warning next to Bramble's access to all sites). Firefox has no such store, and
the mobile and desktop apps have no tab. Dropped on 2026-12-13 so that icons come the same way
everywhere: the pack, the user's own pick, or the fetch below. If a later icon feature needs a
permission that does add a warning, it is an optional permission, requested when the entry is
saved.

## Fetching icons from the site

A setting in General (**Fetch site icons**), per device and off by default. When it's on,
saving a login for a site the pack doesn't cover fetches that site's icon directly from the site:
no proxy, no third-party service. The site only learns that someone loaded its icon: nothing
says the requests come from Bramble. The extension's carry no `Origin` or `Referer` (checked in
Chromium and Firefox) and the browser's own `User-Agent`. Every other app sends the
`User-Agent` of its own web view (`navigator.userAgent`), because its native HTTP would
otherwise name Bramble (Android and iOS) or send none (the desktop). It runs once, on the
device that saved the login, and the result syncs to the others. **Fetch for existing logins** does the same for every login without an icon.

**How it runs.** A save adds the entry's id to a list this device keeps
(`entry-icons/fetch-queue.ts`): saves in the app, and the extension's saves from a page's
prompt, which happen in its background. The open vault works through the list (`useIconFetch`),
fetches each site once (`entry-icons/fetch.ts`), and saves the results ten at a time, each an
edit that syncs (`setIcons`). An entry is tried once, then taken off the list. The ids are
random, so the list says nothing about sites; turning the setting off empties it. A new login
gets an icon, and so does an edited one that has none or now names another site. A fetched icon
for the old site is then replaced, or removed if the new one has none. An icon the user chose is
never touched.

The fetch needs a request that isn't bound by CORS: the extension's own pages (which hold access
to all sites), the desktop app's native side and the mobile apps' native HTTP, all through
`HttpTransport`, which sends no cookies and never follows a redirect by itself. The size and time
caps are `maxBytes` and `timeoutMs` on its requests, and `CAPABILITIES.iconFetch` is on where the
transport honours them. Every platform follows the same rules, so icons come the same way
everywhere. They answer what went wrong in other icon fetchers, which could be made to request
addresses on the user's own network through redirects and through icon links in the page:

- **https only, no cookies,** a short timeout, and at most five requests for one site, redirects
  included. The page is read up to 512 KB and an image up to 256 KB, counted while reading.
- **Only fixed places:** the site's home page, then the icons its `<link rel="icon">` and
  `apple-touch-icon` name, then `/favicon.ico`. A link can point at another site, such as a CDN,
  but only over https. Any page the user opens can already make the browser fetch an https
  address, with cookies; this sends none.
- **A redirect is followed only once it's checked, and at most twice.** The transport hands the
  redirect back with its `Location`, and the fetch asks the new address itself only if it passes
  the same checks as any other: https, and a public host. The browser never follows one: the
  extension's fetch uses `redirect: "manual"`, which hides the `Location`, so the extension reads
  it from its own `webRequest` (`clients/extension/src/redirect-target.ts`; checked in Chromium
  and Firefox that the extension sees its own requests and that the redirect isn't sent; Firefox
  can report it a few ms after the reply). Of the pack's 770 sites, 572 home pages redirect, 563
  of them only to `www.`; the rest mostly to a language page.
- **https keeps it off the local network.** The extension can't see what address a name resolves
  to, so a site's DNS could point at the user's router. A router or printer can't show a valid
  certificate for that name, so the request fails before it is sent. A host that is an IP
  address in any spelling, has no dot, or is a name for the local network (`localhost`,
  `.local`, `.internal`, `.lan`, `.home.arpa` and the like) isn't fetched at all.
- **No icon cache.** The icon goes into the entry, encrypted with the rest of the vault. Which
  sites were fetched isn't kept anywhere else.

If it fails, the entry keeps the letter tile and nothing is shown. The privacy page describes
the setting, in text that switches on with the extension release that has it.

## Picking an icon yourself

In the edit screen, the entry's tile sits left of the name field. Hovering it shows an upload
icon (on a touchscreen, a small badge stays on it); clicking it opens a dialog with two tabs:

- **Upload.** A dashed box to drop an image on, or click to choose one. It goes through the same
  resize and encoding as the others. Tauri's own drop handling is off for the desktop window
  (`dragDropEnabled`), or the box wouldn't get the file on Windows. Files dropped anywhere else,
  and links dropped anywhere but a text field, are ignored (`window-chrome.ts`): the webview would
  open them in place of the app. Behind that, the windows refuse to load anything but the app
  (`navigation.rs`).
- **Built-in.** The whole pack, with a search by name or domain. Stores
  `{ source: "builtin", key }`. The grid is a radio group: one Tab stop, on the icon picked, and
  the arrow keys move and pick, Up and Down by a row. A screen reader hears how many icons match
  the search.

**Set** applies the choice; nothing changes until then. **Remove image** removes the field and
goes back to automatic, and the focus moves on to Set. A screen reader hears an upload or a
removal, which happen away from the focus. No cropping. The image is fitted into the square.

## Handling images safely

Every image that isn't from the pack is untrusted: fetched icons and uploads alike.

- Decode it as an image (`createImageBitmap` or an `<img>`), draw it at 64 px on a canvas and
  store only the re-encoded result. Never store the original bytes.
- Never store SVG. An SVG decoded as an image doesn't run scripts, and only the pixels drawn from
  it are kept.
- Cap the download (256 KB) before decoding, and drop anything that fails to decode.
- Keep only the parts that make the image. The canvas adds more than pixels: Chrome's WebP
  carries a colour profile (`ICCP`, a third of a 64 px icon) and Firefox's PNG a private `deBG`
  chunk. Saving strips them (`cleanIcon` in `entry-icons/icon-bytes.ts`), leaving a PNG's `IHDR`,
  `IDAT` and `IEND` and a WebP's `VP8X`, `ALPH`, `VP8 ` or `VP8L`. Colour profiles, metadata and
  animation, where decoder bugs have often been, never reach the decoder.
- Check a saved icon's bytes before drawing it (`iconBytesOk`, same file): a whole PNG or WebP of
  the type it claims, made of only those parts in their order, 8-bit and not interlaced, no
  bigger than 64 x 64 in its header and in its image data, its lengths matching. Anything else
  draws as if there were no icon. The upload re-encodes, but someone with the
  extension's developer tools open on an unlocked vault can write any bytes into the field, and
  they would sync to every device and be decoded each time the list shows. The check keeps the
  decoder to icon-sized PNG and WebP; it can't stop a file built to exploit a decoder bug within
  those limits (Chrome's WebP with transparency already uses the lossless decoder that the 2023
  WebP bug was in). Saved icons are only drawn in Bramble's own pages, never in a web page.

## Where icons show

- The vault list (`EntryRow.tsx`) and the entry screen, in the app, extension, mobile and desktop.
- The extension's autofill menu, in its iframe (`clients/extension/src/autofill-ui.ts`). The
  background adds each row's icon to the rows it sends, as the custom properties `.site-icon`
  reads (`siteIconVars`), and the iframe draws only that exact shape. The iframe is an extension
  document, so it loads the sheet from the extension's assets. The sheet is not a web-accessible
  resource, because that would let any site detect that Bramble is installed, and the page's own
  request for it is refused (`e2e/extension/picker-iframe.spec.ts`).
- Not the shadow-DOM menu that stands in for the iframe on COEP pages
  (`content/html/dropdown-item.ts`): it sits in the page, so the page's CSP `img-src` could block
  the image and report the block to the page. It keeps the letter tile.
- The desktop quick-access panel (`clients/desktop/src/spotlight.tsx`). Its results come from the
  Rust index, which answers each with a login's site or a card's brand (`index_store.rs`); of a
  passkey it keeps only the relying party.
- Native AutoFill sheets on iOS, Android and macOS come later, if at all.

## Order of work

1. The pack and its build script, the host lookup, and icons in the app and the extension menu.
   This works on its own, with no setting and no network.
2. The `icon` field, its combine rule, and picking an icon yourself.
3. ~~Grabbing the tab's icon in the extension.~~ Dropped, see "Not doing: the open tab's icon".
4. The fetch setting, on each platform. Built everywhere.

Each step updates the help center and the translations.
