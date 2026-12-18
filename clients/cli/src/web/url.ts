// URL and URLSearchParams, parsed by the URL Standard's own rules in the Rust half
// (src-rust/src/web/url.rs), so a relay or mailbox address reads exactly as it does in a browser.

import { host, type UrlParts } from "../host";

type Pairs = [string, string][];
type Init = string | Pairs | Record<string, string> | CliURLSearchParams;

const lists = new WeakMap<CliURLSearchParams, Pairs>();
/** A URL's own `searchParams` writes its changes back to that URL. */
const owners = new WeakMap<CliURLSearchParams, (query: string) => void>();

function pairsOf(init: Init | undefined): Pairs {
	if (init === undefined) return [];
	if (typeof init === "string") return host().formParse(init);
	if (init instanceof CliURLSearchParams) return [...(lists.get(init) as Pairs)];
	if (Array.isArray(init)) {
		return init.map((pair) => {
			if (pair.length !== 2) throw new TypeError("each pair needs a name and a value");
			return [String(pair[0]), String(pair[1])];
		});
	}
	return Object.entries(init).map(([k, v]) => [k, String(v)]);
}

export class CliURLSearchParams {
	constructor(init?: Init) {
		lists.set(this, pairsOf(init));
	}

	private get list(): Pairs {
		return lists.get(this) as Pairs;
	}

	private changed(): void {
		owners.get(this)?.(this.toString());
	}

	get size(): number {
		return this.list.length;
	}

	append(name: string, value: string): void {
		this.list.push([String(name), String(value)]);
		this.changed();
	}

	delete(name: string, value?: string): void {
		lists.set(
			this,
			this.list.filter(([k, v]) => k !== name || (value !== undefined && v !== String(value))),
		);
		this.changed();
	}

	get(name: string): string | null {
		return this.list.find(([k]) => k === name)?.[1] ?? null;
	}

	getAll(name: string): string[] {
		return this.list.filter(([k]) => k === name).map(([, v]) => v);
	}

	has(name: string, value?: string): boolean {
		return this.list.some(([k, v]) => k === name && (value === undefined || v === String(value)));
	}

	/** Replaces the first with this name, drops the rest, as the standard says. */
	set(name: string, value: string): void {
		const at = this.list.findIndex(([k]) => k === name);
		if (at === -1) {
			this.list.push([String(name), String(value)]);
		} else {
			this.list[at] = [String(name), String(value)];
			lists.set(
				this,
				this.list.filter(([k], i) => k !== name || i === at),
			);
		}
		this.changed();
	}

	/** By name in UTF-16 code units, keeping the order of equal names (a stable sort). */
	sort(): void {
		this.list.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		this.changed();
	}

	forEach(callback: (value: string, name: string, params: CliURLSearchParams) => void): void {
		for (const [k, v] of [...this.list]) callback(v, k, this);
	}

	*entries(): IterableIterator<[string, string]> {
		for (const [k, v] of [...this.list]) yield [k, v];
	}

	*keys(): IterableIterator<string> {
		for (const [k] of [...this.list]) yield k;
	}

	*values(): IterableIterator<string> {
		for (const [, v] of [...this.list]) yield v;
	}

	[Symbol.iterator](): IterableIterator<[string, string]> {
		return this.entries();
	}

	toString(): string {
		return host().formSerialize(JSON.stringify(this.list));
	}
}

const COMPONENTS = [
	"href",
	"protocol",
	"username",
	"password",
	"host",
	"hostname",
	"port",
	"pathname",
	"search",
	"hash",
] as const;

export class CliURL {
	#parts: UrlParts;
	readonly #params: CliURLSearchParams;

	constructor(url: string | CliURL, base?: string | CliURL) {
		this.#parts = host().urlParse(String(url), base === undefined ? undefined : String(base));
		this.#params = new CliURLSearchParams(this.#parts.search);
		owners.set(this.#params, (query) => {
			this.#parts = host().urlSet(this.#parts.href, "search", query);
		});
	}

	static canParse(url: string, base?: string): boolean {
		return CliURL.parse(url, base) !== null;
	}

	static parse(url: string, base?: string): CliURL | null {
		try {
			return new CliURL(url, base);
		} catch {
			return null;
		}
	}

	#set(component: (typeof COMPONENTS)[number], value: unknown): void {
		this.#parts = host().urlSet(this.#parts.href, component, String(value));
		if (component === "href" || component === "search") {
			lists.set(this.#params, host().formParse(this.#parts.search));
		}
	}

	get origin(): string {
		return this.#parts.origin;
	}
	get href(): string {
		return this.#parts.href;
	}
	set href(v: string) {
		this.#set("href", v);
	}
	get protocol(): string {
		return this.#parts.protocol;
	}
	set protocol(v: string) {
		this.#set("protocol", v);
	}
	get username(): string {
		return this.#parts.username;
	}
	set username(v: string) {
		this.#set("username", v);
	}
	get password(): string {
		return this.#parts.password;
	}
	set password(v: string) {
		this.#set("password", v);
	}
	get host(): string {
		return this.#parts.host;
	}
	set host(v: string) {
		this.#set("host", v);
	}
	get hostname(): string {
		return this.#parts.hostname;
	}
	set hostname(v: string) {
		this.#set("hostname", v);
	}
	get port(): string {
		return this.#parts.port;
	}
	set port(v: string) {
		this.#set("port", v);
	}
	get pathname(): string {
		return this.#parts.pathname;
	}
	set pathname(v: string) {
		this.#set("pathname", v);
	}
	get search(): string {
		return this.#parts.search;
	}
	set search(v: string) {
		this.#set("search", v);
	}
	get hash(): string {
		return this.#parts.hash;
	}
	set hash(v: string) {
		this.#set("hash", v);
	}
	get searchParams(): CliURLSearchParams {
		return this.#params;
	}

	toString(): string {
		return this.href;
	}

	toJSON(): string {
		return this.href;
	}
}
