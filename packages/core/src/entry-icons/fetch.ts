// Fetching a site's icon from the site itself, for a user who turned it on. See docs/entry-icons.md,
// "Fetching icons from the site". The rules are what keep a site from steering the request: https
// only, no cookies (the transport's), fixed places, a redirect followed only once it is checked
// and only twice, a few requests, and caps on time and size.

import type { HttpResponse, HttpTransport } from "../adapters/http";
import { base64ToBytes } from "../util/bytes";
import { ICON_SIZE } from "./icon-bytes";
import type { EntryIconType } from "./saved";

export const PAGE_MAX_BYTES = 512 * 1024;
export const IMAGE_MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 8000;
/** Every request for one site, redirects included: its page, two of the icons it names, and
 *  `/favicon.ico`, with room for the page's redirect to `www.`. */
const MAX_REQUESTS = 5;
const MAX_LINKS = 2;
/** The most redirects followed from one address. */
export const MAX_REDIRECTS = 2;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export interface FetchedIcon {
	type: EntryIconType;
	data: string;
}

export interface IconFetchDeps {
	http: HttpTransport;
	/** Decode an image and re-encode it as a saved icon (`encodeIcon`); throws when it can't. */
	encode(image: Blob): Promise<FetchedIcon>;
}

/** Names only a local network knows, which a site's DNS could also point at a local address. */
const LOCAL_SUFFIXES = [
	"localhost",
	"local",
	"internal",
	"lan",
	"home",
	"corp",
	"intranet",
	"private",
	"home.arpa",
];

/** `host` as the fetch would ask for it, or null when it isn't a public name: an IP address,
 *  a single label, or a name for the local network. */
export function fetchableHost(host: string): string | null {
	let name: string;
	try {
		// The URL parser writes any IPv4 spelling (`0x7f.1`, `127.1`) the one way.
		name = new URL(`https://${host.trim()}/`).hostname.replace(/\.$/, "");
	} catch {
		return null;
	}
	const labels = name.split(".");
	if (labels.length < 2 || name.startsWith("[") || /^\d+$/.test(labels.at(-1) ?? "")) return null;
	return LOCAL_SUFFIXES.some((s) => name === s || name.endsWith(`.${s}`)) ? null : name;
}

/**
 * The icons a page names, best first: `<link rel="icon">` and `apple-touch-icon`, over https or
 * inline as a `data:` URL. The best is the smallest that is still as big as a saved icon, then the
 * largest of the rest. A `<base>` is ignored, so links resolve against the page fetched.
 */
