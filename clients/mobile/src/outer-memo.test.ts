import { describe, expect, it } from "vitest";
import { createOuterMemo, MEMO_FROM } from "./outer-memo";

/** The native session: one key at a time, which the native side can swap or drop on its own. */
function fakeNative() {
	const s = {
		key: "A" as string | null,
		seq: 0,
		decrypts: [] as string[],
		encrypts: [] as string[],
		beforeDecrypt: undefined as (() => void) | undefined,
		afterDecrypt: undefined as (() => void) | undefined,
		async encrypt(plaintext: string) {
			s.encrypts.push(plaintext);
			if (s.key === null) throw new Error("locked");
			const iv = `iv${s.seq++}`;
			return { iv, ciphertext: `${s.key}|${iv}|${plaintext}` };
		},
		async decrypt(iv: string, ciphertext: string) {
			s.decrypts.push(ciphertext);
			if (ciphertext.length >= MEMO_FROM) s.beforeDecrypt?.();
			if (s.key === null) throw new Error("locked");
			const [key, sealedIv, ...rest] = ciphertext.split("|");
			if (key !== s.key || sealedIv !== iv) throw new Error("wrong key");
			if (ciphertext.length >= MEMO_FROM) s.afterDecrypt?.();
			return rest.join("|");
		},
	};
	return s;
}

const big = (tag: string) => `${tag}${"x".repeat(MEMO_FROM)}`;
const bigDecrypts = (n: ReturnType<typeof fakeNative>) =>
	n.decrypts.filter((c) => c.length >= MEMO_FROM).length;

