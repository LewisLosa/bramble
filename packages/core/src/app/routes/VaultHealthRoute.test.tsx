/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { BreachStatus, EntryData, LoginEntry, RiskDecision } from "../../hooks/useVault";
import { acceptRisks } from "../../vault/risk-acceptance";
import { ToastProvider } from "../components/ui/toast";
import { useVaultHealth, VaultHealthProvider } from "../hooks/useVaultHealth";
import { HealthNotices } from "../screens/VaultHealth/HealthNotices";
import { VaultHealthRoute } from "./VaultHealthRoute";

const h = vi.hoisted(() => ({
	entries: [] as LoginEntry[],
	enabled: true,
	activeId: "first",
	open: true,
	scores: new Map<string, number>(),
	draft: undefined as unknown,
	listeners: new Set<() => void>(),
	version: 0,
	category: undefined as string | undefined,
	generate: vi.fn(async () => "suggestion"),
	copy: vi.fn(async (_value: string) => {}),
	update: vi.fn(async (_id: string, _data: EntryData, _opened?: unknown) => {}),
	breach: vi.fn(async (_password: string): Promise<BreachStatus | undefined> => undefined),
	conflicts: new Map<string, unknown>(),
	launchLogin: vi.fn(),
	history: { block: vi.fn(() => () => {}) },
	registerDraftGetter: vi.fn(),
	accept: vi.fn(async (_decisions: readonly RiskDecision[]) => {}),
	shell: { keepUnlockedWhileAway: vi.fn((_until: number) => {}), launchLogin: vi.fn() },
	autoLockMinutes: -1,
	lockOnScreenLock: false,
}));
/** Like the vault: a write publishes new entries to every reader. */
function publish(entries: LoginEntry[]) {
	h.entries = entries;
	h.version++;
	for (const listener of h.listeners) listener();
}
h.accept.mockImplementation(async (decisions) => {
	const now = Date.now();
	publish(
		h.entries.map((e) => {
			const d = decisions.find((x) => x.id === e.id);
			if (!d || d.password !== e.password) return e;
			return { ...e, riskAccepted: d.kinds.length ? acceptRisks(e, d.kinds, now) : undefined };
		}),
	);
});
vi.mock("@tanstack/react-router", () => ({
	useRouter: () => ({ history: h.history }),
	useLocation: () => h.category,
	useNavigate: () => vi.fn(),
	useSearch: () => ({ category: h.category }),
}));
vi.mock("../../hooks/useVault", () => ({
	useVault: () => {
		useSyncExternalStore(
			(listener) => {
				h.listeners.add(listener);
				return () => h.listeners.delete(listener);
			},
			() => h.version,
		);
		return {
			openVersion: (id: string) => {
				const data = h.entries.find((e) => e.id === id);
				return data && { data, hlc: data.partStampsAt };
			},
			updateEntry: h.update,
			entries: h.entries,
			readEntries: () => h.entries,
			vaultOpen: h.open,
			entryStamps: new Map(h.entries.map((e) => [e.id, e.partStampsAt])),
			ready: true,
			files: [],
			conflicts: h.conflicts,
			setEntriesStrength: async () => {},
			setEntriesAcceptedRisks: h.accept,
		};
	},
}));
vi.mock("../../util/pwned", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../util/pwned")>()),
	checkPasswordBreach: h.breach,
}));
vi.mock("../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({ activeId: h.activeId, vaults: [] }),
}));
vi.mock("../../hooks/usePrefs", () => ({
	usePrefs: () => ({
		prefs: {
			breachCheckEnabled: h.enabled,
			autoLockMinutes: h.autoLockMinutes,
			lockOnScreenLock: h.lockOnScreenLock,
		},
		loaded: true,
	}),
}));
vi.mock("../hooks/usePopOut", () => ({
	usePopOut: () => ({
		canPopOut: false,
		takeInitialDraft: () => {
			const draft = h.draft;
			h.draft = undefined;
			return draft;
		},
		registerDraftGetter: h.registerDraftGetter,
	}),
}));
vi.mock("../hooks/useRouteBack", () => ({ useRouteBack: () => null }));
vi.mock("../../hooks/useFlag", () => ({ useFlag: () => false }));
vi.mock("../hooks/usePasswordScores", () => ({
	usePasswordScores: () => h.scores,
}));

