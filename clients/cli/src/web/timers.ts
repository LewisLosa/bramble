// setTimeout and setInterval over the Rust half's cancellable sleeps (src-rust/src/engine/timers.rs).
// Ids are plain numbers, as in a browser.

import { host } from "../host";

let nextId = 1;
const intervals = new Set<number>();

function run(callback: unknown, args: unknown[]): void {
	if (typeof callback !== "function") return;
	try {
		callback(...args);
	} catch (e) {
		// A browser reports a throwing timer and carries on; so does this.
		console.error(e);
	}
}

function delay(ms: unknown): number {
	const n = Number(ms);
	return Number.isFinite(n) && n > 0 ? n : 0;
}

export function setTimeout(callback: unknown, ms?: unknown, ...args: unknown[]): number {
	const id = nextId++;
	void host()
		.sleep(id, delay(ms))
		.then((elapsed) => {
			if (elapsed) run(callback, args);
		});
	return id;
}

export function clearTimeout(id: unknown): void {
	if (typeof id === "number") host().cancelSleep(id);
}

export function setInterval(callback: unknown, ms?: unknown, ...args: unknown[]): number {
	const id = nextId++;
	const wait = delay(ms);
	intervals.add(id);
	const tick = (): void => {
		void host()
			.sleep(id, wait)
			.then((elapsed) => {
				if (!elapsed || !intervals.has(id)) return;
				run(callback, args);
				if (intervals.has(id)) tick();
			});
	};
	tick();
	return id;
}

export function clearInterval(id: unknown): void {
	if (typeof id !== "number") return;
	intervals.delete(id);
	host().cancelSleep(id);
}
