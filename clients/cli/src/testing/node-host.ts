// A host built from Node's own crypto and URL, for the web layer's tests under vitest. The same
// tests run inside the real binary against the Rust primitives (scripts/build-conformance.ts swaps
// this module for conformance/real-host.ts), so both halves answer to one set of expectations.

import {
	type CipherGCMTypes,
	createCipheriv,
	createDecipheriv,
	createHash,
	createHmac,
	hkdfSync,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";
import { type Host, setHost, type UrlParts, type WsEvent } from "../host";

const HASHES: Record<string, string> = {
	"SHA-256": "sha256",
	"SHA-384": "sha384",
	"SHA-512": "sha512",
};

function hashOf(name: string): string {
	const hash = HASHES[name.toUpperCase()];
	if (!hash) throw new DOMException(`hash ${name}`, "NotSupportedError");
	return hash;
}

function partsOf(u: URL): UrlParts {
	const {
		href,
		origin,
		protocol,
		username,
		password,
		host,
		hostname,
		port,
		pathname,
		search,
		hash,
	} = u;
	return {
		href,
		origin,
		protocol,
		username,
		password,
		host,
		hostname,
		port,
		pathname,
		search,
		hash,
	};
}

function gcm(key: Uint8Array, iv: Uint8Array): CipherGCMTypes {
	if (iv.length !== 12) throw new DOMException("IV", "NotSupportedError");
	if (key.length !== 16 && key.length !== 32) throw new DOMException("key", "NotSupportedError");
	return key.length === 16 ? "aes-128-gcm" : "aes-256-gcm";
}

const sleeps = new Map<number, () => void>();

/** Node's own WebSocket client stands in for the agent's: events queued in order, as Rust does. */
interface NodeSocket {
	socket: WebSocket;
	events: WsEvent[];
	waiting: ((event: WsEvent) => void) | null;
}
const sockets = new Map<number, NodeSocket>();
let nextSocket = 0;

function queue(entry: NodeSocket, event: WsEvent): void {
	if (entry.waiting) {
		const deliver = entry.waiting;
		entry.waiting = null;
		deliver(event);
	} else {
		entry.events.push(event);
	}
}

const nodeHost: Host = {
	utf8Encode: (text) => new TextEncoder().encode(text),
	utf8Decode: (bytes, fatal, ignoreBom) => {
		try {
			return new TextDecoder("utf-8", { fatal, ignoreBOM: ignoreBom }).decode(bytes);
		} catch {
			throw new TypeError("The encoded data was not valid utf-8");
		}
	},
	randomBytes: (length) => new Uint8Array(randomBytes(length)),
	digest: (hash, data) => new Uint8Array(createHash(hashOf(hash)).update(data).digest()),
	hmacSign: (hash, key, data) =>
		new Uint8Array(createHmac(hashOf(hash), key).update(data).digest()),
	hmacVerify: (hash, key, data, signature) => {
		const mac = createHmac(hashOf(hash), key).update(data).digest();
		return mac.length === signature.length && timingSafeEqual(mac, signature);
	},
	hkdf: (hash, ikm, salt, info, length) =>
		new Uint8Array(hkdfSync(hashOf(hash), ikm, salt, info, length)),
	aesGcmEncrypt: (key, iv, aad, data) => {
		const c = createCipheriv(gcm(key, iv), key, iv);
		c.setAAD(aad);
		const body = Buffer.concat([c.update(data), c.final()]);
		return new Uint8Array(Buffer.concat([body, c.getAuthTag()]));
	},
	aesGcmDecrypt: (key, iv, aad, data) => {
		try {
			const d = createDecipheriv(gcm(key, iv), key, iv);
			d.setAAD(aad);
			d.setAuthTag(data.subarray(data.length - 16));
			return new Uint8Array(
				Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]),
			);
		} catch {
			throw new DOMException("AES-GCM decryption failed", "OperationError");
		}
	},
	urlParse: (input, base) => {
		try {
			return partsOf(new URL(input, base));
		} catch {
			throw new TypeError(`Invalid URL: ${input}`);
		}
	},
	urlSet: (href, component, value) => {
		const u = new URL(href);
		(u as unknown as Record<string, string>)[component] = value;
		return partsOf(u);
	},
	formParse: (query) => [...new URLSearchParams(query)],
	formSerialize: (pairsJson) =>
		new URLSearchParams(JSON.parse(pairsJson) as [string, string][]).toString(),
	log: () => {},
	sleep: (id, ms) =>
		new Promise((resolve) => {
			const timer = setTimeout(() => {
				sleeps.delete(id);
				resolve(true);
			}, ms);
			sleeps.set(id, () => {
				clearTimeout(timer);
				resolve(false);
			});
		}),
	cancelSleep: (id) => {
		sleeps.get(id)?.();
		sleeps.delete(id);
	},
	invoke: async (command) => {
		throw new Error(`no command ${command} in these tests`);
	},
	wsOpen: (url) =>
		new Promise((resolve, reject) => {
			const socket = new WebSocket(url);
			socket.binaryType = "arraybuffer";
			const id = ++nextSocket;
			const entry: NodeSocket = { socket, events: [], waiting: null };
			socket.onopen = () => {
				sockets.set(id, entry);
				resolve(id);
			};
			socket.onerror = () => reject(new Error(`couldn't connect to ${url}`));
			socket.onmessage = (ev) =>
				queue(
					entry,
					typeof ev.data === "string"
						? { type: "text", data: ev.data }
						: { type: "binary", data: new Uint8Array(ev.data as ArrayBuffer) },
				);
			socket.onclose = (ev) =>
				queue(entry, { type: "close", code: ev.code, reason: ev.reason, clean: ev.wasClean });
		}),
	wsNext: (id) => {
		const entry = sockets.get(id);
		if (!entry) return Promise.reject(new Error(`no WebSocket ${id}`));
		const event = entry.events.shift();
		const next = event
			? Promise.resolve(event)
			: new Promise<WsEvent>((resolve) => {
					entry.waiting = resolve;
				});
		return next.then((e) => {
			if (e.type === "close") sockets.delete(id);
			return e;
		});
	},
	wsSend: async (id, data) => {
		sockets.get(id)?.socket.send(typeof data === "string" ? data : new Uint8Array(data));
	},
	wsClose: async (id, code, reason) => {
		sockets.get(id)?.socket.close(code ?? 1000, reason);
	},
};

/** In a test file's top level or a beforeAll: the web layer runs against Node's primitives. */
export function useTestHost(): void {
	setHost(nodeHost);
}
