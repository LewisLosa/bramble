import type { SyncEvent } from "@core/index";
import { type AdmissionRecord, canonicalAdmit } from "@core/sync/admission";
import type { RosterEntry } from "@core/sync/roster";
import {
	type InviteAdmission,
	introduce,
	type JoinerVerdict,
} from "@core/sync/transport/enroll-judge";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The enroll host must add a freshly joined device to the local roster itself, admission-signing it
// where it can, rather than leaving that to the window that started the invite. Desktop is the
// worst case for leaning on the window: closing it does not end the process, so an invite can
// outlive the UI entirely, and a lost roster write leaves the joiner rejected as "not in roster"
// when it comes back for ongoing sync. That reads as a pairing that worked and then silently
// didn't. Mirrors the extension's offscreen-enroll-roster test, which guards the same fix on
// Firefox's event page.

const h = vi.hoisted(() => ({
	meta: new Map<string, unknown>(),
	/** The options the enroll host was started with, so a test can drive its callbacks. */
	enrollOpts: null as Record<string, (...a: never[]) => unknown> | null,
	linkSource: null as { room: string; only: unknown } | null,
	linkPaired: null as ((e: { payload: { peerId: string } }) => void) | null,
	/** Each start of ongoing sync, and whether the joiner was in the roster by then. */
	syncStarts: [] as { joinerInRoster: boolean }[],
	/** Every enroll session started, newest last, and how often each was stopped. */
	sessions: [] as { role: string; stopped: number }[],
	/** The vault lock listener the transport registered. */
	onLockChange: null as ((locked: boolean) => void) | null,
	/** Holds every enroll session's start until it settles: a relay slow to answer. */
	enrollGate: null as Promise<void> | null,
}));

vi.mock("./roster", async (importOriginal) => ({
	...(await importOriginal<typeof import("./roster")>()),
	maybeStartRosterSync: async () => {
		h.syncStarts.push({ joinerInRoster: joiner() !== undefined });
	},
}));

const LINK_SOURCE = async () => ({ stop() {} });
vi.mock("./link-peers", () => ({
	linkPeerSourceFor: (room: string, only: unknown) => {
		h.linkSource = { room, only };
		return LINK_SOURCE;
	},
}));
vi.mock("@tauri-apps/api/event", () => ({
	listen: async (_name: string, cb: (e: { payload: { peerId: string } }) => void) => {
		h.linkPaired = cb;
		return () => {
			if (h.linkPaired === cb) h.linkPaired = null;
		};
	},
}));

vi.mock("@core/sync/transport/enroll-host", () => ({
	startEnroll: async (role: string, opts: Record<string, (...a: never[]) => unknown>) => {
		h.enrollOpts = opts;
		const started = { role, stopped: 0 };
		h.sessions.push(started);
		if (h.enrollGate) await h.enrollGate;
		return {
			stop: () => {
				started.stopped++;
			},
		};
	},
}));

vi.mock("../adapters/storage", () => ({
	desktopStorage: {
		getMeta: async (k: string) => h.meta.get(k),
		setMeta: async (k: string, v: unknown) => {
			h.meta.set(k, v);
		},
		removeMeta: async (k: string) => {
			h.meta.delete(k);
		},
		readVaultBlob: async () => new Uint8Array([9]),
		writeVaultBlob: async () => {},
	},
}));

vi.mock("../adapters/crypto", () => ({
	desktopCrypto: {
		exportVek: async () => "VEK",
		encryptWithVek: async () => ({ iv: "AAAA", ciphertext: "BBBB" }),
		decryptWithVek: async () => JSON.stringify({ entries: [], tombstones: [] }),
	},
}));

vi.mock("../adapters/vault-session", () => ({
	notifyExternalChange: () => {},
	onVaultStateChange: (cb: (locked: boolean) => void) => {
		h.onLockChange = cb;
		return () => {};
	},
}));

