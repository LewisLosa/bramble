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
import { type Host, setHost, type UrlParts } from "../host";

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
};

/** In a test file's top level or a beforeAll: the web layer runs against Node's primitives. */
export function useTestHost(): void {
	setHost(nodeHost);
}
