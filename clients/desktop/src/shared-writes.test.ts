import { withVaultWriteLock } from "@core/vault/write-lock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ calls: [] as string[], changed: false }));

vi.mock("@tauri-apps/api/core", () => ({
	invoke: async (command: string, args?: { token?: number }) => {
		h.calls.push(args?.token === undefined ? command : `${command}:${args.token}`);
		if (command === "storage_hold_writes") return 7;
		if (command === "storage_changed_elsewhere") return h.changed;
		return null;
	},
}));

const { reloadOnOtherWrites, shareVaultWrites } = await import("./shared-writes");
const { onExternalChange } = await import("./adapters/vault-session");
const { setProcessWriteLock } = await import("@core/vault/write-lock");

beforeEach(() => {
	h.calls.length = 0;
	h.changed = false;
});
afterEach(() => setProcessWriteLock(undefined));

describe("shareVaultWrites", () => {
	it("holds the shell's lock across a whole write section and gives the same token back", async () => {
		shareVaultWrites();
		await withVaultWriteLock(async () => {
			h.calls.push("write");
		});
		expect(h.calls).toEqual(["storage_hold_writes", "write", "storage_release_writes:7"]);
	});
});

describe("reloadOnOtherWrites", () => {
	it("reloads the open vault when the window comes forward after another app wrote", async () => {
		const target = new EventTarget();
		let reloads = 0;
		const off = onExternalChange(() => reloads++);
		const stop = reloadOnOtherWrites(target as unknown as Window);
		target.dispatchEvent(new Event("focus"));
		await vi.waitFor(() => expect(h.calls).toContain("storage_changed_elsewhere"));
		expect(reloads).toBe(0);
		h.changed = true;
		target.dispatchEvent(new Event("focus"));
		await vi.waitFor(() => expect(reloads).toBe(1));
		stop();
		target.dispatchEvent(new Event("focus"));
		await new Promise((r) => setTimeout(r, 10));
		expect(reloads).toBe(1);
		off();
	});
});
