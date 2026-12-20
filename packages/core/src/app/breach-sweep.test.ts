import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BreachResult, BreachStatus, Entry, LoginEntry } from "../hooks/useVault";
import { BREACH_RECHECK_MS } from "../util/pwned";
import {
	type BreachSweep,
	backgroundWait,
	dueForBreachCheck,
	newBreachSweep,
	SWEEP_ATTEMPTS,
	SWEEP_CONCURRENCY,
	SWEEP_SAVE_EVERY,
	SWEEP_WAIT_MS,
	sweepBreaches,
} from "./breach-sweep";

const NOW = 100 * BREACH_RECHECK_MS;

const login = (id: string, over: Partial<LoginEntry> = {}): LoginEntry => ({
	id,
	type: "login",
	name: id,
	urls: [],
	username: "u",
	password: `pw-${id}`,
	...over,
});

const logins = (n: number) => Array.from({ length: n }, (_, i) => login(`l${i}`));

/** A vault the sweep reads and writes, with a check that answers on demand. */
function fakeVault(
	entries: Entry[],
	check?: (password: string) => Promise<BreachStatus | undefined>,
) {
	const vault = { entries, saves: [] as BreachResult[][], checked: [] as string[] };
	let inFlight = 0;
	let maxInFlight = 0;
	const deps = {
		wait: async () => {},
		due: () => dueForBreachCheck(vault.entries, NOW),
		check: async (password: string) => {
			vault.checked.push(password);
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			try {
				// Yields like a request would, so checks started together overlap.
				await new Promise((r) => setTimeout(r, 0));
				return check ? await check(password) : { leaked: password.endsWith("bad"), checkedAt: NOW };
			} finally {
				inFlight -= 1;
			}
		},
		save: async (results: BreachResult[]) => {
			vault.saves.push(results);
			const byId = new Map(results.map((r) => [r.id, r.breach]));
			vault.entries = vault.entries.map((e) =>
				byId.has(e.id) ? ({ ...e, breach: byId.get(e.id) } as Entry) : e,
			);
		},
	};
	return { vault, deps, maxInFlight: () => maxInFlight };
}

describe("dueForBreachCheck", () => {
	it("picks live logins with a password and no recent result", () => {
		const entries: Entry[] = [
			login("never"),
			login("stale", { breach: { leaked: false, checkedAt: NOW - BREACH_RECHECK_MS - 1 } }),
			login("fresh", { breach: { leaked: false, checkedAt: NOW - 1000 } }),
			login("archived", { archivedAt: 1 }),
			login("blank", { password: "" }),
			{ id: "partial", type: "login", name: "partial" } as LoginEntry,
			{ id: "n", type: "note", name: "n" },
		];
		expect(dueForBreachCheck(entries, NOW).map((e) => e.id)).toEqual(["never", "stale"]);
	});

	// Otherwise short sessions would check the top of the list again every week and never reach
	// the rest.
	it("puts the logins never checked first, then the ones checked longest ago", () => {
		const checked = (id: string, weeksAgo: number) =>
			login(id, { breach: { leaked: false, checkedAt: NOW - weeksAgo * BREACH_RECHECK_MS - 1 } });
		const entries = [checked("two", 2), checked("three", 3), login("new"), checked("one", 1)];
		expect(dueForBreachCheck(entries, NOW).map((e) => e.id)).toEqual([
			"new",
			"three",
			"two",
			"one",
		]);
	});
});

