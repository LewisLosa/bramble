import type { VaultCrypto } from "@core/wasm";
import { describe, expect, it, vi } from "vitest";

// Control the NativeCrypto plugin that registerPlugin() returns at import time.
const native = vi.hoisted(() => ({
	mailboxId: vi.fn(async () => ({ value: "id" })),
	mailboxSeal: vi.fn(async () => ({ value: "sealed" })),
	mailboxOpen: vi.fn(async () => ({ value: "opened" })),
	pairingPakeStart: vi.fn(async () => ({ value: "Y" })),
	pairingPakeFinish: vi.fn(async () => ({ value: "T" })),
	pairingPakeVerify: vi.fn(async () => ({ value: true })),
	shortCodeKemKeypair: vi.fn(async () => ({ value: "EK" })),
	shortCodeKemSeal: vi.fn(async () => ({ value: { kem: "C", sealed: "S" } })),
	shortCodeKemOpen: vi.fn(async () => ({ value: "full" })),
	handshakeStartInitiator: vi.fn(async (_o: object) => ({ sessionId: 3, message: "M" })),
	handshakeStartResponder: vi.fn(async (_o: object) => ({ value: 4 })),
	unwrapVekPassword: vi.fn(async (): Promise<{ value: boolean }> => ({ value: true })),
	// The outer layer's key check opens what it seals; nothing here needs real crypto.
	encryptWithVek: vi.fn(async ({ plaintext }: { plaintext: string }) => ({
		iv: "iv",
		ciphertext: plaintext,
	})),
	decryptWithVek: vi.fn(async ({ ciphertextB64 }: { ciphertextB64: string }) => ({
		value: ciphertextB64,
	})),
	lock: vi.fn(async () => {}),
	generateVek: vi.fn(async () => "V"),
	unlockWithVek: vi.fn(async (_o: object) => {}),
	rotateVek: vi.fn(async () => "V"),
	unwrapVekWebauthn: vi.fn(async (_o: object) => ({ value: true })),
	encryptEntries: vi.fn(async (_o: object) => ({
		values: [{ ciphertext: "c", iv: "i", wrappedDek: "w", dekIv: "d" }],
	})),
}));
vi.mock("@capacitor/core", () => ({ registerPlugin: () => native }));

const { loadNativeCrypto, nativeSyncCrypto } = await import("./native-crypto");
const { MEMO_FROM } = await import("./outer-memo");
const { UnlockWaitError } = await import("@core/adapters/crypto");

describe("native crypto: mailbox", () => {
	it("sends the mailbox calls to the native plugin by name and returns their value", async () => {
		const m = await loadNativeCrypto();
		expect(await m.mailbox_id("G")).toBe("id");
		expect(await m.mailbox_seal("G", "A", "P")).toBe("sealed");
		expect(await m.mailbox_open("G", "A", "S")).toBe("opened");
		expect(native.mailboxId).toHaveBeenCalledWith({ groupKeyB64: "G" });
		expect(native.mailboxSeal).toHaveBeenCalledWith({ groupKeyB64: "G", aad: "A", plaintext: "P" });
		expect(native.mailboxOpen).toHaveBeenCalledWith({ groupKeyB64: "G", aad: "A", sealedB64: "S" });
	});
});

describe("native crypto: entries", () => {
	it("seals a whole vault's entries in one call to the native plugin", async () => {
		const m = await loadNativeCrypto();
		expect(await m.encrypt_entries?.(["{}"])).toEqual([
			{ ciphertext: "c", iv: "i", wrappedDek: "w", dekIv: "d" },
		]);
		expect(native.encryptEntries).toHaveBeenCalledWith({ plaintextJsons: ["{}"] });
	});
});

describe("native crypto: the outer layer", () => {
	const vault = "x".repeat(MEMO_FROM);
	const vaultDecrypts = () =>
		native.decryptWithVek.mock.calls.filter(([o]) => o.ciphertextB64 === vault).length;

	it.each([
		["generate_vek", (m: VaultCrypto) => m.generate_vek()],
		["unlock_with_vek", (m: VaultCrypto) => m.unlock_with_vek("V")],
		["rotate_vek", (m: VaultCrypto) => m.rotate_vek()],
		[
			"unwrap_vek_password",
			(m: VaultCrypto) => m.unwrap_vek_password("pw", "s", "i", "v", "w", "k", new Uint8Array()),
		],
		[
			"unwrap_vek_webauthn",
			(m: VaultCrypto) => m.unwrap_vek_webauthn("h", "i", "v", "w", "k", new Uint8Array()),
		],
	])("is decrypted again after %s, which can load another key", async (_name, load) => {
		const m = await loadNativeCrypto();
		await m.lock();
		native.decryptWithVek.mockClear();
		await m.decrypt_with_vek("iv", vault);
		await m.decrypt_with_vek("iv", vault);
		expect(vaultDecrypts()).toBe(1);
		await load(m);
		await m.decrypt_with_vek("iv", vault);
		expect(vaultDecrypts()).toBe(2);
	});
});