describe("the outer layer, remembered while its key is loaded", () => {
	it("decrypts the same vault once for several readers", async () => {
		const n = fakeNative();
		const memo = createOuterMemo(n);
		const sealed = await n.encrypt(big("v1"));
		for (let i = 0; i < 3; i++)
			expect(await memo.decrypt(sealed.iv, sealed.ciphertext)).toBe(big("v1"));
		expect(bigDecrypts(n)).toBe(1);
	});

	it("shares a decrypt still in flight", async () => {
		const n = fakeNative();
		const memo = createOuterMemo(n);
		const sealed = await n.encrypt(big("v1"));
		const all = await Promise.all([1, 2, 3].map(() => memo.decrypt(sealed.iv, sealed.ciphertext)));
		expect(all).toEqual([big("v1"), big("v1"), big("v1")]);
		expect(bigDecrypts(n)).toBe(1);
	});

	it("knows what it just sealed, so reading it back needs no decrypt", async () => {
		const n = fakeNative();
		const memo = createOuterMemo(n);
		const sealed = await memo.encrypt(big("v2"));
		expect(await memo.decrypt(sealed.iv, sealed.ciphertext)).toBe(big("v2"));
		expect(bigDecrypts(n)).toBe(0);
	});

	it("never answers for a key that isn't loaded any more", async () => {
		const n = fakeNative();
		const memo = createOuterMemo(n);
		const sealed = await n.encrypt(big("v1"));
		await memo.decrypt(sealed.iv, sealed.ciphertext);
		n.key = "B"; // the native side unlocked another vault, without this module
		await expect(memo.decrypt(sealed.iv, sealed.ciphertext)).rejects.toThrow("wrong key");
		n.key = "A";
		expect(await memo.decrypt(sealed.iv, sealed.ciphertext)).toBe(big("v1"));
	});

	it("never answers once the native side locked on its own", async () => {
		const n = fakeNative();
		const memo = createOuterMemo(n);
		const sealed = await n.encrypt(big("v1"));
		await memo.decrypt(sealed.iv, sealed.ciphertext);
		n.key = null;
		await expect(memo.decrypt(sealed.iv, sealed.ciphertext)).rejects.toThrow("locked");
	});

	it("forgets on lock, even a decrypt that was in flight", async () => {
		const n = fakeNative();
		const memo = createOuterMemo(n);
		const sealed = await n.encrypt(big("v1"));
		const inFlight = memo.decrypt(sealed.iv, sealed.ciphertext);
		memo.clear();
		expect(await inFlight).toBe(big("v1"));
		await memo.decrypt(sealed.iv, sealed.ciphertext);
		expect(bigDecrypts(n)).toBe(2);
	});

	it("forgets a seal that was in flight on lock", async () => {
		const n = fakeNative();
		const memo = createOuterMemo(n);
		const sealing = memo.encrypt(big("v2"));
		memo.clear();
		const sealed = await sealing;
		await memo.decrypt(sealed.iv, sealed.ciphertext);
		expect(bigDecrypts(n)).toBe(1);
	});

	it("keeps nothing when the key changed while it was decrypting", async () => {
		const n = fakeNative();
		const memo = createOuterMemo(n);
		n.key = "B";
		const other = await n.encrypt(big("b1"));
		n.key = "A";
		n.beforeDecrypt = () => {
			n.key = "B";
		};
		expect(await memo.decrypt(other.iv, other.ciphertext)).toBe(big("b1"));
		n.beforeDecrypt = undefined;
		n.key = "A";
		await expect(memo.decrypt(other.iv, other.ciphertext)).rejects.toThrow("wrong key");
	});

	// The roster host's check that the loaded key opens a vault before a merge writes it reads here.
	it("gives a reader that joins a decrypt nothing once the key changed after it", async () => {
		const n = fakeNative();
		const memo = createOuterMemo(n);
		const sealed = await n.encrypt(big("a1"));
		let joined: Promise<string> | undefined;
		n.afterDecrypt = () => {
			n.afterDecrypt = undefined;
			n.key = "B"; // a join loads its group's key, not through lock
			joined = memo.decrypt(sealed.iv, sealed.ciphertext);
		};
		expect(await memo.decrypt(sealed.iv, sealed.ciphertext)).toBe(big("a1"));
		await expect(joined).rejects.toThrow("wrong key");
	});

	it("keeps nothing from a decrypt that failed", async () => {
		const n = fakeNative();
		const memo = createOuterMemo(n);
		const sealed = await n.encrypt(big("v1"));
		n.key = "B";
		await expect(memo.decrypt(sealed.iv, sealed.ciphertext)).rejects.toThrow("wrong key");
		n.key = "A";
		expect(await memo.decrypt(sealed.iv, sealed.ciphertext)).toBe(big("v1"));
	});

	// A sync round can read the version a write is replacing; that mustn't push out the new one.
	it("keeps the version before the latest too", async () => {
		const n = fakeNative();
		const memo = createOuterMemo(n);
		const one = await n.encrypt(big("v1"));
		const two = await n.encrypt(big("v2"));
		await memo.decrypt(one.iv, one.ciphertext);
		await memo.decrypt(two.iv, two.ciphertext);
		expect(await memo.decrypt(one.iv, one.ciphertext)).toBe(big("v1"));
		expect(await memo.decrypt(two.iv, two.ciphertext)).toBe(big("v2"));
		expect(bigDecrypts(n)).toBe(2);
	});

	it("keeps two versions, not more", async () => {
		const n = fakeNative();
		const memo = createOuterMemo(n);
		const [one, two, three] = [
			await n.encrypt(big("v1")),
			await n.encrypt(big("v2")),
			await n.encrypt(big("v3")),
		];
		for (const v of [one, two, three, one]) await memo.decrypt(v.iv, v.ciphertext);
		expect(bigDecrypts(n)).toBe(4);
	});

	it("forgets both on lock", async () => {
		const n = fakeNative();
		const memo = createOuterMemo(n);
		const one = await n.encrypt(big("v1"));
		const two = await n.encrypt(big("v2"));
		await memo.decrypt(one.iv, one.ciphertext);
		await memo.decrypt(two.iv, two.ciphertext);
		memo.clear();
		await memo.decrypt(one.iv, one.ciphertext);
		await memo.decrypt(two.iv, two.ciphertext);
		expect(bigDecrypts(n)).toBe(4);
	});

	it("passes small values straight through, with no probe", async () => {
		const n = fakeNative();
		const memo = createOuterMemo(n);
		const sealed = await memo.encrypt("small");
		expect(await memo.decrypt(sealed.iv, sealed.ciphertext)).toBe("small");
		expect(await memo.decrypt(sealed.iv, sealed.ciphertext)).toBe("small");
		expect(n.encrypts).toEqual(["small"]);
		expect(n.decrypts).toHaveLength(2);
	});
});