// The two keypairs and the admission signer come from the OS credential store over Tauri IPC,
// which does not exist here. The signature is stubbed deterministically, as Ed25519 is.
vi.mock("./keys", () => ({
	deviceKeypair: async () => ({ privateKey: "p", publicKey: "P" }),
	syncAdmissionSign: async (_password: string, _saltB64: string, message: string) =>
		`sig(${message})`,
	clearSyncIdentity: async () => {},
}));
vi.mock("../sync-crypto", () => ({ desktopSyncCrypto: {} }));
const courier = vi.hoisted(() => ({ claimShortCode: vi.fn(async () => "bramble-pair-1.e30=") }));
vi.mock("@core/sync/transport/short-code-courier", () => courier);

const VAULT = "vault-a";

const JOINER: RosterEntry = {
	id: "joiner-id",
	publicKey: "joinerPub",
	label: "Joiner",
	addedAt: 0,
	hlc: { wall: 1000, counter: 0, node: "joiner-id" },
};

/** The roster this device already has: itself, and nothing else. */
const INVITER: RosterEntry = {
	id: "inviter-id",
	publicKey: "inviterPub",
	label: "Inviter",
	addedAt: 0,
	hlc: { wall: 500, counter: 0, node: "inviter-id" },
};

function storedRoster(vaultId = VAULT) {
	return (h.meta.get(`sync.group:${vaultId}`) as { roster: { devices: RosterEntry[] } }).roster;
}

function joiner(vaultId = VAULT) {
	return storedRoster(vaultId).devices.find((d) => d.publicKey === "joinerPub");
}

async function invite(mod: typeof import("./transport"), admission?: InviteAdmission) {
	await mod.startEnrollInvite({
		relayUrl: "wss://relay.invalid",
		groupKeyB64: "k",
		psk: "psk",
		roster: { devices: [INVITER], revoked: [] },
		entries: { entries: [], tombstones: [] },
		admission,
	});
	if (!h.enrollOpts) throw new Error("enroll host never started");
}

/**
 * Fire the host's "a device finished joining" callback and wait for it to finish.
 *
 * Waits on the announcement rather than on the roster write, because the write is the thing under
 * test: a malformed entry produces no write at all, and waiting on one would hang.
 */
async function enrolled(entryJson: string) {
	const { onSyncEvent } = await import("./bus");
	const announced = new Promise<void>((resolve) => {
		const unsub = onSyncEvent((e) => {
			if (e.kind !== "enrolled") return;
			unsub();
			resolve();
		});
	});
	(h.enrollOpts as unknown as { onEnrolled: (j: string) => void }).onEnrolled(entryJson);
	await announced;
}

async function loadTransport() {
	vi.resetModules();
	return import("./transport");
}

beforeEach(() => {
	h.meta.clear();
	h.enrollOpts = null;
	h.linkSource = null;
	h.linkPaired = null;
	h.syncStarts = [];
	h.sessions = [];
	h.onLockChange = null;
	h.enrollGate = null;
	h.meta.set("active-vault", VAULT);
	h.meta.set(`sync.group:${VAULT}`, {
		groupKey: "k",
		roster: { devices: [INVITER], revoked: [] },
	});
	vi.stubGlobal("crypto", { randomUUID: () => "id", getRandomValues: (a: Uint8Array) => a });
});