describe("native crypto: pairing exchange", () => {
	it("sends the exchange to the native plugin with named arguments and returns its value", async () => {
		expect(await nativeSyncCrypto.pairing_pake_start(7, "pw", "salt", "S", true)).toBe("Y");
		expect(await nativeSyncCrypto.pairing_pake_finish(7, "peer")).toBe("T");
		expect(await nativeSyncCrypto.pairing_pake_verify(7, "tag")).toBe(true);
		expect(native.pairingPakeStart).toHaveBeenCalledWith({
			sessionId: 7,
			password: "pw",
			saltB64: "salt",
			ownStaticB64: "S",
			initiator: true,
		});
		expect(native.pairingPakeFinish).toHaveBeenCalledWith({ sessionId: 7, peerMessageB64: "peer" });
		expect(native.pairingPakeVerify).toHaveBeenCalledWith({ sessionId: 7, peerTagB64: "tag" });
	});
});

describe("native crypto: short code seal", () => {
	it("sends the seal to the native plugin with named arguments and returns its value", async () => {
		expect(await nativeSyncCrypto.short_code_kem_keypair(7)).toBe("EK");
		expect(await nativeSyncCrypto.short_code_kem_seal(8, "EK", "full")).toEqual({
			kem: "C",
			sealed: "S",
		});
		expect(await nativeSyncCrypto.short_code_kem_open(7, "C", "S")).toBe("full");
		expect(native.shortCodeKemKeypair).toHaveBeenCalledWith({ sessionId: 7 });
		expect(native.shortCodeKemSeal).toHaveBeenCalledWith({
			sessionId: 8,
			ekB64: "EK",
			plaintext: "full",
		});
		expect(native.shortCodeKemOpen).toHaveBeenCalledWith({
			sessionId: 7,
			kemB64: "C",
			sealedB64: "S",
		});
	});
});

describe("native crypto: KK start", () => {
	it("hands the plugin the pre-shared key when there is one, and no key otherwise", async () => {
		expect(await nativeSyncCrypto.handshake_start_initiator("P", "R", "K")).toEqual({
			sessionId: 3,
			message: "M",
		});
		expect(await nativeSyncCrypto.handshake_start_responder("P", "R", "K")).toBe(4);
		const withKey = { localPrivB64: "P", remotePubB64: "R", pskB64: "K" };
		expect(native.handshakeStartInitiator.mock.lastCall?.[0]).toStrictEqual(withKey);
		expect(native.handshakeStartResponder.mock.lastCall?.[0]).toStrictEqual(withKey);

		await nativeSyncCrypto.handshake_start_initiator("P", "R");
		await nativeSyncCrypto.handshake_start_responder("P", "R");
		const without = { localPrivB64: "P", remotePubB64: "R" };
		expect(native.handshakeStartInitiator.mock.lastCall?.[0]).toStrictEqual(without);
		expect(native.handshakeStartResponder.mock.lastCall?.[0]).toStrictEqual(without);
	});
});

describe("native crypto: password unwrap", () => {
	const unwrap = async () =>
		(await loadNativeCrypto()).unwrap_vek_password(
			"pw",
			"s",
			"i",
			"v",
			"w",
			"k",
			new Uint8Array([1]),
		);

	it("returns the plugin's answer", async () => {
		native.unwrapVekPassword.mockResolvedValueOnce({ value: false });
		expect(await unwrap()).toBe(false);
	});

	// Android counts wrong tries and refuses the next until a wait has passed (UnlockAttempts.kt).
	it("turns a refused try into how long to wait", async () => {
		native.unwrapVekPassword.mockRejectedValueOnce(
			Object.assign(new Error("Too many tries"), { code: "UNLOCK_WAIT", data: { waitMs: 30_000 } }),
		);
		const e = await unwrap().catch((e: unknown) => e);
		expect(e).toBeInstanceOf(UnlockWaitError);
		expect((e as InstanceType<typeof UnlockWaitError>).waitMs).toBe(30_000);
	});

	it("passes every other failure through", async () => {
		const boom = Object.assign(new Error("boom"), { code: "OTHER" });
		native.unwrapVekPassword.mockRejectedValueOnce(boom);
		await expect(unwrap()).rejects.toBe(boom);
	});
});
