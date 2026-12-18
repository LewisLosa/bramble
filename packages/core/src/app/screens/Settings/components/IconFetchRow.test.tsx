/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../../context/PlatformContext";
import { PREF_ICON_FETCH, queuedIconFetches } from "../../../../entry-icons/fetch-queue";
import { IconFetchRow } from "./IconFetchRow";

const h = vi.hoisted(() => ({
	prefs: { iconFetchEnabled: false },
	update: vi.fn(),
	entries: [] as unknown[],
}));
vi.mock("../../../../hooks/usePrefs", () => ({
	usePrefs: () => ({ prefs: h.prefs, update: h.update, loaded: true }),
}));
vi.mock("../../../../hooks/useVault", () => ({
	useVaultActions: () => ({ readEntries: () => h.entries }),
}));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(cleanup);

const shop = (id: string, over: object = {}) => ({
	id,
	type: "login",
	name: id,
	urls: [`https://${id}.example`],
	...over,
});

function mount(target: string, on: boolean) {
	const meta = new Map<string, unknown>([[PREF_ICON_FETCH, on]]);
	const storage = {
		getMeta: async <T,>(k: string) => meta.get(k) as T | undefined,
		setMeta: async <T,>(k: string, v: T) => void meta.set(k, v),
	};
	h.prefs = { iconFetchEnabled: on };
	h.update = vi.fn(async (_key: string, value: boolean) => void meta.set(PREF_ICON_FETCH, value));
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={{ target, storage } as unknown as Platform}>
				<IconFetchRow />
			</PlatformProvider>
		</I18nProvider>,
	);
	return { storage };
}

describe("Fetch site icons", () => {
	it("is off by default, in every app", () => {
		for (const target of ["chromium", "firefox", "desktop", "android", "ios"]) {
			mount(target, false);
			expect(
				screen
					.getByRole("button", { name: "Toggle fetching site icons" })
					.getAttribute("aria-pressed"),
				target,
			).toBe("false");
			expect(screen.queryByRole("button", { name: "Fetch for existing logins" })).toBeNull();
			cleanup();
		}
	});

	it("queues every login without an icon that can have one", async () => {
		h.entries = [
			shop("plain"),
			shop("mine", { icon: { source: "builtin", key: "github.com" } }),
			shop("github", { urls: ["https://github.com"] }),
			{ id: "note", type: "note", name: "n" },
			shop("other"),
		];
		const { storage } = mount("chromium", true);
		fireEvent.click(screen.getByRole("button", { name: "Fetch for existing logins" }));
		expect(await screen.findByText("Fetching icons for 2 logins.")).toBeTruthy();
		expect(await queuedIconFetches(storage)).toEqual(["plain", "other"]);
	});

	it("empties the list when turned off", async () => {
		h.entries = [shop("plain")];
		const { storage } = mount("chromium", true);
		fireEvent.click(screen.getByRole("button", { name: "Fetch for existing logins" }));
		await waitFor(async () => expect(await queuedIconFetches(storage)).toEqual(["plain"]));
		fireEvent.click(screen.getByRole("button", { name: "Toggle fetching site icons" }));
		await waitFor(async () => expect(await queuedIconFetches(storage)).toEqual([]));
		expect(h.update).toHaveBeenCalledWith("iconFetchEnabled", false);
	});
});
