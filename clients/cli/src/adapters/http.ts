// HttpTransport for the mailbox, sent by the agent (src-rust/src/net/http.rs), which keeps the two
// rules core's interface asks for: no ambient cookies, no redirect following. Mirrors the
// desktop's adapter (clients/desktop/src/adapters/http.ts), reply framing included.

import type { HttpRequest, HttpResponse, HttpTransport } from "@core/adapters/http";
import { invoke } from "../host";

/** A body read whole: the agent sends it in one piece. Mailbox messages are small; this app sends
 * no attachments. */
async function bodyBytes(body: HttpRequest["body"]): Promise<Uint8Array | undefined> {
	if (!body || body instanceof Uint8Array) return body;
	return body.read(0, body.size);
}

/** The agent's reply: a 4-byte little-endian length, the status and headers as JSON, the body. */
export function fromRaw(raw: Uint8Array): HttpResponse & { headers: Record<string, string> } {
	const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
	const len = view.getUint32(0, true);
	const head = JSON.parse(new TextDecoder().decode(raw.subarray(4, 4 + len))) as {
		status: number;
		headers: Record<string, string>;
	};
	return {
		status: head.status,
		ok: head.status >= 200 && head.status < 300,
		headers: head.headers,
		body: raw.subarray(4 + len),
	};
}

export const cliHttp: HttpTransport = {
	async send({ method, url, headers, body, maxBytes, timeoutMs }) {
		const raw = await invoke<Uint8Array>(
			"net_send",
			{ method, url, headers: headers ?? {}, maxBytes, timeoutMs },
			await bodyBytes(body),
		);
		return fromRaw(raw);
	},
};
