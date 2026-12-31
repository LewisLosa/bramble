/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BreachResult, LoginEntry } from "../../hooks/useVault";
import type { PasswordReport } from "../entry-modes/types";
import { BreachSweepContext, useBreachSweep } from "../hooks/useBreachSweep";
import { VaultHealthProvider } from "../hooks/useVaultHealth";
import { EntryDetailRoute } from "./EntryDetailRoute";

// The route's part of the password report: its own breach check, a retry when that fails, and
// the other logins sharing the password. Archiving too, which says when it failed. The screen is
// stubbed to capture what it is handed.

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

const h = vi.hoisted(() => ({
	entries: [] as LoginEntry[],
	activeId: "first",
	open: true,
	setEntriesAcceptedRisks: vi.fn(async (..._args: unknown[]) => {}),
	setEntriesArchived: vi.fn(async (..._args: unknown[]) => {}),
	show: vi.fn(),
	setEntriesBreach: vi.fn(async (results: BreachResult[]) => {
		h.entries = h.entries.map((e) => {
			const match = results.find((r) => r.id === e.id);
			return match ? { ...e, breach: match.breach } : e;
		});
	}),
	navigate: vi.fn(),
	report: undefined as PasswordReport | undefined,
	setArchived: undefined as ((archived: boolean) => Promise<void>) | undefined,
}));

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => h.navigate,
	useLocation: () => false,
	useParams: () => ({ entryId: "e" }),
}));
// The sweep's random waits never run out, so only the opened login is checked.
vi.mock("../breach-sweep", async (original) => ({
	...(await original<typeof import("../breach-sweep")>()),
	backgroundWait: () => new Promise(() => {}),
}));
vi.mock("../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({ activeId: h.activeId, vaults: [] }),
}));
vi.mock("../../hooks/synced-settings", () => ({ useSyncedSettings: () => ({ ready: h.open }) }));
vi.mock("../../hooks/useVault", () => ({
	useVault: () => ({
		entries: h.entries,
		readEntries: () => h.entries,
		vaultOpen: h.open,
		entryStamps: new Map(),
		files: [],
		conflicts: new Map(),
		setEntriesBreach: h.setEntriesBreach,
		setEntriesAcceptedRisks: h.setEntriesAcceptedRisks,
		setEntriesArchived: h.setEntriesArchived,
	}),
}));
vi.mock("../components/ui/toast", () => ({ useToast: () => ({ show: h.show }) }));
vi.mock("../../hooks/usePrefs", () => ({
	usePrefs: () => ({ prefs: { breachCheckEnabled: true }, loaded: true }),
}));
vi.mock("../hooks/useDuplicateEntry", () => ({ useDuplicateEntry: () => () => {} }));
vi.mock("../hooks/useRouteBack", () => ({ useRouteBack: () => undefined }));
vi.mock("../hooks/usePopOut", () => ({
	usePopOut: () => ({ popOut: () => {}, canPopOut: false, takeInitialDraft: () => undefined }),
}));
vi.mock("../screens/EntryDetail/EntryDetail", () => ({
	EntryDetail: (props: {
		passwordReport?: PasswordReport;
		onSetArchived: (archived: boolean) => Promise<void>;
	}) => {
		h.report = props.passwordReport;
		h.setArchived = props.onSetArchived;
		return null;
	},
}));

function WithSweep() {
	const sweep = useBreachSweep();
	return (
		<BreachSweepContext.Provider value={sweep}>
			<I18nProvider i18n={i18n}>
				<VaultHealthProvider>
					<EntryDetailRoute />
				</VaultHealthProvider>
			</I18nProvider>
		</BreachSweepContext.Provider>
	);
}

const mount = () => render(<WithSweep />);

const login = (id: string, password: string): LoginEntry => ({
	id,
	type: "login",
	name: id,
	urls: [],
	username: "u",
	password,
});

