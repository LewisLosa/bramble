import { describe, expect, it } from "vitest";
import { useTestHost } from "../testing/node-host";
import { CliTextDecoder, CliTextEncoder } from "./encoding";

useTestHost();

const enc = new CliTextEncoder();

describe("TextEncoder", () => {
	it("encodes UTF-8", () => {
		expect([...enc.encode("héllo ✓")]).toEqual([104, 195, 169, 108, 108, 111, 32, 226, 156, 147]);
		expect(enc.encode().length).toBe(0);
	});

	it("encodes a lone surrogate as U+FFFD, as the standard says", () => {
		expect([...enc.encode("a\ud800b")]).toEqual([97, 239, 191, 189, 98]);
	});

	it("writes into a buffer without splitting a character", () => {
		const out = new Uint8Array(3);
		expect(enc.encodeInto("a✓", out)).toEqual({ read: 1, written: 1 });
		expect(out[0]).toBe(97);
	});
});

describe("TextDecoder", () => {
	it("decodes UTF-8 from any buffer source, honouring a view's own range", () => {
		const bytes = new Uint8Array([0, 104, 195, 169, 0]);
		const dec = new CliTextDecoder();
		expect(dec.decode(bytes.subarray(1, 4))).toBe("hé");
		expect(dec.decode(new DataView(bytes.buffer, 1, 3))).toBe("hé");
		expect(dec.decode(new Uint8Array([104, 105]).buffer)).toBe("hi");
		expect(dec.decode()).toBe("");
	});

	it("drops a byte-order mark unless asked to keep it", () => {
		const bom = new Uint8Array([0xef, 0xbb, 0xbf, 104]);
		expect(new CliTextDecoder().decode(bom)).toBe("h");
		expect(new CliTextDecoder("utf-8", { ignoreBOM: true }).decode(bom)).toBe("﻿h");
	});

	it("replaces invalid bytes, or throws when fatal", () => {
		const bad = new Uint8Array([97, 0xe2, 0x82, 98]);
		expect(new CliTextDecoder().decode(bad)).toBe("a�b");
		expect(() => new CliTextDecoder("utf-8", { fatal: true }).decode(bad)).toThrow(TypeError);
	});

	it("knows only UTF-8 and refuses to stream", () => {
		expect(new CliTextDecoder("UTF8").encoding).toBe("utf-8");
		expect(() => new CliTextDecoder("latin1")).toThrow(RangeError);
		expect(() => new CliTextDecoder().decode(new Uint8Array([97]), { stream: true })).toThrow(
			TypeError,
		);
	});
});
