/**
 * How an outbound request actually reaches the network on this platform.
 *
 * Absent from a `Platform` means the webview can simply `fetch`, which is the dev browser. The
 * extension's pages hold `<all_urls>`, which bypasses CORS, so theirs is `fetch` too, plus where a
 * redirect points when asked (clients/extension/src/redirect-target.ts). The desktop and
 * mobile provide one, because their webviews cannot reach an arbitrary provider at all: no S3
 * endpoint, WebDAV server, or CORS-less API grants anything to `tauri://localhost` or
 * `capacitor://localhost`.
 *
 * Two rules hold in every implementation, the native ones included, and they are why this is an
 * interface rather than a per-platform `fetch` wrapper:
 *
 * - **No ambient cookies.** The only credential is the header the caller set. A browser session
 *   for the same host has already outranked an `Authorization` header here once (1255ab7b, where
 *   an open Nextcloud tab made correct WebDAV credentials surface as a 401).
 * - **No redirect following.** A redirect out of an API call means the session was rejected and
 *   the destination is an HTML login page with no CORS, so chasing it turns a clean "bad key"
 *   into an opaque failure. A 3xx comes back as itself, with its `location`, and a caller that
 *   does want to follow one checks where it points first (a site's icon, entry-icons/fetch.ts).
 *
 * See docs/email-aliases.md and docs/cloud-storage-backups.md.
 */
export interface HttpTransport {
	send(req: HttpRequest): Promise<HttpResponse>;
}

/**
 * What a transport throws when the platform stopped the request itself, rather than the network
 * or the server failing it: iOS ran out of the background time it gives an app that was left.
 * Nothing is wrong with the destination, so callers treat it as "try again", never as a failure
 * to back off from.
 */
export const TRANSFER_INTERRUPTED = "transfer/interrupted";

/** A request the OS won't send, as the `code` a native transport rejects with: plain http where only
 * https is allowed, or a server certificate this device doesn't trust. No retry changes either. */
export type TransportRefusal = "https_required" | "untrusted_certificate";

export function transportRefusal(e: unknown): TransportRefusal | null {
	const code = (e as { code?: unknown } | null)?.code;
	return code === "https_required" || code === "untrusted_certificate" ? code : null;
}

export interface HttpRequest {
	method: string;
	url: string;
	headers?: Record<string, string>;
	/** Bytes in hand, or a body too large to hold, read on demand (see HttpBodySource). */
	body?: Uint8Array | HttpBodySource;
	/** The reply is a whole backup, which a restore downloads and which has no size limit. Any
	 * other reply is an API answer, a listing or a mailbox message, and a transport may refuse one
	 * past a limit of its own rather than hold whatever a server sends (the desktop's: 32 MiB). */
	archive?: boolean;
	/** The most reply bytes to read: past it the request fails, counted as they arrive. For a reply
	 *  from a host that isn't one of the user's services (a site's icon), where nothing else bounds
	 *  what comes back. Honoured where `CAPABILITIES.iconFetch` is on. */
	maxBytes?: number;
	/** Give up after this many milliseconds. Honoured where `maxBytes` is. */
	timeoutMs?: number;
	/** The caller follows a redirect itself, so a reply to one must say where it points, as the
	 *  `location` header. Native transports always do; the extension looks it up only when asked,
	 *  since the browser's fetch hides it. */
	redirectTarget?: boolean;
}

/** What a transport throws when a reply runs past `maxBytes`. */
export class ReplyTooLargeError extends Error {
	constructor() {
		super("the reply is larger than allowed");
	}
}

/**
 * A request body read on demand, for the one request that cannot be split: a WebDAV PUT of a
 * large backup (WebDAV has no standard way to upload in parts). Every transport must send one
 * whole without holding it, each in its own way: the browser builds a Blob a piece at a time,
 * the desktop streams it through Rust, mobile spools it to a file the native side sends.
 */
export interface HttpBodySource {
	size: number;
	read(offset: number, length: number): Promise<Uint8Array>;
	/** Where the bytes already sit on this device, when they do (an export a native core wrote):
	 * a shell can then hand the file on rather than copy it back through the webview. */
	path?: string;
}

/** How much of a body source is read at a time. */
const BODY_CHUNK = 4 * 1024 * 1024;

/** Assemble a body source into a Blob, one chunk at a time. Each chunk becomes a Blob of its own
 * before the next is read, so the browser holds the bytes and this script holds one chunk. */
export async function bodyToBlob(body: HttpBodySource): Promise<Blob> {
	const parts: Blob[] = [];
	for (let at = 0; at < body.size; at += BODY_CHUNK) {
		parts.push(new Blob([(await body.read(at, Math.min(BODY_CHUNK, body.size - at))) as BlobPart]));
	}
	return new Blob(parts);
}

/** Body arrives whole: these are API replies and vault blobs, never a stream. */
export interface HttpResponse {
	status: number;
	ok: boolean;
	body: Uint8Array;
	/** Response headers, names lower-cased, where the transport carries them. */
	headers?: Record<string, string>;
}

/**
 * The default, for platforms that can reach a provider from the process they run in.
 *
 * `redirect: "manual"` surfaces a redirect as an opaque response with status 0 rather than a
 * 3xx, so callers distinguishing the two should treat 0 as a redirect as well. A native
 * transport, having no opaque responses, returns the real status instead.
 */
export const fetchTransport: HttpTransport = {
	async send({ method, url, headers, body, maxBytes, timeoutMs }) {
		const res = await fetch(url, {
			method,
			headers,
			body: (body && !(body instanceof Uint8Array) ? await bodyToBlob(body) : body) as
				| BodyInit
				| undefined,
			credentials: "omit",
			redirect: "manual",
			...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
		});
		return {
			status: res.status,
			ok: res.ok,
			body:
				maxBytes === undefined
					? new Uint8Array(await res.arrayBuffer())
					: await readUpTo(res, maxBytes),
			headers: Object.fromEntries(res.headers),
		};
	},
};

/** A reply's body, refused as soon as it passes `max` bytes rather than once it has all arrived. */
async function readUpTo(res: Response, max: number): Promise<Uint8Array> {
	if (Number(res.headers.get("content-length")) > max) {
		await res.body?.cancel();
		throw new ReplyTooLargeError();
	}
	const parts: Uint8Array[] = [];
	let size = 0;
	const reader = res.body?.getReader();
	for (;;) {
		const chunk = await reader?.read();
		if (!chunk || chunk.done) break;
		size += chunk.value.length;
		if (size > max) {
			await reader?.cancel();
			throw new ReplyTooLargeError();
		}
		parts.push(chunk.value);
	}
	const out = new Uint8Array(size);
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}