// SHA-1("password") = 5BAA6 1E4C9B93F3F0682250B6CF8331B7EE68FD8
const LEAKED = "1E4C9B93F3F0682250B6CF8331B7EE68FD8:3861493\r\n";

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});
beforeEach(() => {
	vi.clearAllMocks();
	h.activeId = "first";
	h.open = true;
	h.report = undefined;
	h.entries = [login("e", "password")];
});

describe("EntryDetailRoute breach check", () => {
	it("says a refused check failed, and a retry that gets through saves the result", async () => {
		const fetch = vi.fn(async () => new Response("Too many requests", { status: 429 }));
		vi.stubGlobal("fetch", fetch);
		const view = mount();
		await waitFor(() => expect(h.report?.breachCheck).toBe("failed"));
		expect(h.setEntriesBreach).not.toHaveBeenCalled();
		expect(fetch).toHaveBeenCalledTimes(1);

		fetch.mockImplementation(async () => new Response(LEAKED));
		await act(async () => h.report?.onRetryBreachCheck?.());
		// The fixture's vault is a plain object. Publish its saved entries like the real provider.
		view.rerender(<WithSweep />);
		await waitFor(() => expect(h.report?.breachCheck).toBeUndefined());
		expect(h.setEntriesBreach).toHaveBeenCalledWith([
			{ id: "e", password: "password", breach: expect.objectContaining({ leaked: true }) },
		]);
	});

	// what-you-can-store.mdx: the sweep skips archived logins, opening one still checks it.
	it("checks an archived login when it is opened, and keeps its warnings", async () => {
		const fetch = vi.fn(async () => new Response(LEAKED));
		vi.stubGlobal("fetch", fetch);
		h.entries = [{ ...login("e", "password"), archivedAt: 1 }];
		render(<WithSweep />);
		await waitFor(() => expect(h.setEntriesBreach).toHaveBeenCalledOnce());
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(h.report).toBeDefined();
	});

	it("checks the open login at once while the sweep still waits its turn", async () => {
		const fetch = vi.fn(async () => new Response(LEAKED));
		vi.stubGlobal("fetch", fetch);
		h.entries = [login("e", "password"), login("f", "other")];
		mount();
		await waitFor(() => expect(h.setEntriesBreach).toHaveBeenCalledOnce());
		expect(fetch).toHaveBeenCalledOnce();
		expect(h.setEntriesBreach).toHaveBeenCalledWith([
			{ id: "e", password: "password", breach: expect.objectContaining({ leaked: true }) },
		]);
	});

	it.each([
		["live", undefined],
		["archived", 1],
	])("checks a %s login opened after the sweep gave up, once", async (_, archivedAt) => {
		const retry = vi.fn(async () => "failed" as const);
		h.entries = [{ ...login("e", "password"), archivedAt }];
		const view = () => (
			<BreachSweepContext.Provider value={{ status: "halted", retry }}>
				<I18nProvider i18n={i18n}>
					<VaultHealthProvider>
						<EntryDetailRoute />
					</VaultHealthProvider>
				</I18nProvider>
			</BreachSweepContext.Provider>
		);
		const { rerender } = render(view());
		await waitFor(() => expect(h.report?.breachCheck).toBe("failed"));
		rerender(view());
		expect(retry).toHaveBeenCalledExactlyOnceWith("e", "password");
	});

	it("says a check is running until it answers", async () => {
		let answer: (r: Response) => void = () => {};
		const fetch = vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)));
		vi.stubGlobal("fetch", fetch);
		mount();
		await waitFor(() => expect(h.report?.breachCheck).toBe("checking"));
		// The request goes out after the password is hashed; answering before then answers nothing.
		await waitFor(() => expect(fetch).toHaveBeenCalled());
		await act(async () => answer(new Response(LEAKED)));
		await waitFor(() => expect(h.report?.breachCheck).toBeUndefined());
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it.each(["lock", "switch"])(
		"drops a detail retry after a %s, even with an identical login",
		async (change) => {
			let finish!: (r: Response) => void;
			const fetch = vi.fn(async () => new Response("", { status: 429 }));
			vi.stubGlobal("fetch", fetch);
			const view = render(<WithSweep />);
			await waitFor(() => expect(h.report?.breachCheck).toBe("failed"));
			fetch.mockImplementationOnce(
				() =>
					new Promise<Response>((resolve) => {
						finish = resolve;
					}),
			);
			act(() => {
				h.report?.onRetryBreachCheck?.();
			});
			await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
			if (change === "lock") h.open = false;
			else h.activeId = "second";
			h.entries = [{ ...login("e", "password"), breach: { leaked: false, checkedAt: Date.now() } }];
			view.rerender(<WithSweep />);
			await act(async () => finish(new Response(LEAKED)));
			expect(h.setEntriesBreach).not.toHaveBeenCalled();
		},
	);
});