describe("host-side roster add on enroll", () => {
	it("refuses a joiner too old to prove the password, and writes a proven one and its record", async () => {
		const mod = await loadTransport();
		await invite(mod, { password: "hunter2", saltB64: "SALT", ownKey: "K" });
		const { judge } = h.enrollOpts as unknown as {
			judge: (entry: RosterEntry, record?: AdmissionRecord) => Promise<JoinerVerdict>;
		};
		expect(await judge(JOINER, undefined)).toEqual({ refused: "outdated" });
		const devices = [{ id: JOINER.id, publicKey: JOINER.publicKey, addedAt: JOINER.addedAt }];
		const record: AdmissionRecord = {
			kind: "admit",
			key: "K",
			devices,
			sig: `sig(${canonicalAdmit(devices)})`,
		};
		await enrolled(introduce(JOINER, record));
		expect(joiner()).toBeDefined();
		expect((storedRoster() as { records?: AdmissionRecord[] }).records).toEqual([record]);
	});

	it("an invite hands pairing the admission it was given", async () => {
		const mod = await loadTransport();
		const admission = { password: "hunter2", saltB64: "SALT", ownKey: "K" };
		await invite(mod, admission);
		expect((h.enrollOpts as unknown as { admission?: unknown }).admission).toEqual(admission);
	});

	it("adds the joiner without a record when this device can't judge one", async () => {
		const mod = await loadTransport();
		await invite(mod);
		await enrolled(JSON.stringify(JOINER));

		expect(h.enrollOpts?.judge).toBeUndefined();
		expect(joiner()).toBeDefined();
		expect((storedRoster() as { records?: AdmissionRecord[] }).records).toBeUndefined();
	});

	it("keeps the devices already in the roster", async () => {
		const mod = await loadTransport();
		await invite(mod);
		await enrolled(JSON.stringify(JOINER));

		// A union, not a replacement: admitting a device must never evict one.
		expect(
			storedRoster()
				.devices.map((d) => d.id)
				.sort(),
		).toEqual(["inviter-id", "joiner-id"]);
	});

	it("writes the roster before announcing the enrollment", async () => {
		const mod = await loadTransport();
		const { onSyncEvent } = await import("./bus");
		await invite(mod);

		// The UI does this same write when it sees the event. Ordering the two means its read sees
		// this one rather than racing it.
		let rosterAtEvent: RosterEntry | undefined;
		const unsub = onSyncEvent((e) => {
			if (e.kind === "enrolled") rosterAtEvent = joiner();
		});
		await enrolled(JSON.stringify(JOINER));
		unsub();

		expect(rosterAtEvent).toBeDefined();
	});

	it("starts ongoing sync once the device is in the roster", async () => {
		// Sync starts on unlock, and only for a vault already in a group. A first pairing makes the
		// group, so without this the new browser waited for the next unlock to see any edit.
		const mod = await loadTransport();
		await invite(mod);
		await enrolled(JSON.stringify(JOINER));

		await vi.waitFor(() => expect(h.syncStarts).toEqual([{ joinerInRoster: true }]));
	});

	it("survives a malformed enrolled entry without losing the roster", async () => {
		const mod = await loadTransport();
		await invite(mod);
		await enrolled("definitely not json");

		expect(joiner()).toBeUndefined();
		expect(storedRoster().devices).toHaveLength(1);
	});

	it("writes to the vault the invite was started for, not whichever is active later", async () => {
		const mod = await loadTransport();
		await invite(mod, { password: "hunter2", saltB64: "SALT", ownKey: "K" });

		// The user switched vaults while the code was on screen. The joiner was handed vault A's
		// VEK, so it belongs in vault A's roster; adding it to B would enrol it in a group whose
		// vault it cannot open.
		h.meta.set("active-vault", "vault-b");
		h.meta.set(`sync.group:vault-b`, { groupKey: "k2", roster: { devices: [], revoked: [] } });
		await enrolled(JSON.stringify(JOINER));

		expect(joiner(VAULT)).toBeDefined();
		expect(joiner("vault-b")).toBeUndefined();
	});
});

describe("an invite delivered over the link", () => {
	const base = {
		relayUrl: "wss://relay.invalid",
		groupKeyB64: "k",
		psk: "psk",
		roster: { devices: [INVITER], revoked: [] },
		entries: { entries: [], tombstones: [] },
	};

	it("waits to learn how the browser linked before starting the copy", async () => {
		const mod = await loadTransport();
		await mod.startEnrollInvite({ ...base, viaLink: true });
		expect(h.enrollOpts).toBeNull();
	});

	it("runs over the link's enroll room and releases the vault without a prompt", async () => {
		const mod = await loadTransport();
		const { onSyncEvent } = await import("./bus");
		const kinds: string[] = [];
		onSyncEvent((e) => kinds.push(e.kind));
		await mod.startEnrollInvite({ ...base, viaLink: true });
		h.linkPaired?.({ payload: { peerId: "browser" } });
		await vi.waitFor(() => expect(h.enrollOpts).not.toBeNull());

		expect(h.enrollOpts?.peerSource).toBe(LINK_SOURCE);
		expect(h.linkSource?.room).toBe("enroll");
		const approve = h.enrollOpts?.approve as unknown as (s: unknown, l: string) => Promise<boolean>;
		expect(await approve({ digits: "1", emoji: [] }, "Chrome")).toBe(true);
		expect(kinds).not.toContain("enroll-approval");
	});

	it("stops waiting for a browser on a full stop, and when this device joins instead", async () => {
		const mod = await loadTransport();
		await mod.startEnrollInvite({ ...base, viaLink: true });
		expect(h.linkPaired).not.toBeNull();
		await mod.stopSync();
		// Left listening, a browser linking later would still be sent a copy of the vault.
		expect(h.linkPaired).toBeNull();

		await mod.startEnrollInvite({ ...base, viaLink: true });
		await mod.startEnrollJoin({
			relayUrl: "wss://relay.invalid",
			groupKeyB64: "k",
			psk: "psk",
			inviterPub: "inviterPub",
			ownEntry: JOINER,
		});
		expect(h.linkPaired).toBeNull();
	});

	it("keeps the prompt for any other invite, such as a phone's", async () => {
		const mod = await loadTransport();
		await mod.startEnrollInvite(base);

		expect(h.enrollOpts?.peerSource).toBeUndefined();
		const approve = h.enrollOpts?.approve as unknown as (s: unknown, l: string) => Promise<boolean>;
		const answer = await Promise.race([
			approve({ digits: "1", emoji: [] }, "Phone"),
			new Promise((r) => setTimeout(() => r("waiting"), 30)),
		]);
		expect(answer).toBe("waiting");
	});
});