describe("a sweep nobody asked for", () => {
	/** Waits that last until the test ends them. */
	function heldWaits() {
		const ends: (() => void)[] = [];
		return {
			wait: () => new Promise<void>((r) => ends.push(r)),
			started: () => ends.length,
			end: async () => {
				ends.at(-1)?.();
				await new Promise((r) => setTimeout(r, 5));
			},
		};
	}

	it("waits before each check, the first included", async () => {
		const f = fakeVault(logins(3));
		const waits = heldWaits();
		const done = sweepBreaches(newBreachSweep(), { ...f.deps, wait: waits.wait });
		for (const n of [1, 2, 3]) {
			await new Promise((r) => setTimeout(r, 5));
			expect(waits.started()).toBe(n);
			expect(f.vault.checked).toHaveLength(n - 1);
			await waits.end();
			expect(f.vault.checked).toHaveLength(n);
		}
		await done;
		expect(waits.started()).toBe(3);
	});

	it("checks nothing when the vault locks during a wait", async () => {
		const f = fakeVault(logins(3));
		const waits = heldWaits();
		const sweep = newBreachSweep();
		const done = sweepBreaches(sweep, { ...f.deps, wait: waits.wait });
		sweep.cancelled = true;
		await waits.end();
		await done;
		expect(f.vault.checked).toEqual([]);
	});

	it("checks the password a login has once the wait is over", async () => {
		const f = fakeVault([login("a")]);
		const waits = heldWaits();
		const done = sweepBreaches(newBreachSweep(), { ...f.deps, wait: waits.wait });
		f.vault.entries = [login("a", { password: "changed" })];
		await waits.end();
		await done;
		expect(f.vault.checked).toEqual(["changed"]);
	});

	// A popup closes without warning, and each save seals the whole vault and starts a mailbox round.
	it("saves the first result at once, then fewer and fewer times", async () => {
		const f = fakeVault(logins(75));
		await sweepBreaches(newBreachSweep(), f.deps);
		expect(f.vault.saves.map((s) => s.length)).toEqual([1, 1, 2, 4, 8, 16, 20, 20, 3]);
	});

	it("goes on after a check that failed, and tries it again", async () => {
		let failed = false;
		const f = fakeVault(logins(2), async (password) => {
			if (password === "pw-l0" && !failed) {
				failed = true;
				return undefined;
			}
			return { leaked: false, checkedAt: NOW };
		});
		const sweep = newBreachSweep();
		await sweepBreaches(sweep, f.deps);
		expect(sweep.halted).toBe(false);
		expect(dueForBreachCheck(f.vault.entries, NOW)).toEqual([]);
	});

	it("stops after several failures in a row, and keeps what it has", async () => {
		const f = fakeVault(logins(9), async (password) =>
			["pw-l0", "pw-l1", "pw-l2"].includes(password)
				? { leaked: false, checkedAt: NOW }
				: undefined,
		);
		const sweep = newBreachSweep();
		await sweepBreaches(sweep, f.deps);
		expect(sweep.halted).toBe(true);
		expect(f.vault.checked).toHaveLength(3 + SWEEP_ATTEMPTS);
		expect(f.vault.saves.flat().map((r) => r.id)).toEqual(["l0", "l1", "l2"]);
	});
});

describe("backgroundWait", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	/** How long one wait takes. */
	async function length(): Promise<number> {
		const from = Date.now();
		const done = backgroundWait();
		await vi.runAllTimersAsync();
		await done;
		return Date.now() - from;
	}

	it("is different each time, and half a minute on average", async () => {
		const waits: number[] = [];
		for (let i = 0; i < 2000; i++) waits.push(await length());
		expect(new Set(waits).size).toBeGreaterThan(1500);
		const mean = waits.reduce((a, b) => a + b, 0) / waits.length;
		expect(mean).toBeGreaterThan(SWEEP_WAIT_MS * 0.85);
		expect(mean).toBeLessThan(SWEEP_WAIT_MS * 1.15);
	});

	// A phone back in the app, a laptop opened: the timer that was due meanwhile fires at that moment.
	it("starts over when the device slept through its end", async () => {
		let over = false;
		void backgroundWait().then(() => {
			over = true;
		});
		vi.setSystemTime(Date.now() + 60 * 60_000);
		await vi.advanceTimersToNextTimerAsync();
		expect(over).toBe(false);
		await vi.runAllTimersAsync();
		expect(over).toBe(true);
	});
});