describe("EntryDetailRoute shared password", () => {
	const breach = { leaked: false, checkedAt: Date.now() };

	it("counts the other live logins with the password, and lists them on request", async () => {
		h.entries = [login("e", "password"), login("f", "password"), login("g", "other")].map((e) => ({
			...e,
			breach,
		}));
		mount();
		await waitFor(() => expect(h.report?.reusedBy).toBe(1));
		h.report?.onShowReused?.();
		expect(h.navigate).toHaveBeenCalledWith({ to: "/vault", search: { samePassword: "e" } });
	});

	it("accepts risks for the password on screen, and takes them off", async () => {
		h.entries = [{ ...login("e", "password"), breach }];
		mount();
		await waitFor(() => expect(h.report).toBeDefined());
		h.report?.onSetAcceptedRisks?.(["weak"]);
		expect(h.setEntriesAcceptedRisks).toHaveBeenCalledWith([
			{ id: "e", password: "password", kinds: ["weak"] },
		]);
		h.report?.onSetAcceptedRisks?.([]);
		expect(h.setEntriesAcceptedRisks).toHaveBeenLastCalledWith([
			{ id: "e", password: "password", kinds: [] },
		]);
	});

	it("shows one error toast when the write fails, changes nothing, and a retry works", async () => {
		h.entries = [{ ...login("e", "password"), breach }];
		mount();
		await waitFor(() => expect(h.report).toBeDefined());
		h.setEntriesAcceptedRisks.mockRejectedValueOnce(new Error("disk full"));
		await act(async () => h.report?.onSetAcceptedRisks?.(["weak"]));
		expect(h.show).toHaveBeenCalledExactlyOnceWith({
			message: "Couldn't write to the vault.",
			variant: "error",
		});
		expect(h.entries[0]!.riskAccepted).toBeUndefined();
		await act(async () => h.report?.onSetAcceptedRisks?.(["weak"]));
		expect(h.setEntriesAcceptedRisks).toHaveBeenCalledTimes(2);
		expect(h.show).toHaveBeenCalledOnce();
	});

	it("offers no change action for a unique strong password", async () => {
		h.entries = [{ ...login("e", "4z8Kq-Vb2Tn-9wRx"), breach }];
		render(<WithSweep />);
		await waitFor(() => expect(h.report).toBeDefined());
		expect(h.report?.onChangePassword).toBeUndefined();
	});
});

describe("EntryDetailRoute archiving", () => {
	beforeEach(() => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("")),
		);
		mount();
	});

	it("says nothing when it worked: the screen shows it", async () => {
		await act(async () => h.setArchived?.(true));
		expect(h.setEntriesArchived).toHaveBeenCalledWith(["e"], true);
		expect(h.show).not.toHaveBeenCalled();
	});

	it.each([
		["archive", true, "Couldn't archive this entry. Try again."],
		["restore", false, "Couldn't restore this entry. Try again."],
	])("says it couldn't %s the entry when the save fails", async (_, archived, message) => {
		h.setEntriesArchived.mockRejectedValueOnce("No space left on device (os error 28)");
		await act(async () => h.setArchived?.(archived));
		expect(h.show).toHaveBeenCalledWith({ message, variant: "error" });
	});
});
