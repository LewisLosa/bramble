/** @vitest-environment happy-dom */
import { act, cleanup, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Platform } from "../context/PlatformContext";
import { clearOverrides, setOverride } from "../dev-flags";
import { DEVICE_ID_KEY } from "../sync/device-clock";
import {
	type EntriesPayload,
	encodeEntriesPayload,
	type SyncedSettings,
} from "../sync/entries-payload";
import { syncKeyFor } from "../sync/sync-keys";
import { passwordSlot } from "../test/vault-fixtures";
import { mountVault } from "../test/vault-harness";
import { base64ToBytes, bytesToBase64 } from "../util/bytes";
import type { StoredKeyLabel } from "../vault/slot-policy";
import { REMOVED, recordFor, unlockKeySetting } from "../vault/unlock-keys";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import {
	browserBackend,
	setWebauthnBackend,
	setWebauthnRpId,
	type WebauthnBackend,
} from "../vault/webauthn-ceremony";
import {
	decodeVaultBlob,
	encodeVaultBlob,
	LEN_HMAC_SECRET_SALT,
	LEN_SLOT_ID,
	LEN_VERIFIER,
	LEN_WRAP_IV,
	LEN_WRAPPED_VEK,
	SLOT_KIND_WEBAUTHN,
	type Slot,
	type WebauthnSlot,
} from "../vault-format";

// A security key added on one device unlocks on every device of the group: it travels as a record
// in the synced settings, and each device writes the records into its own file. The file format is
// real here and the crypto is a pass-through, so what lands on disk is what a device would read.
// See docs/security-key-sync.md.

const LABELS = "pref.securityKeyLabels";
const MASTER = { password: "master-pw" };
const NEW_SLOT_ID = bytesToBase64(new Uint8Array(LEN_SLOT_ID).fill(9));

const fill = (n: number, v: number) => new Uint8Array(n).fill(v);
const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

function key(v: number): WebauthnSlot {
	return {
		kind: SLOT_KIND_WEBAUTHN,
		slotId: fill(LEN_SLOT_ID, v),
		credentialId: fill(24, v + 1),
		salt: fill(LEN_HMAC_SECRET_SALT, v + 2),
		verifier: fill(LEN_VERIFIER, v + 3),
		wrapIv: fill(LEN_WRAP_IV, v + 4),
		wrappedVek: fill(LEN_WRAPPED_VEK, v + 5),
	};
}
const id = (slot: WebauthnSlot) => bytesToBase64(slot.slotId);
const KEY = key(0x20);

const travelling = (over: Partial<StoredKeyLabel> = {}): StoredKeyLabel => ({
	label: "YubiKey",
	addedAt: 1,
	kind: "securityKey",
	uv: true,
	rpId: "bramble.sh",
	roaming: true,
	...over,
});

const addRecord = (slot: WebauthnSlot, wall = 10): SyncedSettings => ({
	[unlockKeySetting(id(slot))]: {
		hlc: { wall, counter: 0, node: "dev-a" },
		value: recordFor(slot, {
			label: "YubiKey",
			addedAt: 5,
			addedBy: "dev-a",
			addedOn: "Firefox on Mac",
		}),
	},
});

beforeEach(() => {
	setOverride("securityKeySync", true);
});

afterEach(() => {
	cleanup();
	clearOverrides();
	setWebauthnRpId(undefined);
	setWebauthnBackend(browserBackend);
});