vi.mock("../../context/PlatformContext", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../context/PlatformContext")>()),
	usePlatform: () => ({ clipboard: { copy: h.copy }, shell: h.shell }),
}));
vi.mock("../../util/password-gen", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../util/password-gen")>()),
	generate: h.generate,
}));
beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(cleanup);
beforeEach(() => {
	vi.clearAllMocks();
	h.draft = undefined;
	h.listeners.clear();
	h.enabled = true;
	h.autoLockMinutes = -1;
	h.lockOnScreenLock = false;
	h.activeId = "first";
	h.open = true;
	h.conflicts = new Map();
	h.breach.mockResolvedValue(undefined);
	// Like the vault: the write lands as a newer revision of the same login.
	h.update.mockImplementation(async (id, data) => {
		publish(
			h.entries.map((e) =>
				e.id === id
					? ({ ...data, id, partStampsAt: { wall: 2, counter: 1, node: "device" } } as LoginEntry)
					: e,
			),
		);
	});
	h.scores = new Map([["e", 4]]);
	h.category = undefined;
	h.entries = [
		{
			id: "e",
			type: "login",
			name: "Forum",
			username: "user",
			password: "synthetic",
			urls: [
				"\u00a0http://forum.test:8000/private?secret=hidden\u00a0",
				"https://forum.test",
				"http://forum.test:8000/other#hidden",
			],
		},
	];
});
function UpdatedProbe() {
	const { run } = useVaultHealth();
	return <output data-testid="updated">{run ? run.updatedIds.size : "none"}</output>;
}
function dashboard() {
	return (
		<I18nProvider i18n={i18n}>
			<ToastProvider>
				<VaultHealthProvider>
					<VaultHealthRoute />
					<HealthNotices />
					<UpdatedProbe />
				</VaultHealthProvider>
			</ToastProvider>
		</I18nProvider>
	);
}

it("discards the detached review if locked during scoring", () => {
	h.draft = { kind: "health-review", scope: "http", vaultId: h.activeId };
	h.scores = new Map();
	const view = render(dashboard());
	h.open = false;
	view.rerender(dashboard());
	h.open = true;
	h.conflicts = new Map();
	h.breach.mockResolvedValue(undefined);
	// Like the vault: the write lands as a newer revision of the same login.
	h.update.mockImplementation(async (id, data) => {
		publish(
			h.entries.map((e) =>
				e.id === id
					? ({ ...data, id, partStampsAt: { wall: 2, counter: 1, node: "device" } } as LoginEntry)
					: e,
			),
		);
	});
	h.scores = new Map([["e", 4]]);
	view.rerender(dashboard());
	expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
	expect(screen.getByRole("button", { name: /Unsecured websites.*2/ })).toBeTruthy();
});
it("shows nothing of the last vault while the next one loads", () => {
	const view = render(dashboard());
	expect(screen.getByRole("button", { name: /Unsecured websites.*2/ })).toBeTruthy();
	h.activeId = "second";
	h.open = false;
	view.rerender(dashboard());
	expect(screen.queryByRole("button", { name: /Unsecured websites/ })).toBeNull();
	h.entries = [];
	h.open = true;
	view.rerender(dashboard());
	expect(screen.queryByRole("button", { name: /Unsecured websites.*2/ })).toBeNull();
	expect(screen.getByRole("main")).toBeTruthy();
});
it("starts a detached address review before strength scores arrive", () => {
	h.draft = { kind: "health-review", scope: "http", vaultId: h.activeId };
	h.scores = new Map();
	render(dashboard());
	expect(screen.getByRole("button", { name: "Review address" })).toBeTruthy();
});
it("waits for every score before starting a detached password review", () => {
	h.draft = { kind: "health-review", scope: "weak", vaultId: h.activeId };
	h.scores = new Map();
	const view = render(dashboard());
	expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
	h.scores = new Map([["e", 1]]);
	view.rerender(dashboard());
	expect(screen.getByRole("button", { name: "Skip" })).toBeTruthy();
});
it("distinguishes same-host HTTP addresses by their stored position without showing private paths", () => {
	h.category = "http";
	render(dashboard());
	expect(screen.getByRole("button", { name: /Forum Website 1 .*forum\.test:8000/ })).toBeTruthy();
	expect(screen.getByRole("button", { name: /Forum Website 3 .*forum\.test:8000/ })).toBeTruthy();
	expect(screen.getByRole("main").textContent).not.toMatch(/private|secret|hidden|other/);
});

it("keeps HTTP separate from disabled, incomplete and complete password checks", () => {
	h.enabled = false;
	const view = render(dashboard());
	expect(screen.getByText("No weak or reused passwords")).toBeTruthy();
	expect(screen.queryByText("No password alerts")).toBeNull();
	h.enabled = true;
	view.rerender(dashboard());
	expect(screen.getByText("Password checks incomplete")).toBeTruthy();
	expect(screen.queryByText("No password alerts")).toBeNull();
	h.entries = h.entries.map((e) => ({ ...e, breach: { leaked: false, checkedAt: Date.now() } }));
	view.rerender(dashboard());
	expect(screen.getByText("No password alerts")).toBeTruthy();
	expect(screen.getByRole("button", { name: /Unsecured websites.*2/ })).toBeTruthy();
});