describe("locking with an invite open", () => {
	const SAS = { digits: "123456", emoji: [1, 2, 3, 4, 5, 6] };
	const lock = () => h.onLockChange?.(true);
	const latest = () => h.sessions.at(-1);
	const approve = () =>
		(
			h.enrollOpts as unknown as {
				approve: (sas: typeof SAS, label: string) => Promise<boolean>;
			}
		).approve(SAS, "Phone");

	async function watching() {
		const mod = await loadTransport();
		mod.endInviteOnLock();
		return mod;
	}

	it("ends an invite still waiting for a device", async () => {
		const mod = await watching();
		await invite(mod);
		lock();
		expect(latest()).toEqual({ role: "inviter", stopped: 1 });
	});

	it("refuses a device waiting on the approval prompt, and lets it hear so", async () => {
		const mod = await watching();
		await invite(mod);
		const answer = approve();
		lock();
		expect(await answer).toBe(false);
		expect(await mod.getPendingEnrollApproval()).toBeNull();
		// The host sends the refusal and then ends the session itself. Cut off here, the other
		// device would sit on its symbols until they time out.
		expect(latest()?.stopped).toBe(0);
	});

	it("lets a vault the user approved finish sending", async () => {
		const mod = await watching();
		await invite(mod);
		const answer = approve();
		await mod.approveEnrollment(true);
		expect(await answer).toBe(true);
		lock();
		expect(latest()?.stopped).toBe(0);
	});

	it("stops waiting for the browser a link invite was bound to", async () => {
		const mod = await watching();
		await mod.startEnrollInvite({
			relayUrl: "wss://relay.invalid",
			groupKeyB64: "k",
			psk: "psk",
			roster: { devices: [INVITER], revoked: [] },
			entries: { entries: [], tombstones: [] },
			viaLink: true,
		});
		lock();
		h.linkPaired?.({ payload: { peerId: "browser" } });
		await new Promise((r) => setTimeout(r, 0));
		expect(h.sessions).toEqual([]);
	});

	it("lets a copy over the link finish once it started", async () => {
		const mod = await watching();
		await mod.startEnrollInvite({
			relayUrl: "wss://relay.invalid",
			groupKeyB64: "k",
			psk: "psk",
			roster: { devices: [INVITER], revoked: [] },
			entries: { entries: [], tombstones: [] },
			viaLink: true,
		});
		h.linkPaired?.({ payload: { peerId: "browser" } });
		await vi.waitFor(() => expect(h.enrollOpts).not.toBeNull());
		expect(await approve()).toBe(true);
		lock();
		expect(latest()).toEqual({ role: "inviter", stopped: 0 });
	});

	it("leaves this device's own join running", async () => {
		const mod = await watching();
		await invite(mod);
		await mod.startEnrollJoin({
			relayUrl: "wss://relay.invalid",
			groupKeyB64: "k",
			psk: "psk",
			inviterPub: "inviterPub",
			ownEntry: JOINER,
		});
		lock();
		expect(latest()).toEqual({ role: "joiner", stopped: 0 });
	});

	/** Holds the next enroll session's start until the returned call. */
	function holdStart(): () => void {
		let open!: () => void;
		h.enrollGate = new Promise((r) => {
			open = r;
		});
		return open;
	}

	it("closes an invite whose handshake was still starting when the vault locked", async () => {
		const mod = await watching();
		const open = holdStart();
		const opening = invite(mod);
		await vi.waitFor(() => expect(h.sessions).toHaveLength(1));
		lock();
		open();
		await opening;
		// Stored instead, it would hold the vault key with no lock able to end it.
		expect(latest()).toEqual({ role: "inviter", stopped: 1 });
	});

	it("stops a join that was still starting when sync stopped", async () => {
		const mod = await watching();
		const open = holdStart();
		const joining = mod.startEnrollJoin({
			relayUrl: "wss://relay.invalid",
			groupKeyB64: "k",
			psk: "psk",
			inviterPub: "inviterPub",
			ownEntry: JOINER,
		});
		await vi.waitFor(() => expect(h.sessions).toHaveLength(1));
		await mod.stopSync();
		open();
		await joining;
		expect(latest()).toEqual({ role: "joiner", stopped: 1 });
	});

	it("says nothing about an invite that already expired", async () => {
		const mod = await watching();
		const { onSyncStatus } = await import("./bus");
		await invite(mod);
		(h.enrollOpts as unknown as { onInviteExpired: () => void }).onInviteExpired();
		const lines: string[] = [];
		const off = onSyncStatus((line) => lines.push(line));
		lines.length = 0; // drop the replayed history
		lock();
		off();
		expect(lines).toEqual([]);
	});
});