/** One device: its file (real format, pass-through sealing), its metadata, its crypto. */
function device(opts: {
	slots: Slot[];
	settings?: SyncedSettings;
	labels?: Record<string, StoredKeyLabel>;
	locked?: boolean;
	deviceId?: string;
	/** What the shell calls this device; a pending one holds a publish mid-run. */
	deviceLabel?: () => string | Promise<string>;
}) {
	let locked = opts.locked ?? false;
	const seal = (payload: EntriesPayload) => utf8.encode(encodeEntriesPayload(payload));
	let file = encodeVaultBlob({
		slots: opts.slots,
		entriesIv: fill(12, 0),
		entriesCiphertext: seal({ entries: [], tombstones: [], settings: opts.settings }),
	});
	const externalChanges: (() => void)[] = [];
	let writes = 0;
	const meta = new Map<string, unknown>([
		[VAULT_REGISTRY_KEY, { vaults: [{ id: "v1", label: "", createdAt: 1 }] }],
		[syncKeyFor(DEVICE_ID_KEY, "v1"), opts.deviceId ?? "dev-b"],
	]);
	if (opts.labels) meta.set(LABELS, opts.labels);
	const platform = {
		target: "chromium",
		storage: {
			getMeta: async (k: string) => meta.get(k),
			setMeta: async (k: string, v: unknown) => void meta.set(k, v),
			removeMeta: async (k: string) => void meta.delete(k),
			hasVaultHandle: async () => true,
			readVaultBlob: async () => file,
			writeVaultBlob: async (bytes: Uint8Array) => {
				writes++;
				file = bytes;
			},
		},
		crypto: {
			isLocked: async () => locked,
			onExternalLock: () => () => {},
			onExternalChange: (cb: () => void) => {
				externalChanges.push(cb);
				return () => {};
			},
			decryptWithVek: async (_iv: string, ct: string) => fromUtf8.decode(base64ToBytes(ct)),
			encryptWithVek: async (plaintext: string) => ({
				iv: bytesToBase64(fill(12, 0)),
				ciphertext: bytesToBase64(utf8.encode(plaintext)),
			}),
			decryptEntries: async (ps: unknown[]) => ps.map(() => "{}"),
			unwrapVekWebauthn: async () => {
				locked = false;
				return true;
			},
			wrapVekWebauthn: async () => ({
				verifier: bytesToBase64(fill(LEN_VERIFIER, 0)),
				wrapIv: bytesToBase64(fill(LEN_WRAP_IV, 0)),
				wrappedVek: bytesToBase64(fill(LEN_WRAPPED_VEK, 0)),
			}),
			generateSlotId: async () => NEW_SLOT_ID,
			generateSalt: async () => bytesToBase64(fill(16, 7)),
			wrapVekPassword: async () => ({
				verifier: bytesToBase64(fill(LEN_VERIFIER, 1)),
				wrapIv: bytesToBase64(fill(LEN_WRAP_IV, 1)),
				wrappedVek: bytesToBase64(fill(LEN_WRAPPED_VEK, 1)),
			}),
			verifyPasswordSlot: async () => true,
			lock: async () => {
				locked = true;
			},
		},
		autofill: { clearIndex: async () => {}, setIndex: async () => {} },
		shell: {
			setActiveVault: async () => {},
			onSyncStatus: () => () => {},
			flushPendingCornerCapture: async () => false,
			deviceLabel: opts.deviceLabel ?? (() => "Chrome on Mac"),
		},
		clipboard: {},
	} as unknown as Platform;
	const disk = () => decodeVaultBlob(file);
	const settings = () =>
		(JSON.parse(fromUtf8.decode(disk().entriesCiphertext)) as EntriesPayload).settings ?? {};
	const slotIds = () =>
		disk()
			.slots.filter((s) => s.kind === SLOT_KIND_WEBAUTHN)
			.map((s) => id(s as WebauthnSlot));
	const labels = () => (meta.get(LABELS) ?? {}) as Record<string, StoredKeyLabel>;
	/** Another device's settings land in the file, as sync writes it, and this window hears of it. */
	const arrive = (next: SyncedSettings) => {
		file = encodeVaultBlob({
			...disk(),
			entriesCiphertext: seal({ entries: [], tombstones: [], settings: next }),
		});
		for (const cb of externalChanges) cb();
	};
	return { platform, disk, settings, slotIds, labels, arrive, writes: () => writes };
}

async function open(d: ReturnType<typeof device>) {
	const vault = mountVault(d.platform);
	await waitFor(() => expect(vault.state().ready).toBe(true));
	return vault;
}

/** A key that answers once at create, from a roaming authenticator. */
function installKey(over: Partial<WebauthnBackend> = {}) {
	const backend = {
		create: vi.fn(async () => ({
			rawId: new Uint8Array([9]),
			prfFirst: fill(32, 1),
			uv: true,
			synced: false,
			attachment: "cross-platform",
		})),
		get: vi.fn(async () => ({
			rawId: KEY.credentialId,
			prfFirst: fill(32, 1),
			uv: true,
			attachment: "cross-platform",
		})),
		...over,
	} satisfies WebauthnBackend;
	setWebauthnBackend(backend);
	return backend;
}

