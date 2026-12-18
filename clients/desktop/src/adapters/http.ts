// Outbound HTTP for hosts the webview cannot reach. `tauri://localhost` is granted CORS by
// nothing, so a request to a third party is sent from the Rust side, where there is no origin to
// refuse and no browser to enforce one. The two rules (no ambient cookies, no redirect following)
// are kept over there, in `net.rs`, because that is where the request actually happens. A refused
// redirect comes back with its `location`, for a caller that checks and follows it itself.
// See @core/adapters/http and docs/email-aliases.md.

import type { HttpResponse, HttpTransport } from "@core/adapters/http";
import { invoke } from "@tauri-apps/api/core";
import { streamInto } from "./stream";

/** The shell's `HttpReply`. Header names are lower-cased. */
export type Reply = {
	status: number;
	body: number[] | Uint8Array;
	headers?: Record<string, string>;
};

/**
 * A reply the shell sent as raw bytes (`into_raw` in net.rs): a 4-byte little-endian length, the
 * status and headers as JSON, then the body, which is used where it lies rather than copied.
 */
export function fromRaw(raw: ArrayBuffer): Reply {
	const len = new DataView(raw).getUint32(0, true);
	const head = JSON.parse(new TextDecoder().decode(new Uint8Array(raw, 4, len)));
	return { status: head.status, headers: head.headers, body: new Uint8Array(raw, 4 + len) };
}

const toResponse = (res: Reply): HttpResponse => ({
	status: res.status,
	ok: res.status >= 200 && res.status < 300,
	body: res.body instanceof Uint8Array ? res.body : Uint8Array.from(res.body),
	headers: res.headers ?? {},
});

export const desktopHttp: HttpTransport = {
	async send({ method, url, headers, body, maxBytes, timeoutMs }): Promise<HttpResponse> {
		// Too large to cross whole (a mailbox attachment): the shell opens the request and the body
		// follows in raw chunks, never as the JSON number arrays below.
		if (body && !(body instanceof Uint8Array)) {
			const id = await invoke<number>("http_stream_open", {
				method,
				url,
				headers: headers ?? {},
				size: body.size,
			});
			return toResponse(await streamInto<Reply>(id, body));
		}
		// A small body rides as a number array; the reply comes back as raw bytes.
		const raw = await invoke<ArrayBuffer>("http_send", {
			method,
			url,
			headers: headers ?? {},
			body: body ? Array.from(body) : null,
			maxBytes: maxBytes ?? null,
			timeoutMs: timeoutMs ?? null,
		});
		return toResponse(fromRaw(raw));
	},
};
