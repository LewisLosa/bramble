/**
 * A stored website with its scheme. A bare host (`example.com`, `nas.local:5000`) is read as
 * https; left alone, `URL` throws on the first and takes `nas.local` for the second's scheme.
 */
export function withScheme(url: string): string {
	return /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`;
}

/** Whether what is sent to `url` crosses the network unencrypted: plain http to anything but this
 * device. */
export function isPlainHttp(url: string): boolean {
	try {
		const { protocol, hostname } = new URL(url);
		return protocol === "http:" && !/^(localhost|\[::1\]|127(\.\d+){3})$/.test(hostname);
	} catch {
		return false;
	}
}

/**
 * The link "open website" follows for a stored website, or null when it isn't http(s): an app
 * URI, a typo, or a `javascript:`/`file:` value that must never become a clickable link.
 */
export function launchableUrl(url: string): string | null {
	try {
		const parsed = new URL(withScheme(url.trim()));
		return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
	} catch {
		return null;
	}
}

/**
 * A stored website as shown: the site, which must never be cut short, and what follows it. As
 * written, except that a user name in front of the host is dropped: `https://bank.example@evil.test`
 * opens evil.test.
 */
export function websiteParts(url: string): [site: string, rest: string] {
	try {
		const { username, password, protocol, host, pathname, search, hash } = new URL(withScheme(url));
		if (username || password) return [`${protocol}//${host}`, pathname + search + hash];
	} catch {
		// Not an address: shown as written.
	}
	const site = /^(?:[a-z][a-z0-9+.-]*:\/\/)?[^/?#\\]*/i.exec(url)?.[0] ?? "";
	return [site, url.slice(site.length)];
}

/** The schemes a Link field opens. Mirrored by the desktop's `open_link`. See docs/custom-fields.md. */
export const LINK_SCHEMES: readonly string[] = [
	"http",
	"https",
	"mailto",
	"tel",
	"sms",
	"ssh",
	"sftp",
	"ftp",
	"gopher",
	"geo",
	"matrix",
	"xmpp",
	"irc",
	"ircs",
];

const EMAIL = /^[^\s@/:]+@[^\s@/]+\.[^\s@/]+$/;
const PHONE = /^\+[\d\s().-]{4,}$/;
const SCHEME = /^([a-z][a-z0-9+.-]*):(\d?)/i;
const BARE_HOST = /^[\p{L}\p{N}][\p{L}\p{N}.-]*(?::\d+)?(?:[/?#]\S*)?$/u;

/**
 * What a Link field's value opens, or null when it opens nothing: an address becomes mailto:, a
 * number starting with + becomes tel:, a bare host https://, and a scheme off LINK_SCHEMES never
 * opens. A host and port (`nas.local:5000`) is a host, not a scheme.
 */
export function linkTarget(value: string): string | null {
	const v = value.trim();
	let candidate: string;
	const scheme = SCHEME.exec(v);
	if (EMAIL.test(v)) candidate = `mailto:${v}`;
	else if (PHONE.test(v)) candidate = `tel:${v.replace(/\s/g, "")}`;
	else if (scheme && (LINK_SCHEMES.includes((scheme[1] ?? "").toLowerCase()) || !scheme[2]))
		candidate = v;
	else return BARE_HOST.test(v) ? launchableUrl(v) : null;
	try {
		const url = new URL(candidate);
		return LINK_SCHEMES.includes(url.protocol.slice(0, -1)) ? url.href : null;
	} catch {
		return null;
	}
}

/** Whether a login's website box can hold `value`: a full URL, or a bare host read as https. */
export function isWebsite(value: string): boolean {
	const v = value.trim();
	if (BARE_HOST.test(v)) return launchableUrl(v) !== null;
	try {
		return SCHEME.test(v) && new URL(v).href !== "";
	} catch {
		return false;
	}
}

/** A stored website as an HTTPS URL with no embedded credentials. */
export function secureUrl(url: string): URL | undefined {
	const href = launchableUrl(url);
	if (!href) return;
	const parsed = new URL(href);
	if (parsed.protocol === "https:" && !parsed.username && !parsed.password) return parsed;
}