describe("a key added here", () => {
	it("goes to the vault's other devices as a record", async () => {
		setWebauthnRpId("bramble.sh");
		installKey();
		const d = device({ slots: [passwordSlot()] });
		const vault = await open(d);

		await act(() => vault.actions().registerWebauthnKey("YubiKey", "securityKey", MASTER));

		expect(d.slotIds()).toEqual([NEW_SLOT_ID]);
		expect(d.labels()[NEW_SLOT_ID]).toMatchObject({ rpId: "bramble.sh", roaming: true, uv: true });
		const record = d.settings()[unlockKeySetting(NEW_SLOT_ID)]?.value;
		expect(record).toMatchObject({
			rpId: "bramble.sh",
			label: "YubiKey",
			addedBy: "dev-b",
			addedOn: "Chrome on Mac",
		});
		await waitFor(() => expect(vault.state().webauthnKeys[0]).toMatchObject({ travels: true }));
		// This device's own key: nothing to say about where it was added.
		expect(vault.state().webauthnKeys[0]?.addedBy).toBeUndefined();
	});

	it("stays here when this machine's own authenticator answered", async () => {
		setWebauthnRpId("bramble.sh");
		installKey({
			create: vi.fn(async () => ({
				rawId: new Uint8Array([9]),
				prfFirst: fill(32, 1),
				uv: true,
				synced: false,
				attachment: "platform",
			})),
		});
		const d = device({ slots: [passwordSlot()] });
		const vault = await open(d);

		await act(() => vault.actions().registerWebauthnKey("YubiKey", "securityKey", MASTER));

		expect(d.slotIds()).toEqual([NEW_SLOT_ID]);
		expect(d.settings()[unlockKeySetting(NEW_SLOT_ID)]).toBeUndefined();
		expect(vault.state().webauthnKeys[0]?.travels).toBeUndefined();
	});
});

describe("a key added on another device", () => {
	it("is written into this file, labelled so unlock asks the right way", async () => {
		setWebauthnRpId("bramble.sh");
		const d = device({ slots: [passwordSlot()], settings: addRecord(KEY) });
		const vault = await open(d);

		await waitFor(() => expect(d.slotIds()).toEqual([id(KEY)]));
		expect(d.disk().slots[1]).toEqual(KEY);
		expect(d.labels()[id(KEY)]).toMatchObject({
			kind: "securityKey",
			uv: true,
			rpId: "bramble.sh",
		});
		await waitFor(() =>
			expect(vault.state().webauthnKeys[0]).toMatchObject({
				travels: true,
				addedBy: "dev-a",
				addedOn: "Firefox on Mac",
			}),
		);
	});

	it("arriving while the vault is open, shows in its list without leaving the screen", async () => {
		setWebauthnRpId("bramble.sh");
		const d = device({ slots: [passwordSlot()] });
		const vault = await open(d);
		expect(vault.state().webauthnKeys).toEqual([]);

		await act(async () => d.arrive(addRecord(KEY)));

		await waitFor(() => expect(d.slotIds()).toEqual([id(KEY)]));
		await waitFor(() =>
			expect(vault.state().webauthnKeys[0]).toMatchObject({
				travels: true,
				addedOn: "Firefox on Mac",
			}),
		);
	});

	it("put in the file by the join, only needs its label at the first open, not another write", async () => {
		setWebauthnRpId("bramble.sh");
		const d = device({ slots: [passwordSlot(), KEY], settings: addRecord(KEY) });
		const vault = await open(d);

		await waitFor(() =>
			expect(d.labels()[id(KEY)]).toMatchObject({ kind: "securityKey", untried: true }),
		);
		await waitFor(() => expect(vault.state().webauthnKeys[0]).toMatchObject({ travels: true }));
		expect(d.writes()).toBe(0);
	});

	it("unlocks here with one prompt, under the shared rpID", async () => {
		setWebauthnRpId("bramble.sh");
		const backend = installKey();
		const d = device({
			slots: [passwordSlot(), KEY],
			settings: addRecord(KEY),
			labels: { [id(KEY)]: travelling() },
			locked: true,
		});
		const vault = await open(d);

		await act(() => vault.actions().unlockWithWebauthnKey());

		expect(backend.get).toHaveBeenCalledOnce();
		expect(backend.get).toHaveBeenCalledWith(
			expect.objectContaining({ rpId: "bramble.sh", userVerification: "required" }),
		);
		expect(vault.state().isLocked).toBe(false);
	});
});

