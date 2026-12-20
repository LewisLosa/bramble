/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { SyncEvent } from "../../../../adapters/shell";
import { type Platform, PlatformProvider } from "../../../../context/PlatformContext";
import {
	type SyncedSettingsAccess,
	SyncedSettingsContext,
} from "../../../../hooks/synced-settings";
import type { SyncedSettings } from "../../../../sync";
import { encodePairingCode } from "../../../../sync/enrollment";
import { SyncKeysLostError } from "../../../../sync/host/device-keys";
import { deviceNameKey } from "../../../hooks/useDeviceNames";
import { SyncConnectSection } from "./SyncConnectSection";

const h = vi.hoisted(() => ({
	hasPasswordSlot: true,
	inviteDevice: vi.fn(),
	navigate: vi.fn(),
	verifyMasterPassword: vi.fn(),
	setMeta: vi.fn(async () => {}),
	removeMeta: vi.fn(async () => {}),
	confirmSyncPassword: vi.fn(
		async (_p: string): Promise<"wrong" | "ready" | "behind" | "unsupported"> => "wrong",
	),
	removeWaitingDevice: vi.fn(async (_seen: unknown) => true),
	letInWaitingDevice: vi.fn(async (_seen: unknown) => true),
	vaults: [] as { id: string; label: string; createdAt: number }[],
	stopSyncSpike: vi.fn(async () => {}),
}));
vi.mock("../../../../hooks/useVault", () => ({
	useVault: () => ({ hasPasswordSlot: h.hasPasswordSlot }),
	useVaultActions: () => ({
		inviteDevice: h.inviteDevice,
		removeDevice: vi.fn(),
		verifyMasterPassword: h.verifyMasterPassword,
		confirmSyncPassword: h.confirmSyncPassword,
		removeWaitingDevice: h.removeWaitingDevice,
		letInWaitingDevice: h.letInWaitingDevice,
	}),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => h.navigate }));
// The mailbox card has its own tests, and needs providers these don't mount.
vi.mock("./MailboxSection", () => ({
	MailboxSection: () => null,
	MailboxCheckIn: () => null,
	useMailboxCheckIns: () => null,
}));
vi.mock("../../../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({ syncKey: (k: string) => k, vaults: h.vaults }),
}));

afterEach(() => {
	cleanup();
	h.hasPasswordSlot = true;
	h.inviteDevice.mockClear();
	h.navigate.mockClear();
	h.setMeta.mockClear();
	h.removeMeta.mockClear();
	h.letInWaitingDevice.mockClear();
	h.removeWaitingDevice.mockClear();
	h.confirmSyncPassword.mockClear();
	h.stopSyncSpike.mockClear();
	h.vaults = [];
});

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

function mount(
	opts: {
		group?: unknown;
		/** Other stored values, by key (the admission state, the waiting list). */
		meta?: Record<string, unknown>;
		syncDevicePublicKey?: () => Promise<string>;
		synced?: SyncedSettingsAccess;
		syncNow?: () => Promise<void>;
		keepUnlockedWhileAway?: (until: number) => void;
		shareText?: (text: string) => Promise<void>;
		/** The app this runs in; the desktop app's unless said. */
		target?: string;
		/** Reading the group fails. */
		unreadable?: boolean;
		openSetup?: (screen?: string) => Promise<void>;
	} = {},
) {
	const listeners: ((e: SyncEvent) => void)[] = [];
	const statusListeners: ((s: string, at: number) => void)[] = [];
	const approveEnrollment = vi.fn(async (_approved: boolean) => {});
	const platform = {
		target: opts.target ?? "desktop",
		shell: {
			openSetup: opts.openSetup,
			onSyncEvent: (cb: (e: SyncEvent) => void) => {
				listeners.push(cb);
				return () => {};
			},
			onSyncStatus: (cb: (s: string, at: number) => void) => {
				statusListeners.push(cb);
				return () => {};
			},
			syncNow: opts.syncNow,
			getPendingEnrollApproval: async () => null,
			approveEnrollment,
			stopEnrollInvite: async () => {},
			syncDevicePublicKey: opts.syncDevicePublicKey ?? (async () => "me"),
			stopSyncSpike: h.stopSyncSpike,
			keepUnlockedWhileAway: opts.keepUnlockedWhileAway,
			shareText: opts.shareText,
		},
		storage: {
			getMeta: async (k: string) => {
				if (k === "sync.group" && opts.unreadable) throw new Error("storage is unavailable");
				return k === "sync.group" ? opts.group : opts.meta?.[k];
			},
			setMeta: h.setMeta,
			removeMeta: h.removeMeta,
			subscribeMeta: () => () => {},
		},
	} as unknown as Platform;
	const section = opts.synced ? (
		<SyncedSettingsContext.Provider value={opts.synced}>
			<SyncConnectSection />
		</SyncedSettingsContext.Provider>
	) : (
		<SyncConnectSection />
	);
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>{section}</PlatformProvider>
		</I18nProvider>,
	);
	const emit = (e: SyncEvent) =>
		act(() => {
			for (const cb of listeners) cb(e);
		});
	const status = (s: string, at = Date.now()) =>
		act(() => {
			for (const cb of statusListeners) cb(s, at);
		});
	return { emit, status, approveEnrollment };
}

const APPROVAL = {
	kind: "enroll-approval",
	sas: "123456789012",
	sasEmoji: [1, 2, 3, 4, 5, 6],
	label: "Firefox",
} as SyncEvent;

// The desktop's browser link arms its own invite, and its prompt lands here too.
describe("the approval prompt", () => {
	it("is not refused because an earlier invite expired", async () => {
		const { emit, approveEnrollment } = mount();
		emit({ kind: "enroll-expired" } as SyncEvent);
		emit(APPROVAL);

		expect(await screen.findByText("Is this your device?")).toBeTruthy();
		expect(approveEnrollment).not.toHaveBeenCalledWith(false);
	});

	it("goes away when its own invite expires", async () => {
		const { emit } = mount();
		emit(APPROVAL);
		expect(await screen.findByText("Is this your device?")).toBeTruthy();

		emit({ kind: "enroll-expired" } as SyncEvent);
		expect(screen.queryByText("Is this your device?")).toBeNull();
	});
});