export function iconLinks(html: string, page: URL): URL[] {
	const doc = new DOMParser().parseFromString(html, "text/html");
	const found = new Map<string, number>();
	for (const link of doc.querySelectorAll("link[rel][href]")) {
		const rel = (link.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
		const touch = rel.includes("apple-touch-icon") || rel.includes("apple-touch-icon-precomposed");
		if (!touch && !rel.includes("icon")) continue;
		let url: URL;
		try {
			url = new URL(link.getAttribute("href") ?? "", page);
		} catch {
			continue;
		}
		if (url.protocol !== "https:" && url.protocol !== "data:") continue;
		found.set(url.href, Math.max(found.get(url.href) ?? 0, linkSize(link, url, touch)));
	}
	const rank = (size: number) => (size >= ICON_SIZE ? size : 1e6 - size);
	return [...found].sort(([, a], [, b]) => rank(a) - rank(b)).map(([href]) => new URL(href));
}

/** The side a link says its icon has: the largest of its `sizes`, a touch icon's usual 180, or
 *  a large one for a drawing that scales. 0 when it doesn't say. */
function linkSize(link: Element, url: URL, touch: boolean): number {
	const sizes = (link.getAttribute("sizes") ?? "").toLowerCase();
	if (sizes.split(/\s+/).includes("any")) return 1024;
	const sides = [...sizes.matchAll(/(\d+)x(\d+)/g)].map((m) =>
		Math.max(Number(m[1]), Number(m[2])),
	);
	if (sides.length > 0) return Math.max(...sides);
	if (touch) return 180;
	const type = link.getAttribute("type") ?? "";
	return type.includes("svg") || url.pathname.endsWith(".svg") ? 1024 : 0;
}

/** The user agent of the app's own browser engine, so a request says no more than a browser's
 *  would. Native HTTP would otherwise name Bramble (the phones) or send none (the desktop). */
function browserLike(): Record<string, string> | undefined {
	const agent = globalThis.navigator?.userAgent;
	return agent ? { "user-agent": agent } : undefined;
}

/** The site's icon, encoded as a saved icon, or null when none could be had. */
export async function fetchSiteIcon(
	host: string,
	deps: IconFetchDeps,
): Promise<FetchedIcon | null> {
	const site = fetchableHost(host);
	if (!site) return null;
	let left = MAX_REQUESTS;

	/** The reply from `url`, or from where it redirects when each step passes the same checks;
	 *  `url` is where the reply came from. */
	async function get(
		start: URL,
		maxBytes: number,
	): Promise<{ res: HttpResponse; url: URL } | null> {
		let url = start;
		for (let redirects = 0; ; redirects++) {
			if (left <= 0 || url.protocol !== "https:" || fetchableHost(url.hostname) !== url.hostname) {
				return null;
			}
			left--;
			let res: HttpResponse;
			try {
				res = await deps.http.send({
					method: "GET",
					url: url.href,
					headers: browserLike(),
					maxBytes,
					timeoutMs: TIMEOUT_MS,
					redirectTarget: true,
				});
			} catch {
				return null;
			}
			if (res.ok) return { res, url };
			// The browser's fetch shows a redirect as an opaque 0; the extension adds where it points.
			const location = res.status === 0 || REDIRECTS.has(res.status) ? res.headers?.location : "";
			if (!location || redirects >= MAX_REDIRECTS) return null;
			try {
				url = new URL(location, url);
			} catch {
				return null;
			}
		}
	}

	async function image(url: URL): Promise<FetchedIcon | null> {
		let blob: Blob | null;
		if (url.protocol === "data:") {
			blob = fromDataUrl(url.href);
		} else {
			const reply = await get(url, IMAGE_MAX_BYTES);
			blob = reply ? asImage(reply.res) : null;
		}
		if (!blob) return null;
		try {
			return await deps.encode(blob);
		} catch {
			return null;
		}
	}

	const home = await get(new URL(`https://${site}/`), PAGE_MAX_BYTES);
	if (home) {
		const html = new TextDecoder().decode(home.res.body);
		for (const link of iconLinks(html, home.url).slice(0, MAX_LINKS)) {
			const icon = await image(link);
			if (icon) return icon;
		}
	}
	return image(new URL("/favicon.ico", home?.url ?? `https://${site}/`));
}

/** A reply's bytes as an image the decoder can take. An SVG needs its type to draw at all. */
function asImage(res: HttpResponse): Blob {
	const declared = (res.headers?.["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
	const head = new TextDecoder().decode(res.body.subarray(0, 256)).trimStart();
	const svg = declared === "image/svg+xml" || /^(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(head);
	const type = svg ? "image/svg+xml" : declared.startsWith("image/") ? declared : "";
	return new Blob([res.body as BlobPart], type ? { type } : {});
}

/** An inline icon's bytes, within the same cap as a fetched one. */
function fromDataUrl(href: string): Blob | null {
	const match = /^data:([^;,]*)((?:;[^;,]*)*?)(;base64)?,(.*)$/is.exec(href);
	if (!match) return null;
	const [, type = "", , base64, payload = ""] = match;
	if (!type.toLowerCase().startsWith("image/")) return null;
	let bytes: Uint8Array;
	try {
		bytes = base64
			? base64ToBytes(decodeURIComponent(payload))
			: new TextEncoder().encode(decodeURIComponent(payload));
	} catch {
		return null;
	}
	return bytes.length > IMAGE_MAX_BYTES
		? null
		: new Blob([bytes as BlobPart], { type: type.toLowerCase() });
}