describe("a short code", () => {
	const base = {
		relayUrl: "wss://relay.invalid",
		groupKeyB64: "k",
		psk: "psk",
		roster: { devices: [INVITER], revoked: [] },
		entries: { entries: [], tombstones: [] },
	};
	const CODE = { room: "4821", secret: "73914562830", relayUrl: null };
	const shortCode = { code: CODE, pairingCode: "bramble-pair-1.e30=" };
	type ShortCodeOpts = {
		shortCode?: unknown;
		onShortCodeWrongTry: (triesLeft: number) => void;
		onShortCodeWithdrawn: () => void;
		onShortCodeEnded: () => void;
	};
	const opts = () => h.enrollOpts as unknown as ShortCodeOpts;

	it("rides along with an invite over the relay", async () => {
		const mod = await loadTransport();
		await mod.startEnrollInvite({ ...base, shortCode });
		expect(opts().shortCode).toEqual(shortCode);
	});

	it("stays off an invite over the link", async () => {
		const mod = await loadTransport();
		await mod.startEnrollInvite({ ...base, viaLink: true, shortCode });
		h.linkPaired?.({ payload: { peerId: "browser" } });
		await vi.waitFor(() => expect(h.enrollOpts).not.toBeNull());
		expect(opts().shortCode).toBeUndefined();
	});

	it("tells the window about wrong tries, the withdrawal and the end", async () => {
		const mod = await loadTransport();
		const { onSyncEvent } = await import("./bus");
		const events: SyncEvent[] = [];
		onSyncEvent((e) => events.push(e));
		await mod.startEnrollInvite({ ...base, shortCode });
		opts().onShortCodeWrongTry(3);
		opts().onShortCodeWithdrawn();
		opts().onShortCodeEnded();
		expect(events).toEqual([
			{ kind: "short-code-wrong-try", triesLeft: 3 },
			{ kind: "short-code-withdrawn" },
			{ kind: "short-code-ended" },
		]);
	});

	it("claims a short code with the desktop's crypto", async () => {
		const mod = await loadTransport();
		const { desktopSyncCrypto } = await import("../sync-crypto");
		await expect(mod.claimShortCode(CODE)).resolves.toBe("bramble-pair-1.e30=");
		expect(courier.claimShortCode).toHaveBeenCalledWith(
			expect.objectContaining({ code: CODE, wasm: desktopSyncCrypto }),
		);
	});
});
