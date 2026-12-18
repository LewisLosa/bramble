// `crypto`: getRandomValues, randomUUID, and the part of SubtleCrypto core uses, over the Rust half
// (src-rust/src/web/crypto.rs).
//
// Raw keys only: digest; HMAC sign and verify; HKDF deriveBits; AES-GCM encrypt and decrypt with a
// 96-bit IV and a 128-bit tag. Anything else rejects with NotSupportedError, so a new use in core
// fails loudly instead of computing something else. See docs/cli.md, "The runtime".

import { host } from "../host";
import { toArrayBuffer, toBytes } from "./bytes";

type Name = "HMAC" | "HKDF" | "AES-GCM";
type Usage = "encrypt" | "decrypt" | "sign" | "verify" | "deriveBits" | "deriveKey";

interface Algorithm {
	name: string;
	hash?: string | { name: string };
	[key: string]: unknown;
}

const USAGES: Record<Name, readonly Usage[]> = {
	HMAC: ["sign", "verify"],
	HKDF: ["deriveBits", "deriveKey"],
	"AES-GCM": ["encrypt", "decrypt"],
};

function fail(name: string, message: string): DOMException {
	return new DOMException(message, name);
}

function algorithmOf(identifier: string | Algorithm): Algorithm {
	return typeof identifier === "string" ? { name: identifier } : identifier;
}

function nameOf(identifier: string | Algorithm): Name {
	const name = algorithmOf(identifier).name.toUpperCase();
	if (name === "HMAC" || name === "HKDF" || name === "AES-GCM") return name;
	throw fail("NotSupportedError", `${algorithmOf(identifier).name} is not supported here`);
}

function hashOf(algorithm: Algorithm): string {
	const hash = algorithm.hash;
	if (hash === undefined) throw new TypeError(`${algorithm.name} needs a hash`);
	return (typeof hash === "string" ? hash : hash.name).toUpperCase();
}

/** The raw bytes stay off the key object, where code holding the key can't simply read them. */
const rawKeys = new WeakMap<CliCryptoKey, Uint8Array>();

export class CliCryptoKey {
	readonly type = "secret";

	constructor(
		readonly algorithm: { name: Name; hash?: { name: string }; length?: number },
		readonly extractable: boolean,
		readonly usages: Usage[],
		raw: Uint8Array,
	) {
		rawKeys.set(this, raw);
	}
}

function use(key: unknown, name: Name, usage: Usage): Uint8Array {
	const raw = key instanceof CliCryptoKey ? rawKeys.get(key) : undefined;
	if (!raw || !(key instanceof CliCryptoKey)) throw new TypeError("expected a CryptoKey");
	if (key.algorithm.name !== name) {
		throw fail("InvalidAccessError", `this key is for ${key.algorithm.name}, not ${name}`);
	}
	if (!key.usages.includes(usage)) {
		throw fail("InvalidAccessError", `this key can't be used to ${usage}`);
	}
	return raw;
}

export class CliSubtleCrypto {
	async digest(algorithm: string | Algorithm, data: unknown): Promise<ArrayBuffer> {
		const name = algorithmOf(algorithm).name.toUpperCase();
		return toArrayBuffer(host().digest(name, toBytes(data)));
	}

	async importKey(
		format: string,
		keyData: unknown,
		algorithm: string | Algorithm,
		extractable: boolean,
		usages: Usage[],
	): Promise<CliCryptoKey> {
		if (format !== "raw") throw fail("NotSupportedError", `${format} keys are not supported here`);
		const name = nameOf(algorithm);
		const bad = usages.find((u) => !USAGES[name].includes(u));
		if (bad) throw fail("SyntaxError", `${name} keys can't be used to ${bad}`);
		if (name === "HKDF" && extractable) throw fail("SyntaxError", "HKDF keys can't be extractable");
		const raw = toBytes(keyData).slice();
		if (raw.length === 0) throw fail("DataError", "the key is empty");
		const alg = algorithmOf(algorithm);
		const shape =
			name === "HMAC"
				? { name, hash: { name: hashOf(alg) }, length: raw.length * 8 }
				: name === "AES-GCM"
					? { name, length: raw.length * 8 }
					: { name };
		return new CliCryptoKey(shape, extractable, [...usages], raw);
	}