it("keeps a passwordless login's website warnings without suggesting another login", () => {
	h.entries = h.entries.map((e) => ({ ...e, password: "" }));
	render(dashboard());
	expect(screen.getByText("No saved passwords")).toBeTruthy();
	expect(screen.getByRole("button", { name: /Unsecured websites.*2/ })).toBeTruthy();
	expect(screen.queryByText("Add a login to see password health.")).toBeNull();
	expect(screen.queryByText("Breach checks complete")).toBeNull();
});
function weakReview() {
	h.category = "weak";
	h.entries = ["Aster", "Briar", "Clover", "Dahlia", "Elm", "Fir", "Glade"].map((name, i) => ({
		...h.entries[0]!,
		id: name,
		name,
		password: name,
		partStampsAt: { wall: 1, counter: i, node: "device" },
	}));
	h.scores = new Map(h.entries.map((e) => [e.id, 1]));
	const view = render(dashboard());
	fireEvent.click(screen.getByRole("button", { name: "Review" }));
	return view;
}
const clickReviewButton = (name: string | RegExp) =>
	fireEvent.click(screen.getByRole("button", { name }));
it("keeps all skips outstanding, distinguishes newly discovered risks and never credits a skip as a fix", () => {
	const view = weakReview();
	for (let i = 0; i < 7; i++) clickReviewButton("Skip");
	expect(screen.getByRole("heading", { name: "Still to review" })).toBeTruthy();
	const stat = (name: string) =>
		screen.getByText(name, { selector: "dt" }).nextElementSibling?.textContent;
	expect(stat("Updated")).toBe("0");
	expect(stat("Skipped")).toBe("7");
	expect(stat("Remaining")).toBe("7");
	h.entries.push({ ...h.entries[0]!, name: "New", id: "new", password: "new" });
	h.entries = [...h.entries];
	h.scores = new Map(h.entries.map((e) => [e.id, 1]));
	view.rerender(dashboard());
	expect(stat("Remaining")).toBe("8");
	expect(screen.getByText(/1 new risk since/)).toBeTruthy();
	clickReviewButton("Review skipped");
	expect(screen.getByRole("progressbar").getAttribute("aria-valuemax")).toBe("7");
});
it("distinguishes accepted, pending and verified clean results", async () => {
	h.category = "weak";
	h.enabled = true;
	h.entries = [
		{ ...h.entries[0]!, urls: [], partStampsAt: { wall: 1, counter: 1, node: "device" } },
	];
	h.scores = new Map([["e", 1]]);
	const view = render(dashboard());
	clickReviewButton("Review");
	clickReviewButton(/Accept weak password risk/);
	await act(async () => clickReviewButton(/Confirm acceptance/));
	expect(screen.getByRole("heading", { name: "Checks pending" })).toBeTruthy();
	expect(screen.getByText("Accepted", { selector: "dt" }).nextElementSibling?.textContent).toBe(
		"1",
	);
	h.entries = h.entries.map((e) => ({ ...e, breach: { leaked: false, checkedAt: Date.now() } }));
	view.rerender(dashboard());
	expect(screen.getByRole("button", { name: "Accepted risks" })).toBeTruthy();
	expect(screen.queryByText("No active warnings")).toBeNull();
	h.entries = h.entries.map((e) => ({
		...e,
		password: "changed",
		partStampsAt: { wall: 2, counter: 1, node: "device" },
	}));
	h.scores = new Map([["e", 4]]);
	view.rerender(dashboard());
	expect(screen.getByRole("heading", { name: "No active warnings" })).toBeTruthy();
});
it("keeps current, skip history and Undo while the same credential is pending after touch or rename", () => {
	const view = weakReview();
	clickReviewButton("Skip");
	h.entries = h.entries.map((e) => ({
		...e,
		name: `${e.name} renamed`,
		partStamps: { credential: e.partStampsAt! },
		partStampsAt: { wall: 2, counter: 1, node: "device" },
	}));
	view.rerender(dashboard());
	expect(screen.getByRole("heading", { name: "Briar renamed" })).toBeTruthy();
	expect(screen.queryByText("Review complete")).toBeNull();
	clickReviewButton(/Undo · Skipped · Aster renamed/);
	clickReviewButton("Skip");
	expect(screen.getByRole("heading", { name: "Aster renamed" })).toBeTruthy();
});
it.each(["missing stamp", "new credential", "other vault"])(
	"does not report a previous weak score while rescoring: %s",
	(change) => {
		h.category = "weak";
		const partStampsAt = { wall: 1, counter: 1, node: "device" };
		h.entries = [{ ...h.entries[0]!, partStampsAt }];
		h.scores = new Map([["e", 1]]);
		const view = render(dashboard());
		expect(screen.getByRole("button", { name: /Accept weak password risk .*Forum/ })).toBeTruthy();
		h.scores = new Map();
		if (change === "other vault") h.activeId = "second";
		h.entries = [
			{
				...h.entries[0]!,
				password: "replacement",
				partStampsAt:
					change === "other vault"
						? partStampsAt
						: change === "missing stamp"
							? undefined
							: { ...partStampsAt, wall: 2 },
			},
		];
		view.rerender(dashboard());
		expect(screen.queryByRole("button", { name: /Accept weak password risk/ })).toBeNull();
		expect(screen.queryByText("Forum")).toBeNull();
	},
);

