import type { BreachResult, BreachStatus, Entry, LoginEntry } from "../hooks/useVault";
import { randomInt } from "../util/password-gen";
import { isBreachCheckDue } from "../util/pwned";
import { hasLivePassword } from "../vault/password-reuse";

/** Checks in flight at once, when the user asked for them. */
export const SWEEP_CONCURRENCY = 4;
/** Results per vault write. Each write re-seals every entry, so one per check would churn a big vault. */
export const SWEEP_SAVE_EVERY = 20;
/** The average wait before each check nobody asked for. */
export const SWEEP_WAIT_MS = 30_000;
/** Checks in a row that may fail before such a sweep gives up. */
export const SWEEP_ATTEMPTS = 3;
/** A timer this late slept with the device. */
const SLEPT_MS = 5_000;

/**
 * A random wait, so the checks don't show someone watching the network the moment the vault was
 * opened. Waits like these (exponential) have no usual length, and as many checks get done over
 * many short sessions as over a long one. One the device slept through would end as it wakes, so
 * it starts over.
 */
export async function backgroundWait(): Promise<void> {
	for (;;) {
		const ms = -Math.log(1 - randomInt(1e6) / 1e6) * SWEEP_WAIT_MS;
		const from = Date.now();
		await new Promise((r) => setTimeout(r, ms));
		if (Date.now() - from < ms + SLEPT_MS) return;
	}
}

/** Live logins with a password whose breach result is missing or over a week old, the longest
 *  unchecked first: a short session gets through a few, and the next goes on from there. */
export function dueForBreachCheck(entries: readonly Entry[], now: number): LoginEntry[] {
	return entries
		.filter((e): e is LoginEntry => hasLivePassword(e) && isBreachCheckDue(e.breach, now))
		.sort((a, b) => (a.breach?.checkedAt ?? 0) - (b.breach?.checkedAt ?? 0));
}

/** One unlocked session's sweep. Locking, switching vaults or turning checks off cancels it. */
export interface BreachSweep {
	/** The user just turned checks on, so the first pass runs at once. */
	asked: boolean;
	/** Ids checked this session, so a result that could not be saved is not retried in a loop. */
	tried: Set<string>;
	running: boolean;
	/** Checks or a save failed (offline, HIBP down); the rest wait for the next session. */
	halted: boolean;
	cancelled: boolean;
}

export function newBreachSweep(asked = false): BreachSweep {
	return { asked, tried: new Set(), running: false, halted: false, cancelled: false };
}

let asked = false;

/** The user turned checks on in this window: the sweep that starts next runs at once. */
export function askForBreachChecks(): void {
	asked = true;
}

/** Whether the user asked for the sweep starting now. Answers once. */
export function takeBreachChecksAsked(): boolean {
	const was = asked;
	asked = false;
	return was;
}

export interface BreachSweepDeps {
	/** Read fresh each round, so logins added or edited during a pass are seen. */
	due(): LoginEntry[];
	wait(): Promise<void>;
	check(password: string): Promise<BreachStatus | undefined>;
	save(results: BreachResult[]): Promise<void>;
}

/** Check every due login not yet tried: a few at a time when the user asked, otherwise one by one
 *  with a wait before each. No-op while a pass runs or after a halt. */
export async function sweepBreaches(sweep: BreachSweep, deps: BreachSweepDeps): Promise<void> {
	if (sweep.running || sweep.halted || sweep.cancelled) return;
	sweep.running = true;
	let pending: BreachResult[] = [];
	let saved = 0;
	let failures = 0;
	const flush = async () => {
		if (pending.length === 0 || sweep.cancelled) return;
		const batch = pending;
		pending = [];
		await deps.save(batch);
		saved += batch.length;
	};
	const due = () => deps.due().filter((e) => !sweep.tried.has(e.id));
	try {
		while (!sweep.cancelled) {
			if (!sweep.asked && due().length > 0) {
				await deps.wait();
				if (sweep.cancelled) break;
			}
			const next = due().slice(0, sweep.asked ? SWEEP_CONCURRENCY : 1);
			if (next.length === 0) {
				// Nothing left to save means nothing came due while this pass ran, and no await lies
				// between here and `running` clearing, so a login arriving now starts the next pass.
				if (pending.length === 0) break;
				await flush();
				continue;
			}
			for (const e of next) sweep.tried.add(e.id);
			const results = await Promise.all(
				next.map(async ({ id, password }) => {
					const breach = await deps.check(password);
					return breach && { id, password, breach };
				}),
			);
			const ok = results.filter((r) => r !== undefined);
			pending.push(...ok);
			failures = ok.length < next.length ? failures + 1 : 0;
			if (failures >= (sweep.asked ? 1 : SWEEP_ATTEMPTS)) {
				sweep.halted = true;
				await flush();
				break;
			}
			if (failures > 0) for (const e of next) sweep.tried.delete(e.id);
			// Spread out, results wait for minutes and are lost if the vault locks first. So the first
			// is saved at once, and later ones when they'd double what is saved.
			const batch = sweep.asked ? SWEEP_SAVE_EVERY : Math.min(SWEEP_SAVE_EVERY, saved || 1);
			if (pending.length >= batch) await flush();
		}
	} catch {
		sweep.halted = true;
	} finally {
		sweep.asked = false;
		sweep.running = false;
	}
}
