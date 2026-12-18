import { describe, expect, it } from "vitest";
import { useTestHost } from "../testing/node-host";
import { CliAbortController, CliAbortSignal, CliEvent, CliEventTarget } from "./events";

useTestHost();

describe("EventTarget", () => {
	it("calls listeners in order, once each, and handleEvent objects", () => {
		const t = new CliEventTarget();
		const calls: string[] = [];
		const a = () => calls.push("a");
		t.addEventListener("x", a);
		t.addEventListener("x", a);
		t.addEventListener("x", () => calls.push("once"), { once: true });
		t.addEventListener("x", { handleEvent: (e) => calls.push(`obj:${e.type}`) });
		t.dispatchEvent(new CliEvent("x"));
		t.dispatchEvent(new CliEvent("x"));
		expect(calls).toEqual(["a", "once", "obj:x", "a", "obj:x"]);
	});

	it("stops at stopImmediatePropagation and reports preventDefault", () => {
		const t = new CliEventTarget();
		const calls: string[] = [];
		t.addEventListener("x", (e) => {
			e.preventDefault();
			e.stopImmediatePropagation();
			calls.push("first");
		});
		t.addEventListener("x", () => calls.push("second"));
		expect(t.dispatchEvent(new CliEvent("x", { cancelable: true }))).toBe(false);
		expect(t.dispatchEvent(new CliEvent("x"))).toBe(true);
		expect(calls).toEqual(["first", "first"]);
	});

	it("keeps going past a listener that throws", () => {
		const t = new CliEventTarget();
		let reached = false;
		const quiet = console.error;
		console.error = () => {};
		try {
			t.addEventListener("x", () => {
				throw new Error("boom");
			});
			t.addEventListener("x", () => {
				reached = true;
			});
			t.dispatchEvent(new CliEvent("x"));
		} finally {
			console.error = quiet;
		}
		expect(reached).toBe(true);
	});
});

describe("AbortController", () => {
	it("aborts once, with a reason, and removes listeners tied to its signal", () => {
		const c = new CliAbortController();
		const t = new CliEventTarget();
		let fired = 0;
		let heard = 0;
		c.signal.addEventListener("abort", () => fired++);
		t.addEventListener("x", () => heard++, { signal: c.signal });
		c.abort("why");
		c.abort("again");
		t.dispatchEvent(new CliEvent("x"));
		expect([c.signal.aborted, c.signal.reason, fired, heard]).toEqual([true, "why", 1, 0]);
		expect(() => c.signal.throwIfAborted()).toThrow();
	});

	it("defaults the reason to an AbortError and combines signals", () => {
		const c = new CliAbortController();
		const any = CliAbortSignal.any([new CliAbortController().signal, c.signal]);
		c.abort();
		expect((c.signal.reason as DOMException).name).toBe("AbortError");
		expect(any.aborted).toBe(true);
		expect(CliAbortSignal.abort().aborted).toBe(true);
	});
});