	async exportKey(format: string, key: CliCryptoKey): Promise<ArrayBuffer> {
		if (format !== "raw") throw fail("NotSupportedError", `${format} keys are not supported here`);
		if (!key.extractable) throw fail("InvalidAccessError", "this key is not extractable");
		return toArrayBuffer((rawKeys.get(key) as Uint8Array).slice());
	}

	async sign(
		algorithm: string | Algorithm,
		key: CliCryptoKey,
		data: unknown,
	): Promise<ArrayBuffer> {
		const raw = use(key, nameOf(algorithm), "sign");
		return toArrayBuffer(host().hmacSign(key.algorithm.hash?.name as string, raw, toBytes(data)));
	}

	async verify(
		algorithm: string | Algorithm,
		key: CliCryptoKey,
		signature: unknown,
		data: unknown,
	): Promise<boolean> {
		const raw = use(key, nameOf(algorithm), "verify");
		const hash = key.algorithm.hash?.name as string;
		return host().hmacVerify(hash, raw, toBytes(data), toBytes(signature));
	}

	async deriveBits(algorithm: Algorithm, key: CliCryptoKey, length: number): Promise<ArrayBuffer> {
		const raw = use(key, nameOf(algorithm), "deriveBits");
		if (!Number.isInteger(length) || length <= 0 || length % 8 !== 0) {
			throw fail("OperationError", "HKDF length must be a positive multiple of 8");
		}
		const okm = host().hkdf(
			hashOf(algorithm),
			raw,
			toBytes(algorithm.salt),
			toBytes(algorithm.info),
			length / 8,
		);
		return toArrayBuffer(okm);
	}

	async encrypt(algorithm: Algorithm, key: CliCryptoKey, data: unknown): Promise<ArrayBuffer> {
		const raw = use(key, nameOf(algorithm), "encrypt");
		const { iv, aad } = gcmParams(algorithm);
		return toArrayBuffer(host().aesGcmEncrypt(raw, iv, aad, toBytes(data)));
	}

	async decrypt(algorithm: Algorithm, key: CliCryptoKey, data: unknown): Promise<ArrayBuffer> {
		const raw = use(key, nameOf(algorithm), "decrypt");
		const { iv, aad } = gcmParams(algorithm);
		return toArrayBuffer(host().aesGcmDecrypt(raw, iv, aad, toBytes(data)));
	}

	async generateKey(): Promise<never> {
		throw fail("NotSupportedError", "generateKey is not supported here");
	}

	async deriveKey(): Promise<never> {
		throw fail("NotSupportedError", "deriveKey is not supported here");
	}

	async wrapKey(): Promise<never> {
		throw fail("NotSupportedError", "wrapKey is not supported here");
	}

	async unwrapKey(): Promise<never> {
		throw fail("NotSupportedError", "unwrapKey is not supported here");
	}
}

function gcmParams(algorithm: Algorithm): { iv: Uint8Array; aad: Uint8Array } {
	if (algorithm.tagLength !== undefined && algorithm.tagLength !== 128) {
		throw fail("NotSupportedError", "only 128-bit AES-GCM tags are supported here");
	}
	if (algorithm.iv === undefined) throw new TypeError("AES-GCM needs an iv");
	return { iv: toBytes(algorithm.iv), aad: toBytes(algorithm.additionalData) };
}

const INTEGER_ARRAYS = [
	Int8Array,
	Uint8Array,
	Uint8ClampedArray,
	Int16Array,
	Uint16Array,
	Int32Array,
	Uint32Array,
	BigInt64Array,
	BigUint64Array,
];

export function getRandomValues<T extends ArrayBufferView>(array: T): T {
	if (!INTEGER_ARRAYS.some((type) => array instanceof type)) {
		throw fail("TypeMismatchError", "getRandomValues needs an integer typed array");
	}
	if (array.byteLength > 65_536) {
		throw fail("QuotaExceededError", "getRandomValues fills at most 65536 bytes");
	}
	new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(
		host().randomBytes(array.byteLength),
	);
	return array;
}

export function randomUUID(): string {
	const b = host().randomBytes(16);
	b[6] = ((b[6] as number) & 0x0f) | 0x40;
	b[8] = ((b[8] as number) & 0x3f) | 0x80;
	const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const cliCrypto = { getRandomValues, randomUUID, subtle: new CliSubtleCrypto() };
