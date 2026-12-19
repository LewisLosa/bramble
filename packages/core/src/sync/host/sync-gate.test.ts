import { describe, expect, it } from "vitest";
import { createSyncGate, type SyncLease } from "./sync-gate";

/** A vault that locks and unlocks, and a lease the other app may hold. */
function setup(opts: { locked?: boolean; free?: boolean } = {}) {
	const vault = new Set<(locked: boolean) => void>();
	let locked = opts.locked ?? true;
	const lease = {
		free: opts.free ?? true,
		held: false,
		log: [] as string[],
		/** A claim waits on this when set, as the desktop app's does for the CLI. */
		wait: null as Promise<void> | null,
	};
	const leasePort: SyncLease = {
		async claim() {
			lease.log.push("claim");
			if (lease.wait) await lease.wait;
			if (!lease.free) return false;
			lease.held = true;
			return true;
		},
		async release() {
			lease.log.push("release");
			lease.held = false;
		},
	};
	const gate = createSyncGate({
		onVaultStateChange: (cb) => {
			vault.add(cb);
			return () => vault.delete(cb);
		},
		isLocked: async () => locked,
		lease: leasePort,
	});
	const seen: boolean[] = [];
	gate.onVaultStateChange((l) => seen.push(l));
	const setLocked = async (next: boolean) => {
		locked = next;
		for (const cb of vault) cb(next);
		await settle();
	};
	return { gate, lease, seen, setLocked };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("the sync gate", () => {
	it("opens on unlock while the lease is free, and lets it go on lock", async () => {
		const { gate, lease, seen, setLocked } = setup();
		gate.start();
		await setLocked(false);
		expect(gate.holding()).toBe(true);
		expect(lease.held).toBe(true);
		await setLocked(true);
		expect(seen).toEqual([false, true]);
		expect(lease.held).toBe(false);
		expect(await gate.isLocked()).toBe(true);
	});

	it("stays shut while the other app holds the lease, and opens when retried after", async () => {
		const { gate, lease, seen, setLocked } = setup({ free: false });
		gate.start();
		await setLocked(false);
		expect(gate.holding()).toBe(false);
		expect(seen).toEqual([]);
		lease.free = true;
		await gate.retry();
		expect(seen).toEqual([false]);
	});

	it("yields while unlocked, telling the hosts before the lease goes and after work in flight", async () => {
		const { gate, lease, seen, setLocked } = setup();
		const order: string[] = [];
		gate.onVaultStateChange((l) => order.push(l ? "hosts stop" : "hosts start"));
		gate.settleWith(async () => order.push(`settled while held: ${lease.held}`));
		gate.start();
		await setLocked(false);
		await gate.yieldLease();
		expect(order).toEqual(["hosts start", "hosts stop", "settled while held: true"]);
		expect(lease.held).toBe(false);
		expect(seen).toEqual([false, true]);
	});

	it("gives back a lease that arrives after the vault locked", async () => {
		const { gate, lease, seen, setLocked } = setup();
		let arrive = () => {};
		lease.wait = new Promise((r) => {
			arrive = r;
		});
		gate.start();
		await setLocked(false);
		await setLocked(true);
		arrive();
		await settle();
		await settle();
		expect(seen).toEqual([]);
		expect(lease.held).toBe(false);
		expect(lease.log).toEqual(["claim", "release"]);
	});

	it("opens at start onto a vault already unlocked", async () => {
		const { gate, seen } = setup({ locked: false });
		gate.start();
		await settle();
		await settle();
		expect(seen).toEqual([false]);
	});

	it("lets the lease go when stopped", async () => {
		const { gate, lease, setLocked } = setup();
		const stop = gate.start();
		await setLocked(false);
		stop();
		await settle();
		expect(lease.held).toBe(false);
	});
});