it("separates weak and website runs, keeps acceptances in the vault and resets the session on vault switch or lock", async () => {
	const view = weakReview();
	clickReviewButton("Skip");
	clickReviewButton("Pause review");
	h.category = "http";
	view.rerender(dashboard());
	clickReviewButton("Review");
	expect(screen.getByText("Unsecured website")).toBeTruthy();
	clickReviewButton("Pause review");
	h.category = "weak";
	view.rerender(dashboard());
	clickReviewButton("Resume review");
	expect(screen.getByRole("heading", { name: "Briar" })).toBeTruthy();
	clickReviewButton(/Accept weak password risk/);
	await act(async () => clickReviewButton(/Confirm acceptance/));
	expect(screen.getByRole("heading", { name: "Clover" })).toBeTruthy();
	h.activeId = "second";
	view.rerender(dashboard());
	expect(screen.queryByRole("complementary")).toBeNull();
	// The acceptance is saved with the login, so it outlives the review session.
	expect(screen.queryByRole("button", { name: /Accept weak password risk .*Briar/ })).toBeNull();
	expect(screen.getByRole("button", { name: /Accept weak password risk .*Clover/ })).toBeTruthy();
	clickReviewButton("Review");
	clickReviewButton("Skip");
	h.open = false;
	view.rerender(dashboard());
	h.open = true;
	view.rerender(dashboard());
	expect(screen.queryByRole("complementary")).toBeNull();
	expect(screen.getByRole("button", { name: "Review" })).toBeTruthy();
});
it("preserves unrelated outlet focus through hydration and rejects callbacks from an earlier unlock", () => {
	let oldApply!: () => void;
	function Outlet() {
		const { dispatch } = useVaultHealth();
		return (
			<>
				<input aria-label="Filter" />
				<button
					type="button"
					onClick={() => {
						oldApply = () =>
							dispatch({
								type: "accept",
								risk: "weak",
								before: [{ id: "e", fingerprint: "f" }],
							});
					}}
				>
					Capture
				</button>
				<VaultHealthRoute />
				<HealthNotices />
			</>
		);
	}
	h.category = "weak";
	h.entries = [{ ...h.entries[0]!, partStampsAt: { wall: 1, counter: 1, node: "device" } }];
	h.scores = new Map([["e", 1]]);
	h.open = false;
	const host = () => (
		<I18nProvider i18n={i18n}>
			<ToastProvider>
				<VaultHealthProvider>
					<Outlet />
					<HealthNotices />
				</VaultHealthProvider>
			</ToastProvider>
		</I18nProvider>
	);
	const view = render(host());
	const filter = screen.getByLabelText("Filter");
	act(() => filter.focus());
	fireEvent.change(filter, { target: { value: "local filter" } });
	h.open = true;
	view.rerender(host());
	expect(document.activeElement).toBe(filter);
	expect((screen.getByLabelText("Filter") as HTMLInputElement).value).toBe("local filter");
	clickReviewButton("Capture");
	h.open = false;
	view.rerender(host());
	h.open = true;
	view.rerender(host());
	act(() => oldApply());
	expect(screen.queryByRole("complementary")).toBeNull();
	expect(screen.getByRole("button", { name: /Accept weak password risk .*Forum/ })).toBeTruthy();
});
function reusedGroup(names: string[]) {
	h.entries = names.map((name, i) => ({
		...h.entries[0]!,
		id: name,
		name,
		urls: [],
		breach: { leaked: false, checkedAt: Date.now() },
		partStampsAt: { wall: 1, counter: i, node: "device" },
	}));
	h.scores = new Map(h.entries.map((e) => [e.id, 3]));
	h.category = "reused";
	return render(dashboard());
}
it("keeps the last visible reused login individual and lists it under Accepted risks", async () => {
	const view = reusedGroup(["Forum", "Mail"]);
	clickReviewButton(/Accept reuse for this login .*Mail/);
	await act(async () => clickReviewButton(/Confirm acceptance .*Mail/));
	expect(h.accept).toHaveBeenCalledWith([{ id: "Mail", password: "synthetic", kinds: ["reused"] }]);
	expect(screen.queryByRole("button", { name: /Accept group risk/ })).toBeNull();
	expect(screen.getByRole("button", { name: /Accept reuse for this login .*Forum/ })).toBeTruthy();
	clickReviewButton("Review");
	expect(screen.queryByRole("button", { name: /Also used by/ })).toBeNull();
	expect(
		screen.getAllByRole("button", { name: /Accept reuse for this login .*Forum/ }),
	).toHaveLength(1);
	clickReviewButton("Pause review");
	h.category = "accepted";
	view.rerender(dashboard());
	expect(screen.getByRole("button", { name: /Warn me again · Mail · Accepted/ })).toBeTruthy();
	expect(screen.queryByRole("button", { name: /Forum/ })).toBeNull();
});
it("accepts a reuse group in one write covering every member", async () => {
	reusedGroup(["Forum", "Mail", "Shop"]);
	fireEvent.click(screen.getAllByRole("button", { name: /Accept group risk/ })[0]!);
	await act(async () =>
		fireEvent.click(
			within(screen.getByRole("dialog")).getByRole("button", { name: "Accept group risk" }),
		),
	);
	expect(h.accept).toHaveBeenCalledOnce();
	expect(h.accept.mock.calls[0]![0].map((d) => d.id).sort()).toEqual(["Forum", "Mail", "Shop"]);
	expect(screen.queryByRole("button", { name: /Accept group risk/ })).toBeNull();
	expect(
		screen.getByRole("button", { name: /Undo · Group risk accepted · 3 logins/ }),
	).toBeTruthy();
});
it("undoes an acceptance, but not once the password has changed", async () => {
	h.category = "weak";
	h.entries = [{ ...h.entries[0]!, urls: [], breach: { leaked: false, checkedAt: Date.now() } }];
	h.scores = new Map([["e", 1]]);
	render(dashboard());
	clickReviewButton(/Accept weak password risk .*Forum/);
	await act(async () => clickReviewButton(/Confirm acceptance .*Forum/));
	expect(h.entries[0]!.riskAccepted?.kinds).toEqual(["weak"]);
	await act(async () => clickReviewButton(/Undo · Risk accepted/));
	expect(h.accept).toHaveBeenLastCalledWith([{ id: "e", password: "synthetic", kinds: [] }]);
	expect(h.entries[0]!.riskAccepted).toBeUndefined();

	clickReviewButton(/Accept weak password risk .*Forum/);
	await act(async () => clickReviewButton(/Confirm acceptance .*Forum/));
	act(() => publish(h.entries.map((e) => ({ ...e, password: "replaced" }))));
	await act(async () => clickReviewButton(/Undo · Risk accepted/));
	expect(h.accept).toHaveBeenCalledTimes(3);
});
it("reports a failed acceptance or Undo write without claiming success", async () => {
	h.category = "weak";
	h.entries = [{ ...h.entries[0]!, urls: [], breach: { leaked: false, checkedAt: Date.now() } }];
	h.scores = new Map([["e", 1]]);
	render(dashboard());
	h.accept.mockRejectedValueOnce(new Error("disk full"));
	clickReviewButton(/Accept weak password risk .*Forum/);
	await act(async () => clickReviewButton(/Confirm acceptance .*Forum/));
	expect(screen.getByText("Couldn't write to the vault.")).toBeTruthy();
	expect(screen.queryByRole("button", { name: /Undo · Risk accepted/ })).toBeNull();
	expect(h.entries[0]!.riskAccepted).toBeUndefined();
	cleanup();

	render(dashboard());
	clickReviewButton(/Accept weak password risk .*Forum/);
	await act(async () => clickReviewButton(/Confirm acceptance .*Forum/));
	expect(screen.queryByText("Couldn't write to the vault.")).toBeNull();
	h.accept.mockRejectedValueOnce(new Error("disk full"));
	await act(async () => clickReviewButton(/Undo · Risk accepted/));
	expect(screen.getByText("Couldn't write to the vault.")).toBeTruthy();
	expect(h.entries[0]!.riskAccepted?.kinds).toEqual(["weak"]);
});
it("keeps an Undo card after a failed write, and the same card's retry succeeds", async () => {
	h.category = "weak";
	h.entries = [{ ...h.entries[0]!, urls: [], breach: { leaked: false, checkedAt: Date.now() } }];
	h.scores = new Map([["e", 1]]);
	render(dashboard());
	clickReviewButton(/Accept weak password risk .*Forum/);
	await act(async () => clickReviewButton(/Confirm acceptance .*Forum/));
	const card = screen.getByRole("button", { name: /Undo · Risk accepted/ });
	h.accept.mockRejectedValueOnce(new Error("disk full"));
	await act(async () => fireEvent.click(card));
	expect(card.isConnected).toBe(true);
	expect(h.entries[0]!.riskAccepted?.kinds).toEqual(["weak"]);
	await act(async () => fireEvent.click(card));
	expect(h.entries[0]!.riskAccepted).toBeUndefined();
	expect(screen.queryByRole("button", { name: /Undo · Risk accepted/ })).toBeNull();
});
it("disarms when sync replaces the password between arming and confirming", async () => {
	h.category = "weak";
	h.entries = [{ ...h.entries[0]!, urls: [], breach: { leaked: false, checkedAt: Date.now() } }];
	h.scores = new Map([["e", 1]]);
	render(dashboard());
	clickReviewButton(/Accept weak password risk .*Forum/);
	act(() => publish(h.entries.map((e) => ({ ...e, password: "replaced" }))));
	await act(async () =>
		clickReviewButton(/(Confirm acceptance|Accept weak password risk) .*Forum/),
	);
	expect(h.accept).not.toHaveBeenCalled();
	expect(h.entries[0]!.riskAccepted).toBeUndefined();
});
/** A login that is both breached and weak, in review, with its first write held until released. */
function twoRisksHeld() {
	h.category = "all";
	h.entries = [{ ...h.entries[0]!, urls: [], breach: { leaked: true, checkedAt: Date.now() } }];
	h.scores = new Map([["e", 1]]);
	render(dashboard());
	clickReviewButton("Review");
	const write = h.accept.getMockImplementation()!;
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	h.accept.mockImplementationOnce(async (decisions) => {
		await held;
		await write(decisions);
	});
	return release;
}
it("keeps both risks of a login accepted in quick succession", async () => {
	const release = twoRisksHeld();
	clickReviewButton(/Accept weak password risk/);
	await act(async () => clickReviewButton(/Confirm acceptance/));
	clickReviewButton(/Accept breach risk/);
	await act(async () => clickReviewButton(/Confirm acceptance/));
	await act(async () => release());
	expect(h.entries[0]!.riskAccepted?.kinds).toEqual(["breached", "weak"]);
	expect(screen.getAllByRole("button", { name: /Undo · Risk accepted/ })).toHaveLength(1);
});
it("doesn't accept a password that arrived while the acceptance waited its turn", async () => {
	const release = twoRisksHeld();
	clickReviewButton(/Accept weak password risk/);
	await act(async () => clickReviewButton(/Confirm acceptance/));
	clickReviewButton(/Accept breach risk/);
	await act(async () => clickReviewButton(/Confirm acceptance/));
	await act(async () => {
		publish(h.entries.map((e) => ({ ...e, password: "replaced" })));
		release();
	});
	expect(h.accept).toHaveBeenCalledOnce();
	expect(h.entries[0]!.riskAccepted).toBeUndefined();
});
it("undoes only the notice's own risk and keeps a later acceptance", async () => {
	h.category = "weak";
	h.entries = [{ ...h.entries[0]!, urls: [], breach: { leaked: true, checkedAt: Date.now() } }];
	h.scores = new Map([["e", 1]]);
	render(dashboard());
	clickReviewButton(/Accept weak password risk .*Forum/);
	await act(async () => clickReviewButton(/Confirm acceptance .*Forum/));
	// Accepted elsewhere, as the detail view or another window would.
	await act(() => h.accept([{ id: "e", password: "synthetic", kinds: ["breached", "weak"] }]));
	expect(h.entries[0]!.riskAccepted?.kinds).toEqual(["breached", "weak"]);
	await act(async () => clickReviewButton(/Undo · Risk accepted · Weak password/));
	expect(h.accept).toHaveBeenLastCalledWith([
		{ id: "e", password: "synthetic", kinds: ["breached"] },
	]);
	expect(h.entries[0]!.riskAccepted?.kinds).toEqual(["breached"]);
});
it("shows no HTTP acceptance, only a review of the address", () => {
	h.category = "http";
	render(dashboard());
	expect(screen.queryByRole("button", { name: /Accept HTTP risk/ })).toBeNull();
	clickReviewButton("Review");
	expect(screen.getByRole("button", { name: "Review address" })).toBeTruthy();
	expect(screen.queryByRole("button", { name: /Accept/ })).toBeNull();
});
it("counts fixed addresses as updated, and offers no Accepted count for websites", () => {
	h.category = "http";
	const view = render(dashboard());
	clickReviewButton("Review");
	h.entries = [{ ...h.entries[0]!, urls: ["https://forum.test:8000", "https://forum.test"] }];
	view.rerender(dashboard());
	const stat = (name: string) =>
		screen.queryByText(name, { selector: "dt" })?.nextElementSibling?.textContent;
	expect(stat("Updated")).toBe("2");
	expect(stat("Remaining")).toBe("0");
	expect(stat("Accepted")).toBeUndefined();
});
it("identifies and undoes the correct Skip on a login with two HTTP addresses", () => {
	h.category = "http";
	render(dashboard());
	clickReviewButton("Review");
	clickReviewButton("Skip");
	clickReviewButton("Skip");
	const region = screen.getByRole("complementary", { name: "Recent actions" });
	fireEvent.pointerEnter(region, { pointerType: "mouse" });
	expect(
		within(region).getByRole("button", { name: /Undo · Skipped · Forum · Website 3/ }),
	).toBeTruthy();
	clickReviewButton(/Undo · Skipped · Forum · Website 1/);
	expect(screen.getByRole("main").textContent).toContain("Website 1");
	expect(screen.getByRole("main").textContent).not.toContain("Website 3");
});
it("announces a notice through a live region that exists before it", () => {
	weakReview();
	const live = document.querySelector("[aria-live='polite'][aria-atomic]")!;
	expect(live.textContent).toBe("");
	clickReviewButton("Skip");
	expect(document.querySelector("[aria-live='polite'][aria-atomic]")).toBe(live);
	expect(live.textContent).toBe("Skipped · Aster");
});
it("pages three notices at a time and holds independent deadlines while a touch or keyboard is inside", () => {
	vi.useFakeTimers();
	try {
		weakReview();
		for (let i = 0; i < 5; i++) {
			clickReviewButton("Skip");
			act(() => vi.advanceTimersByTime(250));
		}
		const region = screen.getByRole("complementary", { name: "Recent actions" });
		const cards = () => within(region).getAllByRole("button", { name: /Undo · Skipped ·/ });
		expect(cards().length).toBeLessThanOrEqual(3);
		const toggle = within(region).getByRole("button", { name: /^Recent actions · \+2$/ });
		fireEvent.pointerDown(toggle, { pointerType: "touch" });
		fireEvent.click(toggle);
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(cards()).toHaveLength(3);
		act(() => vi.advanceTimersByTime(9000));
		expect(cards()).toHaveLength(3);
		fireEvent.click(toggle);
		expect(cards()).toHaveLength(2);
		const first = cards()[0]!;
		act(() => first.focus());
		fireEvent.click(first);
		expect(document.activeElement).not.toBe(document.body);
		fireEvent.keyDown(document.activeElement!, { key: "Escape" });
		fireEvent.pointerDown(document.body, { pointerType: "touch" });
		act(() => vi.advanceTimersByTime(7450));
		expect(screen.queryByRole("complementary")).toBeTruthy();
		act(() => vi.advanceTimersByTime(1000));
		expect(screen.queryByRole("complementary")).toBeNull();
	} finally {
		vi.useRealTimers();
	}
});
async function proposal(overrides: Partial<LoginEntry> = {}) {
	h.category = "weak";
	h.entries = [
		{
			...h.entries[0]!,
			id: "Aster",
			name: "Aster",
			partStampsAt: { wall: 1, counter: 1, node: "device" },
			...overrides,
		},
	];
	h.scores = new Map([["Aster", 1]]);
	const view = render(dashboard());
	clickReviewButton("Review");
	clickReviewButton("Change password");
	await act(async () => {});
	const proposed = screen.getByLabelText<HTMLInputElement>("New password");
	const current = screen.getByLabelText<HTMLInputElement>("Current password");
	return { view, proposed, current };
}
it("generates once, preserves manual changes and separate masks, and only copies the field requested", async () => {
	const { view, proposed, current } = await proposal();
	expect(h.generate).toHaveBeenCalledOnce();
	expect(proposed.type).toBe("password");
	expect(current.type).toBe("password");
	clickReviewButton("Show new password");
	expect(proposed.type).toBe("text");
	expect(current.type).toBe("password");
	fireEvent.change(proposed, { target: { value: "custom" } });
	view.rerender(dashboard());
	expect(proposed.value).toBe("custom");
	expect(h.generate).toHaveBeenCalledOnce();
	clickReviewButton("Copy current password");
	await act(async () => {});
	expect(h.copy).toHaveBeenCalledExactlyOnceWith(current.value);
	// A copy before saving could reach the site without ever reaching the vault.
	expect(screen.queryByRole("button", { name: "Copy new password" })).toBeNull();
	clickReviewButton("Generate password");
	await act(async () => {});
	expect(h.generate).toHaveBeenCalledTimes(2);
	expect(proposed.value).toBe("suggestion");
});
const websiteLink = () => screen.queryByRole<HTMLAnchorElement>("link", { name: "Open website" });
const updated = () => screen.getByTestId("updated").textContent;
async function save(value = "corrected") {
	fireEvent.change(screen.getByLabelText("New password"), { target: { value } });
	clickReviewButton("Save password");
	await act(async () => {});
}
it("saves before any website link exists and opens it as a plain link that never fills", async () => {
	await proposal();
	expect(websiteLink()).toBeNull();
	expect(screen.queryByRole("button", { name: "Open website" })).toBeNull();
	const write = h.update.getMockImplementation()!;
	h.update.mockImplementationOnce(async (...args) => {
		expect(websiteLink()).toBeNull();
		await write(...args);
	});
	await save();
	expect(h.update).toHaveBeenCalledOnce();
	expect(screen.getByRole("heading", { name: "Password saved" })).toBeTruthy();
	const link = websiteLink()!;
	expect(link.getAttribute("href")).toBe("https://forum.test/");
	link.addEventListener("click", (event) => event.preventDefault());
	fireEvent.click(link);
	expect(h.shell.launchLogin).not.toHaveBeenCalled();
	expect(screen.getByLabelText<HTMLInputElement>("Previous password").value).toBe("synthetic");
	expect(screen.getByLabelText<HTMLInputElement>("New password").value).toBe("corrected");
	expect(screen.getByLabelText<HTMLInputElement>("New password").readOnly).toBe(true);
	clickReviewButton("Copy previous password");
	clickReviewButton("Copy new password");
	await act(async () => {});
	expect(h.copy.mock.calls.map(([value]) => value)).toEqual(["synthetic", "corrected"]);
	expect(updated()).toBe("1");
	clickReviewButton("Done");
	expect(screen.queryByRole("heading", { name: "Password saved" })).toBeNull();
});
it("keeps every other field, drops the old acceptance, and passes the opened version", async () => {
	h.breach.mockResolvedValue({ count: 3, checkedAt: 7 } as unknown as BreachStatus);
	await proposal({
		notes: "keep me",
		riskAccepted: acceptRisks({ password: "synthetic" }, ["reused"], 1),
	});
	const entry = h.entries[0]!;
	await save();
	const [id, data, opened] = h.update.mock.calls[0]!;
	expect(id).toBe("Aster");
	expect(data).toMatchObject({
		type: "login",
		name: "Aster",
		username: "user",
		notes: "keep me",
		password: "corrected",
		breach: { count: 3, checkedAt: 7 },
	});
	expect(data).not.toHaveProperty("id");
	expect(data).not.toHaveProperty("riskAccepted");
	expect(opened).toEqual({ data: entry, hlc: entry.partStampsAt });
	expect(h.breach).toHaveBeenCalledExactlyOnceWith("corrected");
});
it("stores no breach result when checks are off", async () => {
	h.enabled = false;
	await proposal();
	await save();
	expect(h.breach).not.toHaveBeenCalled();
	expect(h.update.mock.calls[0]![1]).toMatchObject({ password: "corrected", breach: undefined });
});
it("keeps the typed password after a failed write, offers a retry and never credits or links", async () => {
	const { proposed } = await proposal();
	h.update.mockRejectedValueOnce(new Error("private-reason"));
	await save();
	expect(screen.getByRole("alert").textContent).toBe("Could not save the password. Try again.");
	expect(screen.getByRole("alert").textContent).not.toMatch(/private-reason|corrected/);
	expect(proposed.value).toBe("corrected");
	expect(websiteLink()).toBeNull();
	expect(updated()).toBe("0");
	expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save password" }).disabled).toBe(
		false,
	);
	clickReviewButton("Save password");
	await act(async () => {});
	expect(h.update).toHaveBeenCalledTimes(2);
	expect(screen.queryByRole("alert")).toBeNull();
	expect(websiteLink()).toBeTruthy();
	expect(updated()).toBe("1");
});
it("disables saving an empty or unchanged password", async () => {
	const { proposed, current } = await proposal();
	const button = () => screen.getByRole<HTMLButtonElement>("button", { name: "Save password" });
	fireEvent.change(proposed, { target: { value: "" } });
	expect(button().disabled).toBe(true);
	fireEvent.change(proposed, { target: { value: current.value } });
	expect(button().disabled).toBe(true);
	expect(h.update).not.toHaveBeenCalled();
});
it("doesn't credit a save another edit raced, and reports the sync conflict", async () => {
	await proposal();
	h.update.mockImplementationOnce(async () => {
		h.conflicts = new Map([["Aster", {}]]);
		publish(
			h.entries.map((e) => ({
				...e,
				password: "theirs",
				partStampsAt: { wall: 3, counter: 0, node: "other" },
			})),
		);
	});
	await save();
	expect(screen.getByText(/sync conflict/)).toBeTruthy();
	expect(updated()).toBe("0");
	expect(websiteLink()).toBeTruthy();
});
it("doesn't credit a login that was already in conflict", async () => {
	await proposal();
	h.conflicts = new Map([["Aster", {}]]);
	await save();
	expect(screen.getByText(/sync conflict/)).toBeTruthy();
	expect(updated()).toBe("0");
});
it("offers no sign-in link for HTTP, app URIs, or web addresses with credentials", async () => {
	h.entries[0]!.urls = ["http://router.test", "android://app", "https://user@web.test"];
	const { view } = await proposal();
	expect(screen.queryByRole("link", { name: "Open website" })).toBeNull();
	h.activeId = "second";
	view.rerender(dashboard());
	expect(screen.queryByLabelText("Current password")).toBeNull();
});
it("never reports a password saved into a login deleted meanwhile", async () => {
	await proposal();
	h.update.mockImplementationOnce(async () => publish([]));
	await save();
	expect(screen.getByRole("alert").textContent).toBe("This login changed or is unavailable.");
	expect(screen.queryByRole("heading", { name: "Password saved" })).toBeNull();
	expect(websiteLink()).toBeNull();
	expect(screen.getByLabelText<HTMLInputElement>("New password").value).toBe("corrected");
	expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save password" }).disabled).toBe(
		true,
	);
});
