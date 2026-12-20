/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import { cardMode } from "./card";
import { CustomFieldsDetail } from "./custom-fields";
import { loginMode } from "./login";
import { noteMode } from "./note";
import { sshKeyMode } from "./ssh-key";
import type { EntryDetailBodyProps, EntryMode } from "./types";

afterEach(cleanup);

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

const NOTES = "Door code 4512\n  Ask for Sam ";

const entry = (fields: object) => fields as unknown as EntryDetailBodyProps["entry"];

const MODES: [string, EntryMode, EntryDetailBodyProps["entry"], string][] = [
	[
		"login",
		loginMode,
		entry({ id: "l1", type: "login", name: "Bank", urls: [], username: "", password: "" }),
		"Copy notes",
	],
	[
		"card",
		cardMode,
		entry({ id: "c1", type: "card", name: "Visa", cardholderName: "", number: "4111", cvv: "" }),
		"Copy notes",
	],
	["secure note", noteMode, entry({ id: "n1", type: "note", name: "Wifi" }), "Copy content"],
	[
		"ssh key",
		sshKeyMode,
		entry({ id: "s1", type: "ssh-key", name: "Server", publicKey: "", privateKey: "" }),
		"Copy notes",
	],
];

function show(mode: EntryMode, value: EntryDetailBodyProps["entry"], copied: string | null = null) {
	const copy = vi.fn();
	const Detail = mode.Detail;
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={{ target: "chromium", shell: {} } as unknown as Platform}>
				<Detail entry={entry({ ...value, notes: NOTES })} copied={copied} copy={copy} />
			</PlatformProvider>
		</I18nProvider>,
	);
	return copy;
}

describe.each(MODES)("%s detail notes", (_, mode, value, copyLabel) => {
	it("opts the text into selection", () => {
		show(mode, value);
		const text = screen.getByText(/Door code 4512/);
		expect(text.closest("[data-selectable]")).toBeTruthy();
		expect(text.closest(".select-none")).toBeNull();
	});

	it("copies the notes exactly as saved", () => {
		const copy = show(mode, value);
		fireEvent.click(screen.getByRole("button", { name: copyLabel }));
		expect(copy).toHaveBeenCalledWith("notes", NOTES);
	});

	it("confirms only its own copy", () => {
		show(mode, value, "notes");
		const button = screen.getByRole("button", { name: copyLabel });
		expect(button.querySelector(".lucide-check")).toBeTruthy();
		cleanup();
		show(mode, value, "username");
		const idle = screen.getByRole("button", { name: copyLabel });
		expect(idle.querySelector(".lucide-check")).toBeNull();
	});
});

describe("login detail websites", () => {
	const login = (urls: string[]) =>
		entry({ id: "l1", type: "login", name: "Bank", urls, username: "", password: "" });

	it("groups several websites under one label", () => {
		const urls = ["https://google.com/", "https://test.com/", "example.com:1234"];
		const copy = show(loginMode, login(urls));
		expect(screen.getByText("Websites")).toBeTruthy();
		expect(screen.queryByText("Website")).toBeNull();
		const buttons = screen.getAllByRole("button", { name: "Copy website" });
		expect(buttons).toHaveLength(3);
		buttons.forEach((button, i) => {
			fireEvent.click(button);
			expect(copy).toHaveBeenLastCalledWith(`website-${i}`, urls[i]);
		});
	});

	it("labels a single website in the singular", () => {
		const copy = show(loginMode, login(["https://google.com/"]));
		expect(screen.getByText("Website")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Copy website" }));
		expect(copy).toHaveBeenCalledWith("website", "https://google.com/");
	});

	it("shows no label without websites", () => {
		show(loginMode, login([]));
		expect(screen.queryByText(/^Websites?$/)).toBeNull();
	});

	it("opens each web address, but not an app URI (#141)", () => {
		show(loginMode, login(["example.com:1234", "androidapp://com.bank.app"]));
		const links = screen.getAllByRole("link", { name: "Open website" });
		expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://example.com:1234/"]);
		expect(screen.getAllByRole("button", { name: "Copy website" })).toHaveLength(2);
	});
});

describe("revealed secrets", () => {
	const cells = () => [...document.querySelectorAll("[data-pos]")];
	const positions = () => cells().map((c) => [c.textContent, c.getAttribute("data-pos")]);

	it("numbers each character of a revealed password", () => {
		show(
			loginMode,
			entry({ id: "l1", type: "login", name: "Bank", urls: [], username: "", password: "a b" }),
		);
		expect(cells()).toEqual([]);
		fireEvent.click(screen.getByRole("button", { name: "Show password" }));
		expect(positions()).toEqual([
			["a", "1"],
			[" ", "2"],
			["b", "3"],
		]);
		expect(cells()[0]?.parentElement?.textContent).toBe("a b");
	});

	it("numbers a revealed hidden field, not a visible one", () => {
		render(
			<I18nProvider i18n={i18n}>
				<CustomFieldsDetail
					fields={[
						{ key: "Memorable word", value: "otter", hidden: true },
						{ key: "Branch", value: "Leeds" },
					]}
					copied={null}
					copy={vi.fn()}
				/>
			</I18nProvider>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Show value" }));
		expect(
			positions()
				.map(([c]) => c)
				.join(""),
		).toBe("otter");
		expect(screen.getByText("Leeds")).toBeTruthy();
	});
});

// #284: big enough to type into a device without Bramble, or to read out to someone.
describe("large type", () => {
	const dialog = () => screen.queryByRole("dialog");
	const dialogChars = () =>
		[...(dialog()?.querySelectorAll("[data-pos]") ?? [])].map((c) => c.textContent).join("");

	it("opens a password numbered by character, without revealing the row", () => {
		show(
			loginMode,
			entry({ id: "l1", type: "login", name: "Bank", urls: [], username: "", password: "x7!q" }),
		);
		fireEvent.click(screen.getByRole("button", { name: "Show password in large type" }));
		expect(dialogChars()).toBe("x7!q");
		// The row behind stays masked: large type is its own view, not a reveal of the field.
		expect(screen.getByRole("button", { name: "Show password" })).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "Done" }));
		expect(dialog()).toBeNull();
	});

	it("is offered for a hidden field, not a visible one", () => {
		render(
			<I18nProvider i18n={i18n}>
				<CustomFieldsDetail
					fields={[
						{ key: "PIN", value: "4512", hidden: true },
						{ key: "Branch", value: "Leeds" },
					]}
					copied={null}
					copy={vi.fn()}
				/>
			</I18nProvider>,
		);
		expect(screen.getAllByRole("button", { name: /in large type/ })).toHaveLength(1);
		fireEvent.click(screen.getByRole("button", { name: "Show pin in large type" }));
		expect(dialogChars()).toBe("4512");
	});

	it("isn't offered for an empty password", () => {
		show(loginMode, entry({ id: "l1", type: "login", name: "Bank", urls: [], password: "" }));
		expect(screen.queryByRole("button", { name: /in large type/ })).toBeNull();
	});
});

