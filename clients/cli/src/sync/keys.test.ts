import { DEVICE_KEYPAIR_KEY, SIGNING_KEY_KEY } from "@core/sync/host/device-keys";
import { syncKeyRecordKey } from "@core/sync/sync-key-seal";
import { afterEach, describe, expect, it } from "vitest";
import { type Host, setHost } from "../host";
import { memoryStorage } from "../testing/memory-storage";
import { createCliSyncKeys, createFolderSyncKeys } from "./keys";

const vek = (fill: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(fill)));

function setup(open: { id?: string; vek?: string } = {}) {
	const storage = memoryStorage();
	let made = 0;
	const keys = createCliSyncKeys({
		storage,
		openVaultId: () => open.id,
		exportVek: async () => {
			if (!open.vek) throw new Error("locked");
			return open.vek;
		},
		syncCrypto: {
			handshake_generate_keypair: async () => {
				made++;
				return { privateKey: `noise-${made}`, publicKey: `NOISE-${made}` };
			},
			roster_sig_generate_key: async () => {
				made++;
				return { secretKey: `seed-${made}`, publicKey: `SIG-${made}` };
			},
		},
	});
	return { storage, keys, open };
}

describe("the CLI's sync keys", () => {
	it("makes a vault's keys once, sealed, and opens them again under its VEK", async () => {
		const { storage, keys } = setup({ id: "v1", vek: vek(1) });
		const first = await keys.deviceKeypair("v1");
		expect(await keys.deviceKeypair("v1")).toEqual(first);
		const record = storage.meta.get(syncKeyRecordKey("device", "v1")) as Record<string, unknown>;
		expect(record.publicKey).toBe(first.publicKey);
		expect(JSON.stringify(record)).not.toContain(first.privateKey);
	});

	it("keeps each vault's keys apart", async () => {
		const s = setup({ id: "v1", vek: vek(1) });
		const one = await s.keys.signingKeypair("v1");
		s.open.id = "v2";
		s.open.vek = vek(2);
		const two = await s.keys.signingKeypair("v2");
		expect(two.publicKey).not.toBe(one.publicKey);
	});

	it("holds keys made before their vault has a VEK, and seals them once it opens", async () => {
		const s = setup();
		const joining = await s.keys.deviceKeypair("new");
		expect(s.storage.meta.has(syncKeyRecordKey("device", "new"))).toBe(false);
		expect(await s.keys.publicKey("device", "new")).toBe(joining.publicKey);

		s.open.id = "new";
		s.open.vek = vek(3);
		await s.keys.settle("new");
		expect(s.storage.meta.has(syncKeyRecordKey("device", "new"))).toBe(true);
		expect(await s.keys.deviceKeypair("new")).toEqual(joining);
	});

	it("reads a public key while locked, but opens nothing", async () => {
		const s = setup({ id: "v1", vek: vek(1) });
		const { publicKey } = await s.keys.deviceKeypair("v1");
		s.open.vek = undefined;
		expect(await s.keys.publicKey("device", "v1")).toBe(publicKey);
		await expect(s.keys.deviceKeypair("v1")).rejects.toThrow("locked");
	});

	it("never makes a new key for a vault in a group, nor one that won't open", async () => {
		const s = setup({ id: "v1", vek: vek(1) });
		s.storage.meta.set("sync.group:v1", { groupKey: "k" });
		await expect(s.keys.deviceKeypair("v1")).rejects.toThrow("sync key can't be read");

		const t = setup({ id: "v2", vek: vek(2) });
		await t.keys.signingKeypair("v2");
		t.open.vek = vek(9);
		await expect(t.keys.signingKeypair("v2")).rejects.toThrow("signing key can't be read");
	});

	it("forgets a vault's keys", async () => {
		const s = setup({ id: "v1", vek: vek(1) });
		const before = await s.keys.deviceKeypair("v1");
		await s.keys.clear("v1");
		expect(await s.keys.publicKey("device", "v1")).toBeNull();
		expect((await s.keys.deviceKeypair("v1")).publicKey).not.toBe(before.publicKey);
	});
});

describe("the keys for the folder in use", () => {
	/** The desktop app's credential store, through the Rust half's `secure_*` commands. */
	function credentialStore(held: Record<string, unknown> = {}) {
		const store = new Map(Object.entries(held).map(([k, v]) => [k, JSON.stringify(v)]));
		const asked: string[] = [];
		setHost({
			invoke: async (command: string, argsJson: string) => {
				const { key, value } = JSON.parse(argsJson) as { key: string; value?: string };
				asked.push(`${command} ${key}`);
				if (command === "secure_get") return JSON.stringify(store.get(key) ?? null);
				if (command === "secure_set") store.set(key, value as string);
				if (command === "secure_delete") store.delete(key);
				return "null";
			},
		} as unknown as Host);
		return { store, asked };
	}

	function folder(
		shared: boolean,
		open: { id?: string; vek?: string } = { id: "v1", vek: vek(1) },
	) {
		const storage = memoryStorage();
		let made = 0;
		const make = async () => {
			made++;
			return made;
		};
		const keys = createFolderSyncKeys({
			storage,
			openVaultId: () => open.id,
			exportVek: async () => open.vek ?? "",
			sharedWithDesktop: async () => shared,
			syncCrypto: {
				handshake_generate_keypair: async () => {
					const n = await make();
					return { privateKey: `noise-${n}`, publicKey: `NOISE-${n}` };
				},
				roster_sig_generate_key: async () => {
					const n = await make();
					return { secretKey: `seed-${n}`, publicKey: `SIG-${n}` };
				},
				roster_sign: async () => "sig",
				roster_admission_public_key: async () => "adm",
				roster_admission_sign: async () => "adm-sig",
			},
		});
		return { storage, keys };
	}

	afterEach(() => setHost(undefined));

	it("in the desktop app's folder, are the app's: one pair for every vault, in its store", async () => {
		const { store } = credentialStore();
		const { storage, keys } = folder(true);
		const device = await keys.deviceKeypair("v1");
		expect(await keys.deviceKeypair("v2")).toEqual(device);
		expect(JSON.parse(store.get(DEVICE_KEYPAIR_KEY) as string)).toEqual(device);
		await keys.signingKeypair("v1");
		expect(store.has(SIGNING_KEY_KEY)).toBe(true);
		// Nothing of this app's own beside the vault.
		expect([...storage.meta.keys()].filter((k) => k.startsWith("sync."))).toEqual([]);
	});

	it("in the desktop app's folder, reads the keys the app made", async () => {
		const desktop = { privateKey: "theirs", publicKey: "THEIRS" };
		credentialStore({ [DEVICE_KEYPAIR_KEY]: desktop });
		const { keys } = folder(true);
		expect(await keys.publicKey("device", "v1")).toBe("THEIRS");
		expect(await keys.deviceKeypair("v1")).toEqual(desktop);
	});

	it("in its own folder, are this app's per vault, and never touch the credential store", async () => {
		const { asked } = credentialStore();
		const { storage, keys } = folder(false);
		await keys.deviceKeypair("v1");
		expect(storage.meta.has(syncKeyRecordKey("device", "v1"))).toBe(true);
		expect(asked).toEqual([]);
	});
});
