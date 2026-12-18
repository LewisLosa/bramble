import { describe, expect, it } from "vitest";
import { useTestHost } from "../testing/node-host";
import { CliURL, CliURLSearchParams } from "./url";

useTestHost();

describe("URL", () => {
	it("reads every component", () => {
		const u = new CliURL("wss://user:pw@relay.example.com:8443/a/b?x=1#frag");
		expect([u.protocol, u.username, u.password, u.host, u.hostname, u.port]).toEqual([
			"wss:",
			"user",
			"pw",
			"relay.example.com:8443",
			"relay.example.com",
			"8443",
		]);
		expect([u.pathname, u.search, u.hash, u.origin]).toEqual([
			"/a/b",
			"?x=1",
			"#frag",
			"wss://relay.example.com:8443",
		]);
		expect(String(u)).toBe(u.href);
		expect(JSON.stringify({ u })).toBe(`{"u":"${u.href}"}`);
	});

	it("resolves against a base and drops default ports", () => {
		expect(new CliURL("../c?y", "https://h.example:443/a/b/").href).toBe("https://h.example/a/c?y");
		expect(new CliURL("x", new CliURL("https://h.example/dir/")).href).toBe(
			"https://h.example/dir/x",
		);
	});

	it("throws a TypeError for what isn't a URL", () => {
		expect(() => new CliURL("not a url")).toThrow(TypeError);
		expect(CliURL.canParse("https://ok.example")).toBe(true);
		expect(CliURL.parse("nope")).toBeNull();
	});

	it("follows the standard's setters", () => {
		const u = new CliURL("https://example.com/p?q=1#h");
		u.search = "a=b";
		u.hash = "";
		expect(u.href).toBe("https://example.com/p?a=b");
		u.port = "nope";
		expect(u.port).toBe("");
		u.host = "other.test:81";
		expect(u.href).toBe("https://other.test:81/p?a=b");
	});

	it("keeps searchParams and search in step both ways", () => {
		const u = new CliURL("https://example.com/?a=1");
		u.searchParams.set("b", "two words");
		expect(u.search).toBe("?a=1&b=two+words");
		u.search = "?x=✓";
		expect(u.searchParams.get("x")).toBe("✓");
		u.searchParams.delete("x");
		expect(u.href).toBe("https://example.com/");
	});
});

describe("URLSearchParams", () => {
	it("takes a string, pairs, an object or another instance", () => {
		expect(new CliURLSearchParams("?a=1&b=%E2%9C%93").get("b")).toBe("✓");
		expect(new CliURLSearchParams([["a", "1"]]).toString()).toBe("a=1");
		expect(new CliURLSearchParams({ a: "1", b: "2" }).toString()).toBe("a=1&b=2");
		const copy = new CliURLSearchParams(new CliURLSearchParams("a=1"));
		copy.append("b", "2");
		expect(copy.toString()).toBe("a=1&b=2");
	});

	it("gets, sets, deletes and sorts as the standard says", () => {
		const p = new CliURLSearchParams("b=1&a=2&b=3&c=4");
		expect(p.getAll("b")).toEqual(["1", "3"]);
		p.set("b", "x");
		expect(p.toString()).toBe("b=x&a=2&c=4");
		p.append("a", "1");
		p.sort();
		expect([...p.keys()]).toEqual(["a", "a", "b", "c"]);
		expect([...p.values()].slice(0, 2)).toEqual(["2", "1"]);
		p.delete("a", "2");
		expect(p.has("a", "1")).toBe(true);
		expect(p.has("a", "2")).toBe(false);
		expect(p.size).toBe(3);
	});

	it("encodes spaces as + and the rest as UTF-8 percent-escapes", () => {
		expect(new CliURLSearchParams([["k y", "a&b=c ✓"]]).toString()).toBe("k+y=a%26b%3Dc+%E2%9C%93");
	});
});
