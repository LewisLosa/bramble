// Event, EventTarget, AbortController and AbortSignal: enough for the WebSocket and fetch shims and
// for core's own uses, with listener order, `once` and `handleEvent` objects as the DOM has them.

type Listener = ((event: CliEvent) => void) | { handleEvent(event: CliEvent): void };

export class CliEvent {
	readonly type: string;
	readonly timeStamp = Date.now();
	target: CliEventTarget | null = null;
	currentTarget: CliEventTarget | null = null;
	defaultPrevented = false;
	readonly cancelable: boolean;
	#stopped = false;

	constructor(type: string, init: { cancelable?: boolean } = {}) {
		this.type = String(type);
		this.cancelable = Boolean(init.cancelable);
	}

	preventDefault(): void {
		if (this.cancelable) this.defaultPrevented = true;
	}

	stopImmediatePropagation(): void {
		this.#stopped = true;
	}

	stopPropagation(): void {}

	/** @internal */
	get stopped(): boolean {
		return this.#stopped;
	}
}

interface Registration {
	listener: Listener;
	once: boolean;
}

export class CliEventTarget {
	#listeners = new Map<string, Registration[]>();

	addEventListener(
		type: string,
		listener: Listener | null,
		options?: boolean | { once?: boolean; signal?: CliAbortSignal },
	): void {
		if (!listener) return;
		const list = this.#listeners.get(type) ?? [];
		if (list.some((r) => r.listener === listener)) return;
		const opts = typeof options === "object" ? options : {};
		if (opts.signal?.aborted) return;
		list.push({ listener, once: Boolean(opts.once) });
		this.#listeners.set(type, list);
		opts.signal?.addEventListener("abort", () => this.removeEventListener(type, listener));
	}

	removeEventListener(type: string, listener: Listener | null): void {
		const list = this.#listeners.get(type);
		if (!list) return;
		this.#listeners.set(
			type,
			list.filter((r) => r.listener !== listener),
		);
	}

	dispatchEvent(event: CliEvent): boolean {
		event.target = this;
		event.currentTarget = this;
		for (const registration of [...(this.#listeners.get(event.type) ?? [])]) {
			if (registration.once) this.removeEventListener(event.type, registration.listener);
			try {
				const l = registration.listener;
				if (typeof l === "function") l.call(this, event);
				else l.handleEvent(event);
			} catch (e) {
				// As a browser reports a throwing listener: logged, and the others still run.
				console.error(e);
			}
			if (event.stopped) break;
		}
		event.currentTarget = null;
		return !event.defaultPrevented;
	}
}

export class CliAbortSignal extends CliEventTarget {
	aborted = false;
	reason: unknown = undefined;
	onabort: ((event: CliEvent) => void) | null = null;

	/** @internal */
	markAborted(reason: unknown): void {
		if (this.aborted) return;
		this.aborted = true;
		this.reason = reason;
		const event = new CliEvent("abort");
		this.onabort?.call(this, event);
		this.dispatchEvent(event);
	}

	throwIfAborted(): void {
		if (this.aborted) throw this.reason;
	}

	static abort(reason?: unknown): CliAbortSignal {
		const signal = new CliAbortSignal();
		signal.markAborted(reason ?? new DOMException("This operation was aborted", "AbortError"));
		return signal;
	}

	static timeout(ms: number): CliAbortSignal {
		const signal = new CliAbortSignal();
		setTimeout(
			() => signal.markAborted(new DOMException("The operation timed out", "TimeoutError")),
			ms,
		);
		return signal;
	}

	static any(signals: CliAbortSignal[]): CliAbortSignal {
		const signal = new CliAbortSignal();
		for (const s of signals) {
			if (s.aborted) {
				signal.markAborted(s.reason);
				return signal;
			}
		}
		for (const s of signals) s.addEventListener("abort", () => signal.markAborted(s.reason));
		return signal;
	}
}

export class CliAbortController {
	readonly signal = new CliAbortSignal();

	abort(reason?: unknown): void {
		this.signal.markAborted(reason ?? new DOMException("This operation was aborted", "AbortError"));
	}
}
