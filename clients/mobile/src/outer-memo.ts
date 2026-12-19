import type { VekEncrypted } from "@core/adapters/crypto";

export interface OuterCrypto {
	encrypt(plaintext: string): Promise<VekEncrypted>;
	decrypt(iv: string, ciphertext: string): Promise<string>;
}

export const MEMO_FROM = 64 * 1024;

const PROBE = "bramble outer-layer memo";
const KEPT = 2;

/**
 * The vault's outer layer, the last two versions sealed or opened, while its key is loaded. On Android each pass of
 * a 2,000-entry vault across the bridge takes seconds, and one open has several readers. The entries
 * inside stay sealed. The native side can change the key without this module (autofill's unlock,
 * biometric unlock), so a small probe sealed under the key shows on every use that it is still loaded,
 * and a lock forgets everything, even work in flight.
 */
export function createOuterMemo(native: OuterCrypto) {
	type Held = { iv: string; ciphertext: string; plaintext: Promise<string>; probe?: VekEncrypted };
	// Newest first. Two, so a read of the version a write is replacing keeps the new one.
	let held: Held[] = [];
	let epoch = 0;
	const find = (iv: string, ciphertext: string) =>
		held.find((h) => h.iv === iv && h.ciphertext === ciphertext);
	const drop = (h: Held) => {
		held = held.filter((x) => x !== h);
	};
	const put = (h: Held) => {
		held = [h, ...held.filter((x) => x.iv !== h.iv || x.ciphertext !== h.ciphertext)].slice(
			0,
			KEPT,
		);
	};

	const sealProbe = () => native.encrypt(PROBE).catch(() => null);
	const opensProbe = (probe: VekEncrypted) =>
		native.decrypt(probe.iv, probe.ciphertext).then(
			(p) => p === PROBE,
			() => false,
		);

	/** Hold what was sealed or opened, if the key from before is still the key now. */
	async function keep(
		from: number,
		probe: VekEncrypted | null,
		iv: string,
		ciphertext: string,
		plaintext: string,
	) {
		if (probe && (await opensProbe(probe)) && epoch === from) {
			put({ iv, ciphertext, plaintext: Promise.resolve(plaintext), probe });
		}
	}

	return {
		async decrypt(iv: string, ciphertext: string): Promise<string> {
			if (ciphertext.length < MEMO_FROM) return native.decrypt(iv, ciphertext);
			const known = find(iv, ciphertext);
			if (known) {
				// No probe yet: in flight, so opening under the key loaded now.
				if (!known.probe || (await opensProbe(known.probe))) return known.plaintext;
				drop(known);
			}
			const from = epoch;
			// Sealed before the decrypt, so a probe that still opens after it says the key never changed.
			const probe = sealProbe();
			const inFlight = {
				iv,
				ciphertext,
				plaintext: probe.then(() => native.decrypt(iv, ciphertext)),
			};
			put(inFlight);
			try {
				const opened = await inFlight.plaintext;
				await keep(from, await probe, iv, ciphertext, opened);
				return opened;
			} finally {
				drop(inFlight);
			}
		},
		async encrypt(plaintext: string): Promise<VekEncrypted> {
			if (plaintext.length < MEMO_FROM) return native.encrypt(plaintext);
			const from = epoch;
			const probe = await sealProbe();
			const sealed = await native.encrypt(plaintext);
			await keep(from, probe, sealed.iv, sealed.ciphertext, plaintext);
			return sealed;
		},
		/** On lock: nothing stays, and nothing in flight is kept. */
		clear() {
			epoch++;
			held = [];
		},
	};
}