describe("removing a key that travels", () => {
	it("records the removal and takes it out of this file", async () => {
		setWebauthnRpId("bramble.sh");
		const d = device({
			slots: [passwordSlot(), KEY],
			settings: addRecord(KEY),
			labels: { [id(KEY)]: travelling() },
		});
		const vault = await open(d);

		await act(() => vault.actions().revokeWebauthnKey(id(KEY)));

		expect(d.slotIds()).toEqual([]);
		expect(d.settings()[unlockKeySetting(id(KEY))]?.value).toEqual(REMOVED);
		expect(d.labels()[id(KEY)]).toBeUndefined();
	});

	it("records nothing when this device can't remove it (its last way in)", async () => {
		setWebauthnRpId("bramble.sh");
		const d = device({
			slots: [KEY],
			settings: addRecord(KEY),
			labels: { [id(KEY)]: travelling() },
		});
		const vault = await open(d);

		await expect(act(() => vault.actions().revokeWebauthnKey(id(KEY)))).rejects.toThrow(
			/last unlock method/,
		);
		expect(d.settings()[unlockKeySetting(id(KEY))]?.value).not.toEqual(REMOVED);
	});

	it("removed elsewhere, it goes from this file too", async () => {
		setWebauthnRpId("bramble.sh");
		const d = device({
			slots: [passwordSlot(), KEY],
			settings: {
				[unlockKeySetting(id(KEY))]: {
					hlc: { wall: 20, counter: 0, node: "dev-a" },
					value: REMOVED,
				},
			},
			labels: { [id(KEY)]: travelling() },
		});
		await open(d);

		await waitFor(() => expect(d.slotIds()).toEqual([]));
		expect(d.labels()[id(KEY)]).toBeUndefined();
	});

	it("removed elsewhere, it stays where it is the only way in, and says so", async () => {
		setWebauthnRpId("bramble.sh");
		const d = device({
			slots: [KEY],
			settings: {
				[unlockKeySetting(id(KEY))]: {
					hlc: { wall: 20, counter: 0, node: "dev-a" },
					value: REMOVED,
				},
			},
			labels: { [id(KEY)]: travelling() },
		});
		const vault = await open(d);

		await waitFor(() => expect(vault.state().webauthnKeys[0]?.keptHere).toBe(true));
		expect(d.slotIds()).toEqual([id(KEY)]);
	});

	it("goes once a master password is turned on there", async () => {
		setWebauthnRpId("bramble.sh");
		installKey();
		const d = device({
			slots: [KEY],
			settings: {
				[unlockKeySetting(id(KEY))]: {
					hlc: { wall: 20, counter: 0, node: "dev-a" },
					value: REMOVED,
				},
			},
			labels: { [id(KEY)]: travelling() },
		});
		const vault = await open(d);
		await waitFor(() => expect(vault.state().webauthnKeys[0]?.keptHere).toBe(true));

		await act(() => vault.actions().setMasterPassword("a new master pw", { webauthnKey: true }));

		await waitFor(() => expect(d.slotIds()).toEqual([]));
	});
});

describe("keys added before this", () => {
	it("one that qualifies is published on the next open", async () => {
		setWebauthnRpId("bramble.sh", { implicitUsable: false });
		const d = device({
			slots: [passwordSlot(), KEY],
			labels: { [id(KEY)]: travelling({ rpId: undefined }) },
		});
		await open(d);

		await waitFor(() =>
			expect(d.settings()[unlockKeySetting(id(KEY))]?.value).toMatchObject({ rpId: "bramble.sh" }),
		);
	});

	it("Chrome's older keys still unlock under its implicit rpID, with one prompt", async () => {
		setWebauthnRpId("bramble.sh");
		const backend = installKey();
		const d = device({
			slots: [passwordSlot(), KEY],
			labels: { [id(KEY)]: travelling({ rpId: undefined }) },
			locked: true,
		});
		const vault = await open(d);

		await act(() => vault.actions().unlockWithWebauthnKey());

		expect(backend.get).toHaveBeenCalledOnce();
		expect(backend.get).toHaveBeenCalledWith(expect.objectContaining({ rpId: undefined }));
	});

	it("Chrome's older keys stay in Chrome and say so", async () => {
		setWebauthnRpId("bramble.sh");
		const d = device({
			slots: [passwordSlot(), KEY],
			labels: { [id(KEY)]: travelling({ rpId: undefined }) },
		});
		const vault = await open(d);

		await waitFor(() => expect(vault.state().webauthnKeys[0]?.browserOnly).toBe(true));
		expect(d.settings()[unlockKeySetting(id(KEY))]).toBeUndefined();
	});

	it("records what answered at the next unlock, then publishes the key", async () => {
		setWebauthnRpId("bramble.sh", { implicitUsable: false });
		installKey();
		const d = device({
			slots: [passwordSlot(), KEY],
			labels: { [id(KEY)]: travelling({ rpId: undefined, roaming: undefined }) },
			locked: true,
		});
		const vault = await open(d);

		await act(() => vault.actions().unlockWithWebauthnKey());

		expect(d.labels()[id(KEY)]?.roaming).toBe(true);
		await waitFor(() => expect(d.settings()[unlockKeySetting(id(KEY))]).toBeDefined());
	});
});