// Pairing hands over the vault, and the re-entered master password is what signs the new device in.
describe("adding a device without a master password", () => {
	it("asks for a master password first instead of pairing", async () => {
		h.hasPasswordSlot = false;
		mount();
		fireEvent.click(await screen.findByRole("button", { name: "Add a device" }));

		expect(await screen.findByText(/Adding a device needs a master password/)).toBeTruthy();
		expect(h.inviteDevice).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Turn on master password" }));
		expect(h.navigate).toHaveBeenCalledWith(
			expect.objectContaining({ to: "/settings", search: { tab: "security" } }),
		);
	});
});

const device = (publicKey: string) => ({
	id: publicKey,
	publicKey,
	label: publicKey,
	addedAt: 1,
	hlc: { wall: 1, counter: 0, node: publicKey },
});
const groupOf = (...keys: string[]) => ({
	groupKey: "g",
	roster: { devices: keys.map(device), revoked: [] },
});

// Until its old row is retired, a device that joined again sits in the roster twice under one key
// (#283). Keyed by that key, React could drop or swap the two rows.
describe("the device list", () => {
	it("lists both rows of a device that holds one key twice", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			mount({
				group: {
					groupKey: "g",
					roster: {
						devices: [
							{ ...device("me"), id: "me-before", label: "Laptop" },
							{ ...device("me"), id: "me-now", label: "Linux desktop" },
							device("peer"),
						],
						revoked: [],
					},
				},
			});
			expect(await screen.findByText("Laptop")).toBeTruthy();
			expect(screen.getByText("Linux desktop")).toBeTruthy();
			expect(error.mock.calls.flat().join(" ")).not.toMatch(/same key/);
		} finally {
			error.mockRestore();
		}
	});
});

