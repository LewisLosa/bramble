import { afterEach, describe, expect, it } from "vitest";
import { type Host, setHost } from "../host";
import { cliCrypto } from "./crypto";
import { cliStorage } from "./storage";

interface Call {
	command: string;
	args: Record<string, unknown>;
	bytes?: Uint8Array;
}

/** Records every invoke and answers from `replies` (JSON, or bytes as they are). */
function fakeHost(replies: Record<string, unknown> = {}): Call[] {
	const calls: Call[] = [];
	setHost({
		invoke: async (command: string, argsJson: string, bytes?: Uint8Array) => {
			calls.push({ command, args: JSON.parse(argsJson), bytes });
			const reply = replies[command] ?? null;
			return reply instanceof Uint8Array ? reply : JSON.stringify(reply);
		},
	} as unknown as Host);
	return calls;
}

afterEach(() => setHost(undefined));

describe("storage", () => {
	it("sends a vault's bytes beside the JSON, never inside it", async () => {
		const calls = fakeHost();
		const blob = new Uint8Array([1, 2, 3]);
		await cliStorage.writeVaultBlob(blob, "v1");
		expect(calls).toEqual([
			{ command: "storage_write_vault", args: { vaultId: "v1" }, bytes: blob },
		]);
	});

	it("reads bytes back as bytes, and a missing backup as null", async () => {
		fakeHost({ storage_read_vault: new Uint8Array([9]) });
		expect(await cliStorage.readVaultBlob("v1")).toEqual(new Uint8Array([9]));
		expect(await cliStorage.readVaultBackup?.("v1")).toBeNull();
	});

	it("reads absent metadata as undefined and tells subscribers about writes", async () => {
		const calls = fakeHost();
		expect(await cliStorage.getMeta("k")).toBeUndefined();
		let told = 0;
		const stop = cliStorage.subscribeMeta?.("k", () => told++);
		await cliStorage.setMeta("k", { a: 1 });
		await cliStorage.removeMeta("k");
		stop?.();
		await cliStorage.setMeta("k", 2);
		expect(told).toBe(2);
		expect(calls.map((c) => c.command)).toEqual([
			"storage_get_meta",
			"storage_set_meta",
			"storage_remove_meta",
			"storage_set_meta",
		]);
	});
});

describe("crypto", () => {
	it("passes the verifier prefix as plain numbers", async () => {
		const calls = fakeHost({ crypto_unwrap_vek_password: true });
		const ok = await cliCrypto.unwrapVekPassword({
			password: "pw",
			saltB64: "s",
			slotIdB64: "i",
			verifierB64: "v",
			wrapIvB64: "w",
			wrappedVekB64: "k",
			magicVersion: new Uint8Array([86, 76, 84, 49]),
		});
		expect(ok).toBe(true);
		expect(calls[0]?.args.magicVersion).toEqual([86, 76, 84, 49]);
	});

	it("tells lock listeners only after the Rust side has locked", async () => {
		const calls = fakeHost();
		const seen: string[] = [];
		const stop = cliCrypto.onExternalLock(() => seen.push(calls.at(-1)?.command ?? "none"));
		await cliCrypto.lock();
		stop();
		await cliCrypto.lock();
		expect(seen).toEqual(["crypto_lock"]);
	});

	it("refuses what the command-line app leaves out, loudly", async () => {
		fakeHost();
		await expect(async () => cliCrypto.rotateVek()).rejects.toThrow(/command-line app/);
		await expect(async () => cliCrypto.passkeyPrfEval("", "")).rejects.toThrow(/Passkeys/);
	});
});
