import { describe, expect, it } from "vitest";
import { useTestHost } from "../testing/node-host";
import { CliSubtleCrypto, getRandomValues, randomUUID } from "./crypto";

useTestHost();

const subtle = new CliSubtleCrypto();
const text = (s: string) => new TextEncoder().encode(s);
const hex = (b: ArrayBuffer) =>
	Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string) =>
	new Uint8Array(h.match(/../g)?.map((x) => Number.parseInt(x, 16)) ?? []);

async function rejection(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		return (e as { name: string }).name;
	}
	return "resolved";
}

describe("digest", () => {
	it("hashes with SHA-2", async () => {
		expect(hex(await subtle.digest("SHA-256", text("abc")))).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
		expect(hex(await subtle.digest({ name: "sha-512" }, new Uint8Array()))).toBe(
			"cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e",
		);
	});

	it("refuses SHA-1", async () => {
		expect(await rejection(subtle.digest("SHA-1", text("abc")))).toBe("NotSupportedError");
	});
});

describe("HMAC", () => {
	// RFC 4231, test case 2.
	it("signs and verifies", async () => {
		const key = await subtle.importKey(
			"raw",
			text("Jefe"),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign", "verify"],
		);
		const data = text("what do ya want for nothing?");
		const mac = await subtle.sign("HMAC", key, data);
		expect(hex(mac)).toBe("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
		expect(await subtle.verify("HMAC", key, mac, data)).toBe(true);
		const bad = new Uint8Array(mac);
		bad[0] = (bad[0] as number) ^ 1;
		expect(await subtle.verify("HMAC", key, bad, data)).toBe(false);
	});

	it("exports a key only when it was imported extractable", async () => {
		const raw = text("secret");
		const open = await subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, true, [
			"sign",
		]);
		expect(new Uint8Array(await subtle.exportKey("raw", open))).toEqual(raw);
		const closed = await subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, [
			"sign",
		]);
		expect(await rejection(subtle.exportKey("raw", closed))).toBe("InvalidAccessError");
	});
});

describe("HKDF", () => {
	// RFC 5869, test case 1.
	it("derives bits", async () => {
		const key = await subtle.importKey(
			"raw",
			fromHex("0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b"),
			"HKDF",
			false,
			["deriveBits"],
		);
		const bits = await subtle.deriveBits(
			{
				name: "HKDF",
				hash: "SHA-256",
				salt: fromHex("000102030405060708090a0b0c"),
				info: fromHex("f0f1f2f3f4f5f6f7f8f9"),
			},
			key,
			336,
		);
		expect(hex(bits)).toBe(
			"3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
		);
	});

	it("refuses lengths that aren't whole bytes, and extractable keys", async () => {
		const key = await subtle.importKey("raw", text("k"), "HKDF", false, ["deriveBits"]);
		const alg = { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: new Uint8Array() };
		expect(await rejection(subtle.deriveBits(alg, key, 12))).toBe("OperationError");
		expect(await rejection(subtle.importKey("raw", text("k"), "HKDF", true, ["deriveBits"]))).toBe(
			"SyntaxError",
		);
	});
});

describe("AES-GCM", () => {
	// The GCM spec's test case 2.
	it("matches the spec vector", async () => {
		const key = await subtle.importKey("raw", new Uint8Array(16), "AES-GCM", false, [
			"encrypt",
			"decrypt",
		]);
		const sealed = await subtle.encrypt(
			{ name: "AES-GCM", iv: new Uint8Array(12) },
			key,
			new Uint8Array(16),
		);
		expect(hex(sealed)).toBe("0388dace60b6a392f328c2b971b2fe78ab6e47d42cec13bdf53a67b21257bddf");
	});

	it("round-trips with additional data and refuses any change", async () => {
		const key = await subtle.importKey(
			"raw",
			new Uint8Array(32).fill(7),
			{ name: "AES-GCM" },
			false,
			["encrypt", "decrypt"],
		);
		const iv = new Uint8Array(12).fill(9);
		const sealed = await subtle.encrypt(
			{ name: "AES-GCM", iv, additionalData: text("hdr") },
			key,
			text("secret"),
		);
		const opened = await subtle.decrypt(
			{ name: "AES-GCM", iv, additionalData: text("hdr") },
			key,
			sealed,
		);
		expect(new TextDecoder().decode(opened)).toBe("secret");
		expect(
			await rejection(
				subtle.decrypt({ name: "AES-GCM", iv, additionalData: text("other") }, key, sealed),
			),
		).toBe("OperationError");
		const flipped = new Uint8Array(sealed);
		flipped[0] = (flipped[0] as number) ^ 1;
		expect(
			await rejection(
				subtle.decrypt({ name: "AES-GCM", iv, additionalData: text("hdr") }, key, flipped),
			),
		).toBe("OperationError");
	});

	it("refuses what core never uses", async () => {
		const key = await subtle.importKey("raw", new Uint8Array(16), "AES-GCM", false, ["encrypt"]);
		const data = new Uint8Array(1);
		expect(
			await rejection(subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(16) }, key, data)),
		).toBe("NotSupportedError");
		expect(
			await rejection(
				subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(12), tagLength: 96 }, key, data),
			),
		).toBe("NotSupportedError");
	});
});

describe("keys", () => {
	it("are used only for their algorithm and usages", async () => {
		const aes = await subtle.importKey("raw", new Uint8Array(16), "AES-GCM", false, ["encrypt"]);
		expect(await rejection(subtle.sign("HMAC", aes as never, text("x")))).toBe(
			"InvalidAccessError",
		);
		expect(
			await rejection(
				subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(12) }, aes, new Uint8Array(17)),
			),
		).toBe("InvalidAccessError");
		expect(
			await rejection(subtle.importKey("raw", text("k"), "HMAC" as never, false, ["encrypt"])),
		).toBe("SyntaxError");
	});

	it("refuses other formats and algorithms", async () => {
		expect(await rejection(subtle.importKey("jwk", {}, "HKDF", false, ["deriveBits"]))).toBe(
			"NotSupportedError",
		);
		expect(
			await rejection(subtle.importKey("raw", text("k"), "RSA-OAEP", false, ["encrypt"])),
		).toBe("NotSupportedError");
		expect(await rejection(subtle.generateKey())).toBe("NotSupportedError");
	});

	it("keep the raw bytes off the key object", async () => {
		const key = await subtle.importKey(
			"raw",
			text("hidden"),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		);
		expect(JSON.stringify(key)).not.toContain("hidden");
		expect(Object.values(key).some((v) => v instanceof Uint8Array)).toBe(false);
	});
});

describe("randomness", () => {
	it("fills integer arrays in place, within the limit", () => {
		const a = new Uint32Array(8);
		expect(getRandomValues(a)).toBe(a);
		expect(a.some((x) => x !== 0)).toBe(true);
		expect(() => getRandomValues(new Uint8Array(65_537))).toThrow(/65536/);
		expect(() => getRandomValues(new Float32Array(4) as never)).toThrow(/integer/);
	});

	it("makes version 4 UUIDs", () => {
		const id = randomUUID();
		expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(randomUUID()).not.toBe(id);
	});
});
