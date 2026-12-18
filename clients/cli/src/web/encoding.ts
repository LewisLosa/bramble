// TextEncoder and TextDecoder, UTF-8 only, over the Rust half (src-rust/src/web/encoding.rs).

import { host } from "../host";
import { toBytes } from "./bytes";

/** A surrogate without its pair, which UTF-8 can't hold. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** As the Encoding Standard says: each lone surrogate becomes U+FFFD. Strings can't reach Rust otherwise. */
function wellFormed(text: string): string {
	const t = text as string & { toWellFormed?: () => string };
	return typeof t.toWellFormed === "function"
		? t.toWellFormed()
		: text.replace(LONE_SURROGATE, "\ufffd");
}

export class CliTextEncoder {
	readonly encoding = "utf-8";

	encode(input = ""): Uint8Array {
		return host().utf8Encode(wellFormed(String(input)));
	}

	/** Writes as much of `source` as fits without splitting a character. */
	encodeInto(source: string, destination: Uint8Array): { read: number; written: number } {
		const all = this.encode(source);
		let end = Math.min(all.length, destination.length);
		// Back off to the start of a character: continuation bytes are 0b10xxxxxx.
		while (end > 0 && end < all.length && ((all[end] as number) & 0xc0) === 0x80) end--;
		destination.set(all.subarray(0, end));
		const read = host().utf8Decode(all.subarray(0, end), false, true).length;
		return { read, written: end };
	}
}

const UTF8_LABELS = new Set(["utf-8", "utf8", "unicode-1-1-utf-8"]);

export class CliTextDecoder {
	readonly encoding = "utf-8";
	readonly fatal: boolean;
	readonly ignoreBOM: boolean;

	constructor(label = "utf-8", options: { fatal?: boolean; ignoreBOM?: boolean } = {}) {
		if (!UTF8_LABELS.has(String(label).trim().toLowerCase())) {
			throw new RangeError(`The "${label}" encoding is not supported`);
		}
		this.fatal = Boolean(options.fatal);
		this.ignoreBOM = Boolean(options.ignoreBOM);
	}

	decode(input?: unknown, options?: { stream?: boolean }): string {
		// Nothing in core streams; refusing beats splitting a character between calls.
		if (options?.stream) throw new TypeError("TextDecoder: streaming is not supported here");
		return host().utf8Decode(toBytes(input), this.fatal, this.ignoreBOM);
	}
}
