// `bramble selftest`: proves a build works on the machine it runs on, through the same code every
// command uses. Creates a vault (in a temporary folder the Rust half makes), saves an entry, locks,
// refuses a wrong password, opens it again and reads the entry back. Release builds run it after
// signing, so a binary that can't do this never ships.

import { emptyEntriesPayload, HybridClock } from "@core/sync";
import { bytesToBase64 } from "@core/util/bytes";
import { buildVaultBytes, wrapPasswordSlot } from "@core/vault/build-vault";
import { createEntriesBlobStore } from "@core/vault/entries-blob";
import { createEntryMutations, vaultEntriesFromPayload } from "@core/vault/entry-mutations";
import { decodeVaultBlob, findPasswordSlot, verifierPrefix } from "@core/vault-format";
import { cliCrypto } from "./adapters/crypto";
import { cliStorage } from "./adapters/storage";

const PASSWORD = "correct horse battery staple";

function check(condition: boolean, what: string): void {
	if (!condition) throw new Error(`selftest: ${what}`);
}

export interface SelftestReport {
	ok: true;
	ms: Record<string, number>;
}

export async function selftest(): Promise<SelftestReport> {
	const ms: Record<string, number> = {};
	const timed = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
		const start = Date.now();
		const out = await run();
		ms[name] = Date.now() - start;
		return out;
	};

	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode("abc")),
	);
	check(bytesToBase64(digest) === "ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=", "SHA-256 of abc");
	check(new URL("../b?x=1", "https://example.com/a/c").href === "https://example.com/b?x=1", "URL");

	await timed("create", async () => {
		await cliCrypto.generateVek();
		const slot = await wrapPasswordSlot(cliCrypto, PASSWORD);
		await cliStorage.writeVaultBlob(
			await buildVaultBytes(cliCrypto, [slot], emptyEntriesPayload()),
		);
	});

	const readDecodedBlob = async () => ({ blob: decodeVaultBlob(await cliStorage.readVaultBlob()) });
	const clock = new HybridClock("selftest");
	const mutations = createEntryMutations({
		crypto: cliCrypto,
		storage: cliStorage,
		autofill: { setIndex: async () => {} } as never,
		readDecodedBlob,
		clock: async () => clock,
	});
	await timed("save", async () => {
		const empty = vaultEntriesFromPayload(emptyEntriesPayload(), []);
		const state = { ...empty, diskSeen: (await readDecodedBlob()).blob.entriesCiphertext };
		await mutations.add(state, {
			type: "login",
			name: "Example",
			username: "me",
			password: "hunter2",
			urls: ["https://example.com"],
		});
	});
	await cliCrypto.lock();
	check(await cliCrypto.isLocked(), "locks");

	const slot = findPasswordSlot((await readDecodedBlob()).blob);
	check(slot !== null, "has a password slot");
	const unwrap = (password: string) =>
		cliCrypto.unwrapVekPassword({
			password,
			saltB64: bytesToBase64(slot?.salt ?? new Uint8Array()),
			slotIdB64: bytesToBase64(slot?.slotId ?? new Uint8Array()),
			verifierB64: bytesToBase64(slot?.verifier ?? new Uint8Array()),
			wrapIvB64: bytesToBase64(slot?.wrapIv ?? new Uint8Array()),
			wrappedVekB64: bytesToBase64(slot?.wrappedVek ?? new Uint8Array()),
			magicVersion: verifierPrefix(),
		});
	check(!(await unwrap("wrong password")), "refuses a wrong password");
	check(await timed("unlock", () => unwrap(PASSWORD)), "unlocks with the right one");

	const names = await timed("open", async () => {
		const store = createEntriesBlobStore({
			crypto: cliCrypto,
			storage: cliStorage,
			readDecodedBlob,
		});
		const payload = await store.readEntriesPayload();
		const plain = await cliCrypto.decryptEntries(payload.entries);
		return plain.map((p) => (p ? (JSON.parse(p) as { name: string }).name : null));
	});
	check(names.length === 1 && names[0] === "Example", "reads the entry back");
	await cliCrypto.lock();
	return { ok: true, ms };
}