describe("a key from another device, until it has unlocked here", () => {
	it("doesn't let the master password go", async () => {
		setWebauthnRpId("bramble.sh");
		const d = device({
			slots: [passwordSlot(), KEY],
			settings: addRecord(KEY),
			labels: { [id(KEY)]: { ...travelling(), untried: true } },
		});
		const vault = await open(d);

		await expect(act(() => vault.actions().disableMasterPassword())).rejects.toThrow(
			/Unlock with one of your keys on this device once/,
		);
		expect(d.disk().slots).toHaveLength(2);
	});

	it("counts once it has unlocked here", async () => {
		setWebauthnRpId("bramble.sh");
		installKey();
		const d = device({
			slots: [passwordSlot(), KEY],
			settings: addRecord(KEY),
			labels: { [id(KEY)]: { ...travelling(), untried: true } },
			locked: true,
		});
		const vault = await open(d);

		await act(() => vault.actions().unlockWithWebauthnKey());

		expect(d.labels()[id(KEY)]?.untried).toBeUndefined();
	});
});

describe("adding a key again", () => {
	it("doesn't let the old slot's credential refuse the same key", async () => {
		setWebauthnRpId("bramble.sh");
		const backend = installKey();
		const d = device({
			slots: [passwordSlot(), KEY],
			labels: { [id(KEY)]: travelling({ uv: false }) },
		});
		const vault = await open(d);

		await act(() =>
			vault.actions().registerWebauthnKey("YubiKey", "securityKey", MASTER, { replaces: id(KEY) }),
		);

		expect(backend.create).toHaveBeenCalledWith(
			expect.not.objectContaining({ exclude: expect.anything() }),
		);
	});
});

describe("removing a key this device hasn't published yet", () => {
	it("records a removal, so the publish under way doesn't bring it back", async () => {
		setWebauthnRpId("bramble.sh", { implicitUsable: false });
		let release: (name: string) => void = () => {};
		const held = new Promise<string>((resolve) => {
			release = resolve;
		});
		let asked = false;
		const d = device({
			slots: [passwordSlot(), KEY],
			labels: { [id(KEY)]: travelling({ rpId: undefined }) },
			deviceLabel: () => {
				asked = true;
				return held;
			},
		});
		const vault = await open(d);
		// The open's publish has read the file and is waiting on this device's name.
		await waitFor(() => expect(asked).toBe(true));

		await act(() => vault.actions().revokeWebauthnKey(id(KEY)));
		// The publish that read the file before the removal carries on.
		await act(async () => {
			release("Chrome on Mac");
			await held;
		});
		await act(async () => {});

		expect(d.slotIds()).toEqual([]);
		expect(d.settings()[unlockKeySetting(id(KEY))]?.value).toEqual(REMOVED);
	});
});

describe("while keys don't travel (the flag off)", () => {
	it("publishes nothing and brings nothing in", async () => {
		clearOverrides();
		setWebauthnRpId("bramble.sh");
		installKey();
		const d = device({ slots: [passwordSlot()], settings: addRecord(KEY) });
		const vault = await open(d);

		await act(() => vault.actions().registerWebauthnKey("YubiKey", "securityKey", MASTER));

		expect(d.slotIds()).toEqual([NEW_SLOT_ID]);
		expect(d.settings()[unlockKeySetting(NEW_SLOT_ID)]).toBeUndefined();
		// The record from another device stays a record: no slot for it here.
		expect(d.slotIds()).not.toContain(id(KEY));
		expect(vault.state().webauthnKeys[0]?.travels).toBeUndefined();
	});

	it("doesn't mark Chrome's keys as working in this browser only", async () => {
		clearOverrides();
		setWebauthnRpId("bramble.sh");
		const d = device({
			slots: [passwordSlot(), KEY],
			labels: { [id(KEY)]: travelling({ rpId: undefined }) },
		});
		const vault = await open(d);

		await waitFor(() => expect(vault.state().webauthnKeys).toHaveLength(1));
		expect(vault.state().webauthnKeys[0]?.browserOnly).toBeUndefined();
	});
});
