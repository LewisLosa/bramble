import { describe, expect, it } from "vitest";
import { useTestHost } from "../testing/node-host";
import { clearInterval, clearTimeout, setInterval, setTimeout } from "./timers";

useTestHost();

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("timers", () => {
	it("runs a timeout with its arguments, and not one that was cleared", async () => {
		const seen: unknown[] = [];
		setTimeout((a: unknown, b: unknown) => seen.push(a, b), 5, "x", 2);
		const cleared = setTimeout(() => seen.push("cleared"), 5);
		clearTimeout(cleared);
		await wait(40);
		expect(seen).toEqual(["x", 2]);
	});

	it("repeats an interval until cleared, past a callback that throws", async () => {
		let ticks = 0;
		const quiet = console.error;
		console.error = () => {};
		try {
			const id = setInterval(() => {
				ticks++;
				if (ticks === 1) throw new Error("boom");
				if (ticks === 3) clearInterval(id);
			}, 5);
			await wait(120);
		} finally {
			console.error = quiet;
		}
		expect(ticks).toBe(3);
	});

	it("returns distinct numeric ids", () => {
		const a = setTimeout(() => {}, 0);
		const b = setTimeout(() => {}, 0);
		expect(typeof a).toBe("number");
		expect(a).not.toBe(b);
	});
});
