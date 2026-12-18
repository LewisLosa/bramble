// WebSocket, over the agent's own (src-rust/src/net/ws.rs): what core's relay client opens with
// `new WebSocket(url)` (sync/transport/mesh.ts). The browser's states, events and `on*` handlers,
// with messages as strings, or ArrayBuffers for binary frames.

import { host } from "../host";
import { CliEvent, CliEventTarget } from "./events";

export class CliMessageEvent extends CliEvent {
	readonly data: unknown;
	constructor(type: string, init: { data?: unknown } = {}) {
		super(type);
		this.data = init.data;
	}
}

export class CliCloseEvent extends CliEvent {
	readonly code: number;
	readonly reason: string;
	readonly wasClean: boolean;
	constructor(type: string, init: { code?: number; reason?: string; wasClean?: boolean } = {}) {
		super(type);
		this.code = init.code ?? 0;
		this.reason = init.reason ?? "";
		this.wasClean = init.wasClean ?? false;
	}
}

type Handler = ((event: never) => void) | null;

export class CliWebSocket extends CliEventTarget {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	readonly CONNECTING = 0;
	readonly OPEN = 1;
	readonly CLOSING = 2;
	readonly CLOSED = 3;

	readonly url: string;
	readonly protocol = "";
	readonly extensions = "";
	readonly bufferedAmount = 0;
	binaryType: "blob" | "arraybuffer" = "blob";
	readyState = CliWebSocket.CONNECTING;
	onopen: Handler = null;
	onmessage: Handler = null;
	onclose: Handler = null;
	onerror: Handler = null;
	#id: number | null = null;
	/** Sends made before the socket opened would throw in a browser; nothing here makes them. */
	#sending: Promise<unknown> = Promise.resolve();

	constructor(url: string | URL, protocols?: string | string[]) {
		super();
		if (protocols !== undefined && (!Array.isArray(protocols) || protocols.length > 0)) {
			throw new SyntaxError("WebSocket subprotocols aren't supported here");
		}
		this.url = String(url);
		void this.#run();
	}

	#fire(event: CliEvent, handler: Handler): void {
		this.dispatchEvent(event);
		try {
			(handler as ((event: CliEvent) => void) | null)?.call(this, event);
		} catch (e) {
			console.error(e);
		}
	}

	#closed(code: number, reason: string, clean: boolean): void {
		if (this.readyState === CliWebSocket.CLOSED) return;
		this.readyState = CliWebSocket.CLOSED;
		this.#fire(new CliCloseEvent("close", { code, reason, wasClean: clean }), this.onclose);
	}

	async #run(): Promise<void> {
		try {
			this.#id = await host().wsOpen(this.url);
		} catch {
			this.#fire(new CliEvent("error"), this.onerror);
			this.#closed(1006, "", false);
			return;
		}
		if (this.readyState === CliWebSocket.CLOSING) {
			// Closed while it was connecting.
			await host()
				.wsClose(this.#id)
				.catch(() => {});
		} else {
			this.readyState = CliWebSocket.OPEN;
			this.#fire(new CliEvent("open"), this.onopen);
		}
		for (;;) {
			let event: Awaited<ReturnType<ReturnType<typeof host>["wsNext"]>>;
			try {
				event = await host().wsNext(this.#id);
			} catch {
				this.#closed(1006, "", false);
				return;
			}
			if (event.type === "close") {
				if (!event.clean) this.#fire(new CliEvent("error"), this.onerror);
				this.#closed(event.code, event.reason, event.clean);
				return;
			}
			if (this.readyState !== CliWebSocket.OPEN) continue;
			const data =
				event.type === "text"
					? event.data
					: event.data.buffer.slice(
							event.data.byteOffset,
							event.data.byteOffset + event.data.byteLength,
						);
			this.#fire(new CliMessageEvent("message", { data }), this.onmessage);
		}
	}

	send(data: string | ArrayBuffer | ArrayBufferView): void {
		if (this.readyState === CliWebSocket.CONNECTING) {
			throw new Error("InvalidStateError: the WebSocket isn't open yet");
		}
		if (this.readyState !== CliWebSocket.OPEN || this.#id === null) return;
		const id = this.#id;
		const payload =
			typeof data === "string"
				? data
				: data instanceof ArrayBuffer
					? new Uint8Array(data.slice(0))
					: new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
		// In order, as a browser sends them; a failed send shows up as the close that follows.
		this.#sending = this.#sending.then(() => host().wsSend(id, payload)).catch(() => {});
	}

	close(code?: number, reason?: string): void {
		if (this.readyState === CliWebSocket.CLOSING || this.readyState === CliWebSocket.CLOSED) return;
		const connecting = this.readyState === CliWebSocket.CONNECTING;
		this.readyState = CliWebSocket.CLOSING;
		if (connecting || this.#id === null) return;
		const id = this.#id;
		this.#sending = this.#sending.then(() => host().wsClose(id, code, reason)).catch(() => {});
	}
}