describe("a sweep the user asked for", () => {
	it("checks every due login and saves the results", async () => {
		const { vault, deps } = fakeVault([login("a"), login("bad")]);
		const sweep = newBreachSweep(true);
		await sweepBreaches(sweep, deps);
		expect(vault.entries.map((e) => (e as LoginEntry).breach)).toEqual([
			{ leaked: false, checkedAt: NOW },
			{ leaked: true, checkedAt: NOW },
		]);
		expect(sweep).toMatchObject({ running: false, halted: false });
	});

	it("never waits", async () => {
		const f = fakeVault(logins(9));
		const wait = vi.fn(async () => {});
		await sweepBreaches(newBreachSweep(true), { ...f.deps, wait });
		expect(f.vault.checked).toHaveLength(9);
		expect(wait).not.toHaveBeenCalled();
	});

	it("waits before the checks of a later pass", async () => {
		const f = fakeVault([login("a")]);
		const wait = vi.fn(async () => {});
		const sweep = newBreachSweep(true);
		await sweepBreaches(sweep, { ...f.deps, wait });
		f.vault.entries = [...f.vault.entries, login("b")];
		await sweepBreaches(sweep, { ...f.deps, wait });
		expect(f.vault.checked).toEqual(["pw-a", "pw-b"]);
		expect(wait).toHaveBeenCalledTimes(1);
	});

	it("keeps a few checks in flight at once, not one per login", async () => {
		const f = fakeVault(logins(SWEEP_CONCURRENCY * 3));
		await sweepBreaches(newBreachSweep(true), f.deps);
		expect(f.vault.checked).toHaveLength(SWEEP_CONCURRENCY * 3);
		expect(f.maxInFlight()).toBe(SWEEP_CONCURRENCY);
	});

	it("saves in batches rather than once per check", async () => {
		const f = fakeVault(logins(SWEEP_SAVE_EVERY * 2 + 3));
		await sweepBreaches(newBreachSweep(true), f.deps);
		expect(f.vault.saves.map((s) => s.length)).toEqual([SWEEP_SAVE_EVERY, SWEEP_SAVE_EVERY, 3]);
	});

	// Offline, every remaining check would wait out its timeout. What was checked is kept.
	it("stops at the first failed check, saves what it has, and stays stopped", async () => {
		const f = fakeVault(logins(10), async (pw) =>
			pw === "pw-l5" ? undefined : { leaked: false, checkedAt: NOW },
		);
		const sweep = newBreachSweep(true);
		await sweepBreaches(sweep, f.deps);
		expect(sweep.halted).toBe(true);
		expect(f.vault.checked).toHaveLength(8);
		expect(f.vault.saves.flat().map((r) => r.id)).toEqual([
			"l0",
			"l1",
			"l2",
			"l3",
			"l4",
			"l6",
			"l7",
		]);
		await sweepBreaches(sweep, f.deps);
		expect(f.vault.checked).toHaveLength(8);
	});

	it("halts when a save fails", async () => {
		const f = fakeVault(logins(2));
		f.deps.save = async () => {
			throw new Error("the open vault has not finished loading");
		};
		const sweep = newBreachSweep(true);
		await sweepBreaches(sweep, f.deps);
		expect(sweep).toMatchObject({ running: false, halted: true });
	});

	// Locked mid-check: the vault can't take the write, and the results belong to the last session.
	it("saves nothing once cancelled", async () => {
		let sweep: BreachSweep = newBreachSweep(true);
		const f = fakeVault(logins(3), async () => {
			sweep.cancelled = true;
			return { leaked: false, checkedAt: NOW };
		});
		sweep = newBreachSweep(true);
		await sweepBreaches(sweep, f.deps);
		expect(f.vault.checked).toHaveLength(3);
		expect(f.vault.saves).toEqual([]);
	});

	// A result the vault refused (the password changed meanwhile) leaves the login due; without
	// the tried set the pass would check it forever.
	it("tries each login once per session", async () => {
		const f = fakeVault([login("a")]);
		f.deps.save = async () => {};
		const sweep = newBreachSweep(true);
		await sweepBreaches(sweep, f.deps);
		await sweepBreaches(sweep, f.deps);
		expect(f.vault.checked).toEqual(["pw-a"]);
	});

	it("picks up a login added while the pass runs", async () => {
		let added = false;
		const f = fakeVault([login("a")], async () => {
			if (!added) {
				added = true;
				f.vault.entries = [...f.vault.entries, login("b")];
			}
			return { leaked: false, checkedAt: NOW };
		});
		await sweepBreaches(newBreachSweep(true), f.deps);
		expect(f.vault.checked).toEqual(["pw-a", "pw-b"]);
	});

	// The pass is out of checks but still saving: a login arriving then must not wait for the
	// next unlock.
	it("picks up a login that arrives during the last save", async () => {
		const f = fakeVault([login("a")]);
		const save = f.deps.save;
		let added = false;
		f.deps.save = async (results) => {
			await save(results);
			if (!added) {
				added = true;
				f.vault.entries = [...f.vault.entries, login("b")];
			}
		};
		await sweepBreaches(newBreachSweep(true), f.deps);
		expect(f.vault.checked).toEqual(["pw-a", "pw-b"]);
	});

	it("does not start a second pass while one runs", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const f = fakeVault([login("a")], async () => {
			await gate;
			return { leaked: false, checkedAt: NOW };
		});
		const sweep = newBreachSweep(true);
		const first = sweepBreaches(sweep, f.deps);
		await sweepBreaches(sweep, f.deps);
		release();
		await first;
		expect(f.vault.checked).toEqual(["pw-a"]);
	});
});
