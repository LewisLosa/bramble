import { describe, expect, it } from "vitest";
import { LINK_SCHEMES, launchableUrl, linkTarget, secureUrl } from "./url";

describe("launchableUrl", () => {
	it("opens a bare host over https", () => {
		expect(launchableUrl("example.com")).toBe("https://example.com/");
		expect(launchableUrl(" nas.local:5000/login ")).toBe("https://nas.local:5000/login");
	});

	it("keeps an explicit http(s) URL as stored", () => {
		expect(launchableUrl("http://192.168.1.1")).toBe("http://192.168.1.1/");
		expect(launchableUrl("https://example.com/a?b=c")).toBe("https://example.com/a?b=c");
	});

	it("never links an app URI or another scheme", () => {
		expect(launchableUrl("androidapp://com.example.app")).toBeNull();
		expect(launchableUrl("javascript://example.com/%0aalert(1)")).toBeNull();
		expect(launchableUrl("javascript:alert(1)")).toBeNull();
		expect(launchableUrl("file:///etc/passwd")).toBeNull();
		expect(launchableUrl("data:text/html,<b>x</b>")).toBeNull();
	});

	it("gives up on what doesn't parse", () => {
		expect(launchableUrl("")).toBeNull();
		expect(launchableUrl("not a url")).toBeNull();
	});
});

describe("linkTarget", () => {
	it("reads an address the way it would be said", () => {
		expect(linkTarget("aeinstein@example.org")).toBe("mailto:aeinstein@example.org");
		expect(linkTarget("+1 (555) 010-0199")).toBe("tel:+1(555)010-0199");
		expect(linkTarget("www.example.net")).toBe("https://www.example.net/");
		expect(linkTarget("nas.local:5000")).toBe("https://nas.local:5000/");
	});

	it("keeps a scheme it opens as typed", () => {
		expect(linkTarget("gopher://pappogeomys.example.net")).toBe("gopher://pappogeomys.example.net");
		expect(linkTarget("MAILTO:a@example.org")).toBe("mailto:a@example.org");
		expect(linkTarget("ssh://admin@10.0.0.2:2222")).toBe("ssh://admin@10.0.0.2:2222");
		expect(linkTarget("geo:37.786971,-122.399677")).toBe("geo:37.786971,-122.399677");
	});

	it("never opens a scheme off the list", () => {
		for (const value of [
			"javascript:alert(1)",
			"JavaScript:alert(1)",
			" javascript:alert(1)",
			"java\tscript:alert(1)",
			"file:///Volumes/team/keys",
			"smb://server/share",
			"data:text/html,<b>x</b>",
			"ms-msdt:/id PCWDiagnostic",
			"chrome://settings",
			"intent://scan#Intent;scheme=zxing;end",
			"bramble://pair",
		]) {
			expect(linkTarget(value), value).toBeNull();
		}
	});

	it("opens nothing for text that isn't an address", () => {
		expect(linkTarget("")).toBeNull();
		expect(linkTarget("not a url")).toBeNull();
		expect(linkTarget("+12")).toBeNull();
	});

	it("lists only schemes that hand off to another app", () => {
		expect(LINK_SCHEMES).not.toContain("file");
		expect(LINK_SCHEMES).not.toContain("javascript");
	});
});

describe("secureUrl", () => {
	it("accepts an https address, a bare host included", () => {
		expect(secureUrl("https://example.com/login")?.href).toBe("https://example.com/login");
		expect(secureUrl("example.com")?.origin).toBe("https://example.com");
	});

	it.each([
		"http://example.com/",
		"https://user@example.com/",
		"https://user:pass@example.com/",
		"ftp://example.com/",
		"not a url",
	])("refuses %s", (url) => {
		expect(secureUrl(url)).toBeUndefined();
	});
});
