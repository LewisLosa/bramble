// The bridge to the Rust half: `globalThis.__host`, installed by src-rust/src/engine/host.rs before
// the bundle runs. It is the only way this code reaches anything outside QuickJS. Tests install a
// fake with `setHost`, as the desktop's adapter tests mock Tauri's `invoke`.

/** Every component of a parsed URL, as the URL Standard's getters return them. */
export interface UrlParts {
	href: string;
	origin: string;
	protocol: string;
	username: string;
	password: string;
	host: string;
	hostname: string;
	port: string;
	pathname: string;
	search: string;
	hash: string;
}

export interface Host {
	utf8Encode(text: string): Uint8Array;
	/** Throws a TypeError when `fatal` and the bytes aren't UTF-8. */
	utf8Decode(bytes: Uint8Array, fatal: boolean, ignoreBom: boolean): string;
	randomBytes(length: number): Uint8Array;
	digest(hash: string, data: Uint8Array): Uint8Array;
	hmacSign(hash: string, key: Uint8Array, data: Uint8Array): Uint8Array;
	hmacVerify(hash: string, key: Uint8Array, data: Uint8Array, signature: Uint8Array): boolean;
	hkdf(
		hash: string,
		ikm: Uint8Array,
		salt: Uint8Array,
		info: Uint8Array,
		length: number,
	): Uint8Array;
	/** Ciphertext with the tag appended. Throws an OperationError when it can't. */
	aesGcmEncrypt(key: Uint8Array, iv: Uint8Array, aad: Uint8Array, data: Uint8Array): Uint8Array;
	aesGcmDecrypt(key: Uint8Array, iv: Uint8Array, aad: Uint8Array, data: Uint8Array): Uint8Array;
	/** Throws a TypeError for what isn't a URL. */
	urlParse(input: string, base?: string): UrlParts;
	urlSet(href: string, component: string, value: string): UrlParts;
	formParse(query: string): [string, string][];
	formSerialize(pairsJson: string): string;
	log(level: string, message: string): void;
	/** True when `ms` passed, false when `cancelSleep(id)` came first. */
	sleep(id: number, ms: number): Promise<boolean>;
	cancelSleep(id: number): void;
	/** A string reply is JSON; bytes come back as they are. */
	invoke(command: string, argsJson: string, bytes?: Uint8Array): Promise<string | Uint8Array>;
	/** Resolves with the socket's id once open; rejects when it can't connect. */
	wsOpen(url: string): Promise<number>;
	/** The socket's next event; after a close, the socket is gone. */
	wsNext(id: number): Promise<WsEvent>;
	wsSend(id: number, data: string | Uint8Array): Promise<void>;
	wsClose(id: number, code?: number, reason?: string): Promise<void>;
}

export type WsEvent =
	| { type: "text"; data: string }
	| { type: "binary"; data: Uint8Array }
	| { type: "close"; code: number; reason: string; clean: boolean };

let override: Host | undefined;

export function host(): Host {
	const installed = override ?? (globalThis as { __host?: Host }).__host;
	if (!installed) throw new Error("not running inside the bramble binary");
	return installed;
}

/** For tests: replaces the host until called again with undefined. */
export function setHost(fake: Host | undefined): void {
	override = fake;
}

/** A Rust command (src-rust/src/commands). Arguments are JSON; one `Uint8Array` can ride beside. */
export async function invoke<T>(
	command: string,
	args: Record<string, unknown> = {},
	bytes?: Uint8Array,
): Promise<T> {
	const reply = await host().invoke(command, JSON.stringify(args), bytes);
	return (typeof reply === "string" ? JSON.parse(reply) : reply) as T;
}
