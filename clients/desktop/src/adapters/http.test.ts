import { beforeEach, describe, expect, it, vi } from "vitest";

// The webview half of the native transport. What is under test is the marshalling, because that
// is the part that can silently corrupt a request: a body crosses as a number array, and the
// reply comes back as raw bytes (a streamed upload's as JSON).

/** A reply as the shell sends it raw: a 4-byte length, status and headers as JSON, the body. */
function toRaw(status: number, body: number[], headers: Record<string, string> = {}): ArrayBuffer {
	const head = new TextEncoder().encode(JSON.stringify({ status, headers }));
	const out = new Uint8Array(4 + head.length + body.length);
	new DataView(out.buffer).setUint32(0, head.length, true);
	out.set(head, 4);
	out.set(body, 4 + head.length);
	return out.buffer;
}

const h = vi.hoisted(() => ({
	calls: [] as { cmd: string; args: Record<string, unknown>; options?: unknown }[],
	reply: { status: 200, body: [] as number[], headers: {} as Record<string, string> },
}));

vi.mock("@tauri-apps/api/core", () => ({
	invoke: async (cmd: string, args: Record<string, unknown>, options?: unknown) => {
		h.calls.push({ cmd, args, ...(options ? { options } : {}) });
		if (cmd === "http_stream_open") return 7;
		if (cmd === "stream_write") return undefined;
		if (cmd === "stream_finish") return h.reply;
		return toRaw(h.reply.status, h.reply.body, h.reply.headers);
	},
}));

const { desktopHttp, fromRaw } = await import("./http");

beforeEach(() => {
	h.calls = [];
	h.reply = { status: 200, body: [], headers: {} };
});

const only = () => {
	if (h.calls.length !== 1) throw new Error(`expected exactly 1 invoke, saw ${h.calls.length}`);
	return h.calls[0] as { cmd: string; args: Record<string, unknown> };
};

describe("desktopHttp", () => {
	it("sends the request to the shell with its body as a number array", async () => {
		await desktopHttp.send({
			method: "POST",
			url: "https://p.example/x",
			headers: { Authorization: "Bearer k" },
			body: new TextEncoder().encode('{"a":1}'),
		});
		const { cmd, args } = only();
		expect(cmd).toBe("http_send");
		expect(args.method).toBe("POST");
		expect(args.url).toBe("https://p.example/x");
		expect(args.headers).toEqual({ Authorization: "Bearer k" });
		expect(args.body).toEqual([...new TextEncoder().encode('{"a":1}')]);
	});

	// `undefined` would be dropped from the JSON payload entirely, and the Rust side takes an
	// Option, so the absence has to be said out loud.
	it("sends a null body rather than omitting it, and headers as an object", async () => {
		await desktopHttp.send({ method: "GET", url: "https://p.example/x" });
		expect(only().args.body).toBeNull();
		expect(only().args.headers).toEqual({});
	});

	it("returns the reply as bytes", async () => {
		h.reply = {
			status: 200,
			body: [...new TextEncoder().encode('{"email":"a@b.c"}')],
			headers: {},
		};
		const res = await desktopHttp.send({ method: "GET", url: "https://p.example/x" });
		expect(res.body).toBeInstanceOf(Uint8Array);
		expect(new TextDecoder().decode(res.body)).toBe('{"email":"a@b.c"}');
	});

	// A restore downloads a whole backup this way: the body is a view of what the shell sent,
	// never copied out of it or walked as numbers.
	it("reads a raw reply's body where it lies", async () => {
		const raw = toRaw(207, [0, 255, 7], { etag: '"x"' });
		const reply = fromRaw(raw);
		expect(reply).toEqual({
			status: 207,
			headers: { etag: '"x"' },
			body: new Uint8Array([0, 255, 7]),
		});
		expect((reply.body as Uint8Array).buffer).toBe(raw);
	});

	// The shell reports the status and nothing else; `ok` is derived here, as the backup adapter
	// already does. A refused redirect comes back as the real 3xx, not as an opaque 0, and must
	// not read as success.
	it.each([
		[200, true],
		[204, true],
		[302, false],
		[401, false],
		[500, false],
	])("derives ok=%s from status %i", async (status, ok) => {
		h.reply = { status, body: [], headers: {} };
		const res = await desktopHttp.send({ method: "GET", url: "https://p.example/x" });
		expect(res.status).toBe(status);
		expect(res.ok).toBe(ok);
	});

	// A site's icon: the caller follows a redirect itself once it has checked where it points.
	it("returns a redirect's location", async () => {
		h.reply = { status: 301, body: [], headers: { location: "https://www.shop.example/" } };
		const res = await desktopHttp.send({ method: "GET", url: "https://shop.example/" });
		expect(res.headers?.location).toBe("https://www.shop.example/");
	});

	it("passes a request's size and time limits to the shell, null when it has none", async () => {
		await desktopHttp.send({
			method: "GET",
			url: "https://shop.example/",
			maxBytes: 512 * 1024,
			timeoutMs: 8000,
		});
		expect(only().args).toMatchObject({ maxBytes: 512 * 1024, timeoutMs: 8000 });
		h.calls = [];
		await desktopHttp.send({ method: "GET", url: "https://p.example/x" });
		expect(only().args).toMatchObject({ maxBytes: null, timeoutMs: null });
	});
});

describe("desktopHttp with a body too large to cross whole", () => {
	it("streams it through the shell a chunk at a time, never through http_send", async () => {
		const bytes = new Uint8Array(5 * 1024 * 1024).map((_, i) => i % 251);
		h.reply = {
			status: 200,
			body: [...new TextEncoder().encode('{"stored":true}')],
			headers: {},
		};
		const res = await desktopHttp.send({
			method: "PUT",
			url: "https://mailbox.example/v1/b",
			headers: { "x-bramble-sig": "s" },
			body: {
				size: bytes.length,
				read: async (offset, length) => bytes.slice(offset, offset + length),
			},
		});
		expect(h.calls[0]).toEqual({
			cmd: "http_stream_open",
			args: {
				method: "PUT",
				url: "https://mailbox.example/v1/b",
				headers: { "x-bramble-sig": "s" },
				size: bytes.length,
			},
		});
		const writes = h.calls.filter((c) => c.cmd === "stream_write");
		expect(writes.length).toBeGreaterThan(1);
		expect(
			writes.every(
				(w) => (w.options as { headers: Record<string, string> }).headers["x-stream-id"] === "7",
			),
		).toBe(true);
		const sent = writes.flatMap((w) => [...(w.args as unknown as Uint8Array)]);
		expect(sent).toEqual([...bytes]);
		expect(h.calls.at(-1)).toEqual({ cmd: "stream_finish", args: { id: 7 } });
		expect(h.calls.some((c) => c.cmd === "http_send")).toBe(false);
		expect(res.ok).toBe(true);
		expect(new TextDecoder().decode(res.body)).toBe('{"stored":true}');
	});
});
