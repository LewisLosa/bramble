import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	calls: [] as string[],
	vault: null as ((locked: boolean) => void) | null,
	locked: true,
	/** The CLI holding the lease: the hold waits on this. */
	cliLetGo: null as Promise<void> | null,
}));

vi.mock("@tauri-apps/api/core", () => ({
	invoke: async (command: string) => {
		h.calls.push(command);
		if (command === "storage_hold_sync" && h.cliLetGo) await h.cliLetGo;
	},
}));
vi.mock("../adapters/crypto", () => ({ desktopCrypto: { isLocked: async () => h.locked } }));
vi.mock("../adapters/vault-session", () => ({
	onVaultStateChange: (cb: (locked: boolean) => void) => {
		h.vault = cb;
		return () => {};
	},
}));

const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
	vi.resetModules();
	h.calls.length = 0;
	h.vault = null;
	h.locked = true;
	h.cliLetGo = null;
});

describe("the desktop app's sync gate", () => {
	it("starts sync on unlock only once it holds the lease, and lets it go on lock after sync stops", async () => {
		const { syncGate } = await import("./gate");
		const told: string[] = [];
		syncGate.onVaultStateChange((locked) => told.push(locked ? "stop" : "start"));
		syncGate.settleWith(async () => told.push("settled"));
		syncGate.start();
		let letGo = () => {};
		h.cliLetGo = new Promise((r) => {
			letGo = r;
		});
		h.vault?.(false);
		await tick();
		// The CLI still syncs: nothing starts here yet.
		expect(h.calls).toEqual(["storage_hold_sync"]);
		expect(told).toEqual([]);
		letGo();
		await tick();
		expect(told).toEqual(["start"]);
		h.vault?.(true);
		await tick();
		expect(told).toEqual(["start", "stop", "settled"]);
		expect(h.calls).toEqual(["storage_hold_sync", "storage_release_sync"]);
	});
});