describe("a click on a value copies it, as its copy button does", () => {
	const login = entry({
		id: "l1",
		type: "login",
		name: "Bank",
		urls: ["https://bank.example/"],
		username: "sam",
		password: "x7!q",
		passwordChangelog: [{ value: "old-pw", changedAt: 1 }],
	});

	it("copies a login's website, username and password, masked or not", () => {
		const copy = show(loginMode, login);
		fireEvent.click(screen.getByText("https://bank.example/"));
		expect(copy).toHaveBeenLastCalledWith("website", "https://bank.example/");
		fireEvent.click(screen.getByText("sam"));
		expect(copy).toHaveBeenLastCalledWith("username", "sam");
		fireEvent.click(screen.getByText("••••"));
		expect(copy).toHaveBeenLastCalledWith("password", "x7!q");
		fireEvent.click(screen.getByRole("button", { name: "Show password" }));
		fireEvent.click(screen.getByText("7"));
		expect(copy).toHaveBeenLastCalledWith("password", "x7!q");
	});

	it("copies a previous password", () => {
		const copy = show(loginMode, login);
		fireEvent.click(screen.getByRole("button", { name: /^Password changed/ }));
		fireEvent.click(screen.getByText("••••••"));
		expect(copy).toHaveBeenLastCalledWith("password-changelog-0", "old-pw");
	});

	it("copies an SSH key's blocks, the private one while masked", () => {
		const copy = show(
			sshKeyMode,
			entry({
				id: "s1",
				type: "ssh-key",
				name: "Server",
				publicKey: "ssh-ed25519 AAA",
				privateKey: "PRIV",
			}),
		);
		fireEvent.click(screen.getByText("ssh-ed25519 AAA"));
		expect(copy).toHaveBeenLastCalledWith("public key", "ssh-ed25519 AAA");
		fireEvent.click(screen.getByText("•".repeat(48)));
		expect(copy).toHaveBeenLastCalledWith("private key", "PRIV");
	});

	it("copies the notes, but not over a selection or from a link in them", () => {
		const copy = show(noteMode, entry({ id: "n1", type: "note", name: "Wifi" }));
		const notes = screen.getByText(/Door code 4512/);
		const selection = vi.spyOn(window, "getSelection").mockReturnValue({
			toString: () => "4512",
		} as Selection);
		fireEvent.click(notes);
		expect(copy).not.toHaveBeenCalled();
		selection.mockRestore();
		fireEvent.click(notes);
		expect(copy).toHaveBeenCalledWith("notes", NOTES);
	});

	it("opens a link field rather than copy it", () => {
		const copy = vi.fn();
		render(
			<I18nProvider i18n={i18n}>
				<CustomFieldsDetail
					fields={[
						{ key: "Portal", value: "https://portal.example/", type: "link" },
						{ key: "Branch", value: "Leeds" },
					]}
					copied={null}
					copy={copy}
				/>
			</I18nProvider>,
		);
		const link = screen.getByRole("link", { name: "https://portal.example/" });
		link.addEventListener("click", (e) => e.preventDefault());
		fireEvent.click(link);
		expect(copy).not.toHaveBeenCalled();
		fireEvent.click(screen.getByText("Leeds"));
		expect(copy).toHaveBeenCalledWith("Branch", "Leeds");
	});

	it("copies a recovery code, and checks that code's button", () => {
		const copy = vi.fn();
		render(
			<I18nProvider i18n={i18n}>
				<CustomFieldsDetail
					fields={[{ key: "Recovery codes", value: "a1b2\nc3d4", hidden: true, type: "codes" }]}
					copied="Recovery codes"
					copy={copy}
				/>
			</I18nProvider>,
		);
		fireEvent.click(screen.getAllByText("••••")[1]!);
		expect(copy).toHaveBeenCalledWith("Recovery codes", "c3d4");
		const check = (n: number) =>
			screen.getByRole("button", { name: `Copy code ${n}` }).querySelector(".lucide-check");
		expect(check(2)).toBeTruthy();
		expect(check(1)).toBeNull();
	});
});