// Peers check this device's key against rosters copied from its own, so a device missing from its
// own list can neither sync nor pair. Saying "Synced" there hid a user's broken sync for 20 days.
describe("the sync status", () => {
	it("says synced while the group knows this device", async () => {
		mount({ group: groupOf("me", "peer") });
		expect(await screen.findByText("Synced")).toBeTruthy();
	});

	it("says not syncing when the group no longer knows this device's key", async () => {
		mount({ group: groupOf("old-me", "peer") });
		expect(await screen.findByText(/no longer recognize this one/)).toBeTruthy();
		expect(screen.queryByText(/^Synced/)).toBeNull();
		const add = screen.getByRole("button", { name: "Add a device" }) as HTMLButtonElement;
		expect(add.disabled).toBe(true);
	});

	it("says not syncing when this device can't read its sync key", async () => {
		mount({
			group: groupOf("me", "peer"),
			syncDevicePublicKey: async () => {
				throw new Error("this device's sync key can't be read");
			},
		});
		expect(await screen.findByText(/can't read its sync key right now/)).toBeTruthy();
		expect(screen.queryByText(/^Synced/)).toBeNull();
	});

	it("offers to set sync up again when this device's keys are gone, naming every vault it stops", async () => {
		h.vaults = [
			{ id: "a", label: "Personal", createdAt: 1 },
			{ id: "b", label: "", createdAt: 2 },
		];
		mount({
			group: groupOf("me", "peer"),
			syncDevicePublicKey: async () => {
				throw new SyncKeysLostError("this device's sync key can't be read", ["a", "b"]);
			},
		});
		expect(await screen.findByText(/sync keys are gone/)).toBeTruthy();
		expect(screen.queryByText(/Lock and unlock/)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Set up sync again" }));
		expect(screen.getByText("Personal")).toBeTruthy();
		expect(screen.getByText("Vault 2")).toBeTruthy();
		expect(h.removeMeta).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Stop syncing them" }));
		await waitFor(() => expect(h.removeMeta).toHaveBeenCalledWith("sync.group:a"));
		expect(h.removeMeta).toHaveBeenCalledWith("sync.group:b");
		expect(h.stopSyncSpike).toHaveBeenCalled();
	});

	it("offers the same way out in a vault not in a group, where adding a device would fail", async () => {
		h.vaults = [
			{ id: "here", label: "Work", createdAt: 1 },
			{ id: "other", label: "Family", createdAt: 2 },
		];
		mount({
			syncDevicePublicKey: async () => {
				throw new SyncKeysLostError("this device's sync key can't be read", ["other"]);
			},
		});
		expect(await screen.findByText(/sync keys are gone/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Add a device" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Set up sync again" }));
		expect(screen.getByText("Family")).toBeTruthy();
		expect(screen.queryByText("Work")).toBeNull();
	});

	it("goes back without stopping anything", async () => {
		h.vaults = [{ id: "a", label: "Personal", createdAt: 1 }];
		mount({
			group: groupOf("me", "peer"),
			syncDevicePublicKey: async () => {
				throw new SyncKeysLostError("this device's sync key can't be read", ["a"]);
			},
		});
		fireEvent.click(await screen.findByRole("button", { name: "Set up sync again" }));
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(screen.getByRole("button", { name: "Set up sync again" })).toBeTruthy();
		expect(h.removeMeta).not.toHaveBeenCalled();
		expect(h.stopSyncSpike).not.toHaveBeenCalled();
	});

	// The app records why under sync.stopped. Starting again is what applies a fixed address, so
	// Sync now stays, even before another device has joined.
	it("says not syncing, and where to look, when the relay address can't be a relay", async () => {
		mount({ group: groupOf("me"), meta: { "sync.stopped": "relay" }, syncNow: async () => {} });
		expect(
			await screen.findByText("Not syncing: the Nostr relay URL under Advanced isn't valid."),
		).toBeTruthy();
		expect(screen.queryByText("Waiting for a device to join…")).toBeNull();
		expect(screen.getByRole("button", { name: "Sync now" })).toBeTruthy();
	});

	it("says not syncing when sync couldn't start for another reason", async () => {
		mount({ group: groupOf("me", "peer"), meta: { "sync.stopped": "failed" } });
		expect(await screen.findByText(/sync couldn't start/)).toBeTruthy();
		expect(screen.queryByText(/^Synced/)).toBeNull();
	});
});

// Two ways in, side by side: invite a device to this vault, or join one another device invited
// this one to. Joining makes a vault of its own, so only the extension, which holds several, offers it.
describe("adding and joining", () => {
	it("before any device: one line, Add a device and Join a device", async () => {
		const openSetup = vi.fn(async () => {});
		mount({ target: "chromium", openSetup });
		expect(
			await screen.findByText("Sync this vault with your phone, computer or another browser."),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: "Add a device" })).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Join a device" }));
		expect(openSetup).toHaveBeenCalledWith("join");
	});

	it("says so when this vault's sync can't be read, rather than offering to invite", async () => {
		mount({ unreadable: true });
		expect(
			await screen.findByText(
				"Couldn't read this vault's sync settings. Lock and unlock to try again.",
			),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Add a device" })).toBeNull();
	});

	it("offers no Join a device where the app holds one vault", async () => {
		mount({ target: "ios" });
		await screen.findByRole("button", { name: "Add a device" });
		expect(screen.queryByRole("button", { name: "Join a device" })).toBeNull();
		expect(screen.queryByText(/accepts an existing invite/)).toBeNull();
	});
});

// People send this log with bug reports, and the desktop app lets nothing be selected by default.
// It sits under Advanced, with the relay settings.
const openAdvanced = async () =>
	fireEvent.click(await screen.findByRole("button", { name: "Advanced" }));
/** A device in the list is removed from its ⋯ menu, then confirmed in place. */
const removeFromList = async (device: string) => {
	fireEvent.click(await screen.findByRole("button", { name: `Options for ${device}` }));
	fireEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
};

describe("the sync log", () => {
	it("copies every line, dated, with the button in its corner", async () => {
		const writeText = vi.fn(async (_text: string) => {});
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		const { status } = mount({ group: groupOf("me", "peer") });
		status("relay connected (nostr.example.com)", new Date(2025, 0, 2, 3, 4, 5).getTime());
		status("ignored bad-signature event from b941d388", new Date(2025, 0, 2, 3, 4, 6).getTime());
		await openAdvanced();

		fireEvent.click(await screen.findByRole("button", { name: "Copy log" }));

		expect(writeText).toHaveBeenCalledWith(
			"2025-01-02 03:04:05 relay connected (nostr.example.com)\n" +
				"2025-01-02 03:04:06 ignored bad-signature event from b941d388",
		);
	});

	// Issue #230: a log with no times could cover a minute or an hour.
	it("shows when each line was logged, with the date only for an earlier day", async () => {
		const { status } = mount({ group: groupOf("me", "peer") });
		status("relay connected (nostr.example.com)");
		status("reconnecting to the relay…", new Date(2025, 0, 2, 3, 4, 5).getTime());
		await openAdvanced();

		const today = await screen.findByText("relay connected (nostr.example.com)");
		expect(today.previousElementSibling?.textContent).toMatch(/^\d\d:\d\d:\d\d$/);
		const earlier = screen.getByText("reconnecting to the relay…");
		expect(earlier.previousElementSibling?.textContent).toBe("2025-01-02 03:04:05");
	});

	// Issue #230: a device in the group should be called by its name, not just its key.
	it("names the devices it mentions on screen, but not in a copy", async () => {
		const writeText = vi.fn(async (_text: string) => {});
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		const PEER = "tG/Lnb18xYz+abcdefghijklmnopqrstuvwxyz012345=";
		const { status } = mount({
			group: {
				groupKey: "g",
				roster: {
					devices: [device("me"), { ...device(PEER), label: "Alice's iPad" }],
					revoked: [],
				},
			},
		});
		status("synced with tG/Lnb18 ✅", new Date(2025, 0, 2, 3, 4, 5).getTime());
		await openAdvanced();

		expect(await screen.findByText("synced with tG/Lnb18 (Alice's iPad) ✅")).toBeTruthy();
		// Copies end up in public bug reports.
		fireEvent.click(screen.getByRole("button", { name: "Copy log" }));
		expect(writeText).toHaveBeenCalledWith("2025-01-02 03:04:05 synced with tG/Lnb18 ✅");
	});

	it("can be selected on the desktop", async () => {
		const { status } = mount({ group: groupOf("me", "peer") });
		status("relay connected (nostr.example.com)");
		await openAdvanced();
		const line = await screen.findByText("relay connected (nostr.example.com)");
		expect(line.closest("[data-selectable]")).toBeTruthy();
	});

	it("isn't shown, and offers nothing to copy, before anything is logged", async () => {
		mount({ group: groupOf("me", "peer") });
		await screen.findByText("Synced");
		await openAdvanced();
		expect(screen.queryByRole("button", { name: "Copy log" })).toBeNull();
	});
});

// Issue #230: the only way to retry was to lock and unlock.
describe("sync now", () => {
	it("restarts sync, and can't be pressed again until that's done", async () => {
		let finish = () => {};
		const syncNow = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
		mount({ group: groupOf("me", "peer"), syncNow });

		const button = (await screen.findByRole("button", { name: "Sync now" })) as HTMLButtonElement;
		fireEvent.click(button);
		expect(syncNow).toHaveBeenCalledTimes(1);
		expect(button.disabled).toBe(true);

		await act(async () => finish());
		expect(button.disabled).toBe(false);
	});

	it("says when the restart fails, on screen and in the log", async () => {
		mount({
			group: groupOf("me", "peer"),
			syncNow: async () => {
				throw new Error("unlock this vault first");
			},
		});
		fireEvent.click(await screen.findByRole("button", { name: "Sync now" }));
		expect(await screen.findByText("unlock this vault first")).toBeTruthy();
		await openAdvanced();
		expect(await screen.findByText("error: unlock this vault first")).toBeTruthy();
	});

	it("isn't offered with no other device to sync with", async () => {
		mount({ group: groupOf("me"), syncNow: async () => {} });
		await screen.findByText("Waiting for a device to join…");
		expect(screen.queryByRole("button", { name: "Sync now" })).toBeNull();
	});

	it("isn't offered while this device can't sync", async () => {
		mount({ group: groupOf("old-me", "peer"), syncNow: async () => {} });
		await screen.findByText(/no longer recognize this one/);
		expect(screen.queryByRole("button", { name: "Sync now" })).toBeNull();
	});

	it("isn't offered where the app can't restart sync", async () => {
		mount({ group: groupOf("me", "peer") });
		await screen.findByText("Synced");
		expect(screen.queryByRole("button", { name: "Sync now" })).toBeNull();
	});
});

// A name given on any device is a synced setting, so every device in the group shows it. The
// device's own default stays in its roster entry, which only it can sign.
// The field saves as you type and shows the hosted relay when nothing is saved. A saved blank looked
// like the default and stopped sync on the desktop and iOS, with a message that named nothing.
describe("the relay setting", () => {
	const relayField = async () => {
		fireEvent.click(await screen.findByRole("button", { name: "Advanced" }));
		return screen.findByLabelText("Nostr relay URL");
	};

	it("forgets the relay when the field is cleared", async () => {
		mount({ group: groupOf("me", "other") });
		fireEvent.change(await relayField(), { target: { value: "" } });

		expect(h.removeMeta).toHaveBeenCalledWith("sync.relay");
		expect(h.setMeta).not.toHaveBeenCalledWith("sync.relay", expect.anything());
	});

	it("treats a field of spaces as cleared", async () => {
		mount({ group: groupOf("me", "other") });
		fireEvent.change(await relayField(), { target: { value: "   " } });

		expect(h.removeMeta).toHaveBeenCalledWith("sync.relay");
	});

	it("saves a relay without the spaces around it", async () => {
		mount({ group: groupOf("me", "other") });
		fireEvent.change(await relayField(), { target: { value: " wss://relay.example.com " } });

		expect(h.setMeta).toHaveBeenCalledWith("sync.relay", "wss://relay.example.com");
		expect(h.removeMeta).not.toHaveBeenCalledWith("sync.relay");
	});

	it("invites over the hosted relay with the field cleared", async () => {
		h.verifyMasterPassword.mockResolvedValueOnce(true);
		h.inviteDevice.mockResolvedValueOnce({ code: "bramble-pair-1.x", shortCode: null });
		mount({ group: groupOf("me", "other") });
		fireEvent.change(await relayField(), { target: { value: "" } });

		fireEvent.click(screen.getByRole("button", { name: "Add a device" }));
		fireEvent.change(await screen.findByLabelText("Master password"), {
			target: { value: "pw" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));

		await vi.waitFor(() => expect(h.inviteDevice).toHaveBeenCalled());
		expect(h.inviteDevice.mock.calls[0]?.[0]).toBe("wss://bramble-relay.flythenimbus.workers.dev");
	});

	// Issue #283: in a one-line field the code looked a few dozen characters long, and the visible
	// part got typed by hand.
	it("shows the whole pairing code, wrapped over several lines", async () => {
		const long = `bramble-pair-1.${"x".repeat(300)}`;
		h.verifyMasterPassword.mockResolvedValueOnce(true);
		h.inviteDevice.mockResolvedValueOnce({ code: long, shortCode: null });
		mount({ group: groupOf("me", "other") });

		fireEvent.click(await screen.findByRole("button", { name: "Add a device" }));
		fireEvent.change(await screen.findByLabelText("Master password"), {
			target: { value: "pw" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));

		const field = await screen.findByRole("textbox", { name: "Pairing code" });
		expect(field.tagName).toBe("TEXTAREA");
		expect((field as HTMLTextAreaElement).value).toBe(long);
		expect((field as HTMLTextAreaElement).readOnly).toBe(true);
	});
});

// Issue #283: with "Immediately" auto-lock, leaving the app to paste the code elsewhere locked the
// vault and ended the invite.
describe("carrying the code to another app", () => {
	const EXP = Date.now() + 120_000;
	const CODE = encodePairingCode({
		v: 1,
		groupKey: "g",
		inviterPub: "p",
		psk: "s",
		relay: "wss://relay.example",
		exp: EXP,
	});

	async function openInvite() {
		h.verifyMasterPassword.mockResolvedValueOnce(true);
		h.inviteDevice.mockResolvedValueOnce({ code: CODE, shortCode: null });
		fireEvent.click(await screen.findByRole("button", { name: "Add a device" }));
		fireEvent.change(await screen.findByLabelText("Master password"), {
			target: { value: "pw" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		await screen.findByRole("textbox", { name: "Pairing code" });
	}

	it("keeps the vault unlocked once the code is copied, until the invite runs out", async () => {
		const keep = vi.fn();
		mount({ group: groupOf("me", "other"), keepUnlockedWhileAway: keep });
		await openInvite();
		expect(keep).not.toHaveBeenCalled();

		fireEvent.click(screen.getByRole("button", { name: "Copy" }));
		expect(keep).toHaveBeenCalledWith(EXP);
	});

	it("stops keeping it unlocked once the code is closed", async () => {
		const keep = vi.fn();
		mount({ group: groupOf("me", "other"), keepUnlockedWhileAway: keep });
		await openInvite();
		fireEvent.click(screen.getByRole("button", { name: "Copy" }));

		// The header's X; the backdrop is labelled Close too.
		const close = screen.getAllByRole("button", { name: "Close" }).at(-1);
		if (!close) throw new Error("no Close button");
		fireEvent.click(close);
		expect(keep).toHaveBeenLastCalledWith(0);
	});

	it("shares the code where the app can, keeping the vault unlocked the same way", async () => {
		const keep = vi.fn();
		const shareText = vi.fn(async (_text: string) => {});
		mount({ group: groupOf("me", "other"), keepUnlockedWhileAway: keep, shareText });
		await openInvite();

		fireEvent.click(screen.getByRole("button", { name: "Share" }));
		expect(keep).toHaveBeenCalledWith(EXP);
		expect(shareText).toHaveBeenCalledWith(CODE);
	});

	it("offers no Share where the app can't share", async () => {
		mount({ group: groupOf("me", "other") });
		await openInvite();
		expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
	});
});

describe("the short code", () => {
	const SHORT = "4821-0937-5562-1847";
	const FULL = "bramble-pair-1.x";

	async function openInvite(shortCode: string | null) {
		h.verifyMasterPassword.mockResolvedValueOnce(true);
		h.inviteDevice.mockResolvedValueOnce({ code: FULL, shortCode });
		const mounted = mount({ group: groupOf("me", "other") });
		fireEvent.click(await screen.findByRole("button", { name: "Add a device" }));
		fireEvent.change(await screen.findByLabelText("Master password"), {
			target: { value: "pw" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		await screen.findByText("Add a device", { selector: "h2" });
		return mounted;
	}
	const fullCode = () => screen.queryByRole("textbox", { name: "Pairing code" });
	const shortCode = () =>
		screen.queryByRole("textbox", { name: "Short code" }) as HTMLInputElement | null;
	const showFull = () =>
		screen.getByRole("button", { name: "Show full code (for older versions)" });

	it("the waiting hint asks for the code to be entered, not pasted", async () => {
		mount({ group: groupOf("me") });
		expect(
			await screen.findByText(
				"Open Bramble on your other device and scan the code, or enter it there.",
			),
		).toBeTruthy();
	});

	it("shows the short code under the QR and the full code behind a disclosure", async () => {
		await openInvite(SHORT);
		expect(((await screen.findByLabelText("Short code")) as HTMLInputElement).value).toBe(SHORT);
		expect(shortCode()?.readOnly).toBe(true);
		expect(screen.getByText("Or type this code on your other device:")).toBeTruthy();
		expect(fullCode()).toBeNull();
		expect(showFull().getAttribute("aria-expanded")).toBe("false");

		fireEvent.click(showFull());
		expect((fullCode() as HTMLTextAreaElement).value).toBe(FULL);
		expect(showFull().getAttribute("aria-expanded")).toBe("true");
	});

	it("copies the short code from its button or a click on the code, with a check", async () => {
		const writeText = vi.fn(async (_text: string) => {});
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		await openInvite(SHORT);
		const button = await screen.findByRole("button", { name: "Copy short code" });
		expect(button.querySelector(".lucide-check")).toBeNull();

		fireEvent.click(button);
		expect(writeText).toHaveBeenLastCalledWith(SHORT);
		await waitFor(() => expect(button.querySelector(".lucide-check")).toBeTruthy());

		writeText.mockClear();
		fireEvent.click(screen.getByRole("textbox", { name: "Short code" }));
		expect(writeText).toHaveBeenCalledWith(SHORT);
	});

	it("notes a wrong try and keeps the short code up", async () => {
		const { emit } = await openInvite(SHORT);
		await screen.findByLabelText("Short code");
		emit({ kind: "short-code-wrong-try", triesLeft: 4 });
		expect(screen.getByText("A wrong code was entered on another device.")).toBeTruthy();
		expect(shortCode()?.value).toBe(SHORT);
	});

	it("takes the short code down after too many wrong tries, keeping the QR and the full code", async () => {
		const { emit } = await openInvite(SHORT);
		await screen.findByLabelText("Short code");
		emit({ kind: "short-code-withdrawn" });
		expect(shortCode()).toBeNull();
		expect(screen.queryByDisplayValue(SHORT)).toBeNull();
		expect(
			screen.getByText("Too many wrong tries. Scan the QR code, or generate a new code."),
		).toBeTruthy();
		fireEvent.click(showFull());
		expect((fullCode() as HTMLTextAreaElement).value).toBe(FULL);
	});

	it("shows the full code in its place once the short code stops working", async () => {
		const { emit } = await openInvite(SHORT);
		await screen.findByLabelText("Short code");
		emit({ kind: "short-code-ended" });
		expect(shortCode()).toBeNull();
		expect(
			screen.queryByRole("button", { name: "Show full code (for older versions)" }),
		).toBeNull();
		expect((fullCode() as HTMLTextAreaElement).value).toBe(FULL);
	});

	it("never shows a short code whose room failed before the invite came back", async () => {
		h.verifyMasterPassword.mockResolvedValueOnce(true);
		const { emit } = mount({ group: groupOf("me", "other") });
		h.inviteDevice.mockImplementationOnce(async () => {
			emit({ kind: "short-code-ended" });
			return { code: FULL, shortCode: SHORT };
		});
		fireEvent.click(await screen.findByRole("button", { name: "Add a device" }));
		fireEvent.change(await screen.findByLabelText("Master password"), {
			target: { value: "pw" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		await screen.findByRole("textbox", { name: "Pairing code" });
		expect(shortCode()).toBeNull();
	});

	it("shows the full code as before when there is no short code", async () => {
		await openInvite(null);
		expect(shortCode()).toBeNull();
		expect(
			screen.queryByRole("button", { name: "Show full code (for older versions)" }),
		).toBeNull();
		expect((fullCode() as HTMLTextAreaElement).value).toBe(FULL);
	});
});

describe("device names", () => {
	const STAMP = { wall: 5, counter: 0, node: "me" };
	function synced(settings: SyncedSettings | undefined, ready = true) {
		const writes: [string, unknown][] = [];
		const access: SyncedSettingsAccess = {
			settings,
			ready,
			set: async (key, value) => {
				writes.push([key, value]);
			},
		};
		return { access, writes };
	}
	const rename = async (device: string, typed: string, key: string) => {
		fireEvent.click(await screen.findByRole("button", { name: `Options for ${device}` }));
		fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
		const field = screen.getByLabelText("Device name");
		fireEvent.change(field, { target: { value: typed } });
		fireEvent.keyDown(field, { key });
	};

	it("shows the name a device was given over its own", async () => {
		const { access } = synced({ [deviceNameKey("peer")]: { hlc: STAMP, value: "Work laptop" } });
		mount({ group: groupOf("me", "peer"), synced: access });
		expect(await screen.findByText("Work laptop")).toBeTruthy();
		expect(screen.queryByText("peer")).toBeNull();
		expect(screen.getByRole("button", { name: "Options for Work laptop" })).toBeTruthy();
	});

	it("shows the device's own name again once the given one is cleared", async () => {
		const { access } = synced({ [deviceNameKey("peer")]: { hlc: STAMP, value: null } });
		mount({ group: groupOf("me", "peer"), synced: access });
		expect(await screen.findByText("peer")).toBeTruthy();
	});

	it("names any device in the group, this one included", async () => {
		const { access, writes } = synced(undefined);
		mount({ group: groupOf("me", "peer"), synced: access });
		await rename("peer", "  Work laptop ", "Enter");
		await rename("me", "Phone", "Enter");
		expect(writes).toEqual([
			[deviceNameKey("peer"), "Work laptop"],
			[deviceNameKey("me"), "Phone"],
		]);
	});

	it("clears the name when the field is emptied, and keeps it on Escape", async () => {
		const { access, writes } = synced({
			[deviceNameKey("peer")]: { hlc: STAMP, value: "Work laptop" },
		});
		mount({ group: groupOf("me", "peer"), synced: access });
		await rename("Work laptop", "Desk", "Escape");
		expect(writes).toEqual([]);
		await rename("Work laptop", "", "Enter");
		expect(writes).toEqual([[deviceNameKey("peer"), null]]);
	});

	it("writes nothing when the name is left as it was", async () => {
		const { access, writes } = synced(undefined);
		mount({ group: groupOf("me", "peer"), synced: access });
		await rename("peer", "peer", "Enter");
		expect(writes).toEqual([]);
	});

	it("offers no rename while the vault's settings can't be written", async () => {
		const { access } = synced(undefined, false);
		mount({ group: groupOf("me", "peer"), synced: access });
		expect(await screen.findByText("peer")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /^Rename/ })).toBeNull();
	});
});

describe("removing a device", () => {
	const keyed = (id: string, sigKey: string) => ({ ...device(id), sigKey, sig: "s" });
	const group = {
		groupKey: "k",
		roster: {
			devices: [device("me"), keyed("phone", "P"), keyed("phone2", "P"), keyed("tablet", "T")],
			revoked: [],
		},
	};

	it("names another entry of the same device, which goes with it", async () => {
		mount({ group });
		await removeFromList("phone");
		expect(
			await screen.findByText("This also removes phone2, which uses the same keys."),
		).toBeTruthy();
	});

	it("drops that line on Cancel", async () => {
		mount({ group });
		await removeFromList("phone");
		await screen.findByText(/This also removes phone2/);
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(screen.queryByText(/This also removes/)).toBeNull();
	});

	it("says nothing extra for a device alone on its keys", async () => {
		mount({ group });
		await removeFromList("tablet");
		await screen.findByRole("button", { name: "Remove" });
		expect(screen.queryByText(/This also removes/)).toBeNull();
	});
});

describe("what each device needs", () => {
	const device = (id: string, publicKey: string, label: string) => ({
		id,
		publicKey,
		label,
		addedAt: 1,
		hlc: { wall: 1, counter: 0, node: id },
	});
	const laptop = device("d1", "me", "Laptop");
	const phone = device("d2", "pk-phone", "Phone");
	const tablet = device("d3", "pk-tablet", "Tablet");
	const admit = (key: string, ...entries: ReturnType<typeof device>[]) => ({
		kind: "admit",
		key,
		devices: entries.map((e) => ({ id: e.id, publicKey: e.publicKey, addedAt: e.addedAt })),
		sig: "s",
	});
	const group = (records: unknown[] = []) => ({
		groupKey: "k",
		roster: { devices: [laptop, phone], revoked: [], records },
	});
	const keyed = { "sync.admission": { slotId: "s", key: "K", previous: [] } };

	it("says when a synced vault has no master password", async () => {
		h.hasPasswordSlot = false;
		mount({ group: group() });
		await screen.findByText(
			"This vault has no master password. Turn one on to let new devices sync here.",
		);
	});

	it("asks for the master password when this device has no key", async () => {
		mount({ group: group() });
		await screen.findByText("Enter your master password to finish securing sync");
	});

	it("turns a waiting device away", async () => {
		mount({
			group: group(),
			meta: { "sync.waiting": [{ entry: tablet, records: [], at: Date.now() }] },
		});
		await screen.findByText("Tablet wants to sync");
		fireEvent.click(screen.getByRole("button", { name: "Remove Tablet" }));
		// What the user saw, so a device that changed under it is refused rather than removed.
		await waitFor(() =>
			expect(h.removeWaitingDevice).toHaveBeenCalledWith({ entry: tablet, introduced: false }),
		);
	});

	it("says so when the device to remove changed before the tap", async () => {
		h.removeWaitingDevice.mockResolvedValueOnce(false);
		mount({
			group: group(),
			meta: { ...keyed, "sync.introduced": { devices: introduced("K"), declined: [] } },
		});
		fireEvent.click(await screen.findByRole("button", { name: "Remove A device" }));
		await waitFor(() =>
			expect(h.removeWaitingDevice).toHaveBeenCalledWith({ entry: tablet, introduced: true }),
		);
		await screen.findByText("Couldn't remove it. It changed: look again.");
	});

	it("names a device that is waiting", async () => {
		mount({
			group: group(),
			meta: { "sync.waiting": [{ entry: tablet, records: [], at: Date.now() }] },
		});
		await screen.findByText("Tablet wants to sync");
	});

	it("says when a waiting device uses another password", async () => {
		const waiting = [{ entry: tablet, records: [admit("J", tablet)], at: Date.now() }];
		mount({ group: group(), meta: { ...keyed, "sync.waiting": waiting } });
		await screen.findByText(
			"Added from a device using a different master password. Make the passwords match.",
		);
	});

	it("says when a waiting device has no record", async () => {
		mount({
			group: group(),
			meta: { ...keyed, "sync.waiting": [{ entry: tablet, records: [], at: Date.now() }] },
		});
		// A device a member named with no record: whoever added it was an older version, or it's a
		// current one whose master password wasn't typed since it updated. Either way the fix is there.
		await screen.findByText("Open Bramble on that device and enter your master password there.");
		expect(screen.queryByText(/older version/)).toBeNull();
	});

	it("stays up when a device's added date is past any a date can be", async () => {
		const far = { ...tablet, addedAt: 9e15 };
		const introducedFar = [{ entry: far, records: [], at: Date.now(), introduced: true }];
		mount({
			group: {
				groupKey: "k",
				roster: { devices: [laptop, { ...phone, addedAt: 9e15 }], revoked: [] },
			},
			meta: { ...keyed, "sync.introduced": { devices: introducedFar, declined: [] } },
		});
		expect(await screen.findByText("pk-p hone")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Options for Phone" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Stop syncing this device" })).toBeTruthy();
		// Dropped on the way in, as a member's roster drops it.
		expect(screen.queryByText(/Tablet wants to sync/)).toBeNull();
	});

	it("says when this device's password is old", async () => {
		const moved = { kind: "link", from: "K", to: "K2", sig: "s" };
		mount({ group: group([admit("K", laptop, phone), moved]), meta: keyed });
		await screen.findByText(
			"Your master password was changed on another device. Change it here too.",
		);
	});

	it("tags a device no record admits", async () => {
		mount({ group: group([admit("K", laptop)]), meta: keyed });
		await screen.findByText("Phone");
		expect(screen.getAllByText("Not confirmed")).toHaveLength(1);
	});

	it("a wrong password is refused and derives nothing", async () => {
		mount({ group: group() });
		fireEvent.click(await screen.findByRole("button", { name: "Enter master password" }));
		fireEvent.change(screen.getByLabelText("Master password"), { target: { value: "wrong" } });
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		await screen.findByText("Incorrect master password");
		expect(h.confirmSyncPassword).toHaveBeenCalledWith("wrong");
	});

	it("disconnecting forgets the admission state and the waiting list", async () => {
		mount({ group: group(), meta: keyed });
		fireEvent.click(await screen.findByRole("button", { name: "Stop syncing this device" }));
		fireEvent.click(await screen.findByRole("button", { name: "Stop syncing" }));
		await vi.waitFor(() =>
			expect(h.removeMeta.mock.calls.map((c) => (c as unknown[])[0])).toEqual(
				expect.arrayContaining([
					"sync.group",
					"sync.admission",
					"sync.waiting",
					"sync.introduced",
					"sync.hearings",
				]),
			),
		);
	});

	it("a device admitted elsewhere no longer shows as waiting", async () => {
		mount({ group: group(), meta: { "sync.waiting": [{ entry: phone, records: [], at: 1 }] } });
		await screen.findByText("Laptop");
		expect(screen.queryByText("Phone wants to sync")).toBeNull();
	});

	const introduced = (key: string) => [
		{ entry: tablet, records: [admit(key, tablet)], at: Date.now(), introduced: true },
	];

	it("lets in a device that introduced itself, with a tap, once this device has a key", async () => {
		mount({ group: group(), meta: { ...keyed, "sync.waiting": introduced("K") } });
		await screen.findByText("Let it in if it's yours.");
		fireEvent.click(screen.getByRole("button", { name: "Let A device in" }));
		// The device the user saw: one that changed under it is refused.
		await waitFor(() => expect(h.letInWaitingDevice).toHaveBeenCalledWith(tablet));
		expect(h.confirmSyncPassword).not.toHaveBeenCalled();
	});

	it("asks for the master password first on a device with no key", async () => {
		h.confirmSyncPassword.mockResolvedValueOnce("ready");
		mount({ group: group(), meta: { "sync.waiting": introduced("K") } });
		fireEvent.click(await screen.findByRole("button", { name: "Let A device in" }));
		expect(h.letInWaitingDevice).not.toHaveBeenCalled();
		fireEvent.change(screen.getByLabelText("Master password"), { target: { value: "master" } });
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		await waitFor(() => expect(h.letInWaitingDevice).toHaveBeenCalledWith(tablet));
		expect(h.confirmSyncPassword).toHaveBeenCalledWith("master");
	});

	it("offers a way in for a device a member named with a record this device trusts", async () => {
		const named = [{ entry: tablet, records: [admit("K", tablet)], at: Date.now() }];
		mount({ group: group(), meta: { ...keyed, "sync.waiting": named } });
		await screen.findByText("Tablet wants to sync");
		fireEvent.click(screen.getByRole("button", { name: "Let Tablet in" }));
		await waitFor(() => expect(h.letInWaitingDevice).toHaveBeenCalledWith(tablet));
		// Its own word only: that line is for a device that introduced itself.
		expect(screen.queryByText("Let it in if it's yours.")).toBeNull();
	});

	it("offers no Let in for a device a member named on another password", async () => {
		const named = [{ entry: tablet, records: [admit("J", tablet)], at: Date.now() }];
		mount({ group: group(), meta: { ...keyed, "sync.waiting": named } });
		await screen.findByText(
			"Added from a device using a different master password. Make the passwords match.",
		);
		expect(screen.queryByRole("button", { name: "Let Tablet in" })).toBeNull();
	});

	it("shows a device that can't show it was added by its key alone, with what to do, and no way in", async () => {
		const bare = [
			{ entry: { ...tablet, label: "Your bank" }, records: [], at: Date.now(), introduced: true },
		];
		mount({
			group: group(),
			meta: { ...keyed, "sync.introduced": { devices: bare, declined: [] } },
		});
		await screen.findByText("A device is trying to sync with this one.");
		expect(
			screen.getByText("Open Bramble on your other devices and enter your master password there."),
		).toBeTruthy();
		expect(screen.queryByText(/Your bank/)).toBeNull();
		expect(screen.getByText("pk-t able t")).toBeTruthy();
		expect(screen.queryByText(/^pk-t able t · added/)).toBeNull();
		expect(screen.queryByRole("button", { name: /Let .* in/ })).toBeNull();
		cleanup();
		// Records under a key this device doesn't trust are no better.
		mount({ group: group(), meta: { ...keyed, "sync.waiting": introduced("J") } });
		await screen.findByText("A device is trying to sync with this one.");
		expect(screen.queryByText(/different master password/)).toBeNull();
	});

	it("turns away a device that can't show it was added, here alone", async () => {
		// The review's proof: eight such rows, from knocks under keys made up for them, offered nothing.
		const bare = [{ entry: tablet, records: [], at: Date.now(), introduced: true }];
		mount({
			group: group(),
			meta: { ...keyed, "sync.introduced": { devices: bare, declined: [] } },
		});
		await screen.findByText("A device is trying to sync with this one.");
		fireEvent.click(screen.getByRole("button", { name: "Remove A device" }));
		await waitFor(() =>
			expect(h.removeWaitingDevice).toHaveBeenCalledWith({ entry: tablet, introduced: true }),
		);
		cleanup();
		// And one whose records are under a key this device doesn't trust.
		h.removeWaitingDevice.mockResolvedValueOnce(false);
		mount({ group: group(), meta: { ...keyed, "sync.waiting": introduced("J") } });
		await screen.findByText("A device is trying to sync with this one.");
		fireEvent.click(screen.getByRole("button", { name: "Remove A device" }));
		await screen.findByText("Couldn't remove it. It changed: look again.");
	});

	it("shows a waiting device's key and when it was added, as a member's roster gave them", async () => {
		const named = [{ entry: tablet, records: [], at: Date.now() }];
		mount({ group: group(), meta: { ...keyed, "sync.waiting": named } });
		await screen.findByText("Tablet wants to sync");
		expect(screen.getAllByText(/^pk-t able t · added /)).toHaveLength(1);
	});

	it("shows nothing a device that introduced itself says of itself but its key", async () => {
		const own = [{ ...introduced("K")[0], entry: { ...tablet, label: "Your bank's phone" } }];
		mount({
			group: group(),
			meta: { ...keyed, "sync.introduced": { devices: own, declined: [] } },
		});
		await screen.findByText("A device wants to sync");
		expect(screen.queryByText(/Your bank/)).toBeNull();
		expect(screen.getByText("pk-t able t")).toBeTruthy();
		expect(screen.queryByText(/^pk-t able t · added/)).toBeNull();
	});

	it("shows sixteen characters of each key, in fours, so another device's can't be made to match", async () => {
		const key = "Tt9Kq2ZxV7mWbN4cR8sLpY3dF6gH1jA5eU0oQiXwSzE=";
		const me = { ...laptop, publicKey: key };
		mount({
			group: { groupKey: "k", roster: { devices: [me, phone], revoked: [] } },
			syncDevicePublicKey: async () => key,
		});
		expect(await screen.findByText(/^Tt9K q2Zx V7mW bN4c · added /)).toBeTruthy();
	});

	it("reads devices that introduced themselves from their own place", async () => {
		const own = { devices: introduced("K"), declined: [] };
		mount({ group: group(), meta: { ...keyed, "sync.introduced": own } });
		await screen.findByText("Let it in if it's yours.");
	});

	it("says so when a device can't be let in", async () => {
		h.letInWaitingDevice.mockResolvedValueOnce(false);
		mount({ group: group(), meta: { ...keyed, "sync.waiting": introduced("K") } });
		fireEvent.click(await screen.findByRole("button", { name: "Let A device in" }));
		await screen.findByText("Couldn't let it in.");
		cleanup();
		h.letInWaitingDevice.mockRejectedValueOnce(new Error("disk full"));
		mount({ group: group(), meta: { ...keyed, "sync.waiting": introduced("K") } });
		fireEvent.click(await screen.findByRole("button", { name: "Let A device in" }));
		await screen.findByText("Couldn't let it in.");
	});

	it("says so when letting it in fails after the password box has closed", async () => {
		h.confirmSyncPassword.mockResolvedValueOnce("ready");
		h.letInWaitingDevice.mockRejectedValueOnce(new Error("disk full"));
		mount({ group: group(), meta: { "sync.waiting": introduced("K") } });
		fireEvent.click(await screen.findByRole("button", { name: "Let A device in" }));
		fireEvent.change(screen.getByLabelText("Master password"), { target: { value: "master" } });
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		await screen.findByText("Couldn't let it in.");
		expect(screen.queryByLabelText("Master password")).toBeNull();
	});

	it("says so when this device can't check new devices, or the check fails", async () => {
		h.confirmSyncPassword.mockResolvedValueOnce("unsupported");
		mount({ group: group() });
		fireEvent.click(await screen.findByRole("button", { name: "Enter master password" }));
		fireEvent.change(screen.getByLabelText("Master password"), { target: { value: "master" } });
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		await screen.findByText("This device can't check new devices.");
		h.confirmSyncPassword.mockRejectedValueOnce(new Error("argon2 failed"));
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		await screen.findByText("Something went wrong. Please try again.");
		expect(screen.getByLabelText("Master password")).toBeTruthy();
	});
});

// Pairing again holds this vault's group out of storage while the key changes, so the panel drops to
// its not-in-a-group view. The dialog has to outlast that: it shows the symbols to compare and
// any error.
describe("Pair again", () => {
	it("stays open while the group is held out of storage", async () => {
		const opts: { group?: unknown } = { group: groupOf("me", "peer") };
		const { emit } = mount(opts);
		await screen.findByText("Synced");
		await openAdvanced();
		fireEvent.click(await screen.findByRole("button", { name: "Pair again" }));
		expect(screen.getByRole("dialog")).toBeTruthy();
		opts.group = undefined;
		emit({ kind: "roster" } as SyncEvent);
		await waitFor(() =>
			expect(screen.queryByRole("button", { name: "Stop syncing this device" })).toBeNull(),
		);
		expect(screen.getByRole("dialog")).toBeTruthy();
		expect(screen.getByPlaceholderText(/Type the 16-digit code/i)).toBeTruthy();
	});
});
