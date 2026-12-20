/** @vitest-environment happy-dom */
import { cleanup, render } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EntryEditRoute } from "./EntryEditRoute";

// The route's part of "an edit-form save supersedes the version it opened": it captures the
// version once, carries it through a pop-out, and hands it to the save. The form is stubbed.

interface FormProps {
	onSave: (data: unknown) => Promise<void>;
	onBack: () => void;
	draftValues?: unknown;
	focusWebsite?: number;
	registerDraft?: (getter: (() => unknown) | null) => void;
}

const h = vi.hoisted(() => ({
	entries: [] as unknown[],
	openVersion: vi.fn(),
	dispatch: vi.fn(),
	updateEntry: vi.fn(async (..._args: unknown[]) => {}),
	initialDraft: undefined as unknown,
	draftGetter: null as null | (() => unknown),
	form: null as null | FormProps,
	back: vi.fn(),
	navigate: vi.fn(),
	website: undefined as unknown,
}));

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => h.navigate,
	useLocation: () => h.website,
	useParams: () => ({ entryId: "e" }),
}));
vi.mock("../../hooks/useVault", () => ({
	useVault: () => ({
		entries: h.entries,
		updateEntry: h.updateEntry,
		openVersion: h.openVersion,
		conflicts: new Map(),
	}),
}));
vi.mock("../hooks/useVaultHealth", () => ({
	useVaultHealth: () => ({ dispatch: h.dispatch, paused: new Map([["weak", {}]]) }),
}));
vi.mock("../../hooks/usePrefs", () => ({ usePrefs: () => ({ prefs: {} }) }));
vi.mock("../hooks/usePopOut", () => ({
	usePopOut: () => ({
		registerDraftGetter: (getter: (() => unknown) | null) => {
			h.draftGetter = getter;
		},
		takeInitialDraft: () => h.initialDraft,
	}),
}));
vi.mock("../hooks/useRouteBack", () => ({ useRouteBack: () => h.back }));
vi.mock("../entry-modes", () => ({
	getEntryMode: (type: string) =>
		type === "wifi" ? { label: "Item", readOnly: true } : { label: "Login" },
}));
vi.mock("../screens/CreateEntry/EntryForm", () => ({
	EntryForm: (props: FormProps) => {
		h.form = props;
		useEffect(() => {
			props.registerDraft?.(() => ({ name: "typed" }));
			return () => props.registerDraft?.(null);
		}, [props.registerDraft]);
		return null;
	},
}));

const login = (password: string) => ({
	id: "e",
	type: "login",
	name: "A",
	urls: [],
	username: "u",
	password,
});
const version = (wall: number, password: string) => ({
	hlc: { wall, counter: 0, node: "laptop" },
	vv: { laptop: { wall, counter: 0, node: "laptop" } },
	data: login(password),
});

afterEach(cleanup);
beforeEach(() => {
	vi.clearAllMocks();
	h.website = undefined;
	h.initialDraft = undefined;
	h.draftGetter = null;
});

it("credits a paused review only after an edited password is verified in the saved revision", async () => {
	const opened = version(1000, "original");
	h.entries = [opened.data];
	h.openVersion.mockReturnValue(opened);
	render(<EntryEditRoute />);
	await h.form!.onSave({ ...login("original"), name: "renamed" });
	await h.form!.onSave(login("not published"));
	expect(h.dispatch).not.toHaveBeenCalled();
	h.updateEntry.mockImplementationOnce(async () => {
		h.openVersion.mockReturnValue(version(2000, "changed"));
	});
	await h.form!.onSave(login("changed"));
	expect(h.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "password-saved", id: "e" });
});
it("saving passes the version the form opened, even after another one is displayed", async () => {
	const opened = version(1000, "p");
	h.entries = [login("p")];
	h.openVersion.mockReturnValue(opened);
	const { rerender } = render(<EntryEditRoute />);
	h.entries = [login("theirs")];
	h.openVersion.mockReturnValue(version(2000, "theirs"));
	rerender(<EntryEditRoute />);
	await h.form!.onSave(login("mine"));
	expect(h.updateEntry).toHaveBeenCalledWith(
		"e",
		expect.objectContaining({ password: "mine" }),
		opened,
	);
	expect(h.draftGetter!()).toEqual({ values: { name: "typed" }, opened });
});

it("a popped-out form keeps the version the original window opened", async () => {
	const original = version(1000, "p");
	h.entries = [login("theirs")];
	h.openVersion.mockReturnValue(version(2000, "theirs"));
	h.initialDraft = { values: { name: "typed" }, opened: original };
	render(<EntryEditRoute />);
	expect(h.form!.draftValues).toEqual({ name: "typed" });
	await h.form!.onSave(login("mine"));
	expect(h.updateEntry).toHaveBeenCalledWith("e", expect.anything(), original);
});

// A restored popup route can render before the vault's entries load.
it("a form that mounts before the entries load records the version it then opens", async () => {
	const opened = version(1000, "p");
	h.entries = [];
	h.openVersion.mockReturnValue(undefined);
	const { rerender } = render(<EntryEditRoute />);
	h.entries = [login("p")];
	h.openVersion.mockReturnValue(opened);
	rerender(<EntryEditRoute />);
	await h.form!.onSave(login("mine"));
	expect(h.updateEntry).toHaveBeenCalledWith("e", expect.anything(), opened);
});

// The form edits its own fields only; everything else the opened version holds (archived state,
// a field a newer build added) stays, and a field the form cleared stays cleared.
it("saving keeps what the form doesn't edit, and what it cleared stays cleared", async () => {
	const opened = version(1000, "p");
	const data = { ...opened.data, notes: "old", archivedAt: 5, futureField: { x: 1 } };
	h.entries = [data];
	h.openVersion.mockReturnValue({ ...opened, data });
	render(<EntryEditRoute />);
	await h.form!.onSave({ ...login("mine"), notes: undefined });
	const saved = h.updateEntry.mock.calls[0]?.[1] as Record<string, unknown>;
	expect(saved).toMatchObject({ password: "mine", archivedAt: 5, futureField: { x: 1 } });
	expect(saved.notes).toBeUndefined();
});

// The non-login save path: an SSH key's hosts survive an edit by a build that doesn't know them.
it("an edit keeps a field this build doesn't know on an SSH key", async () => {
	const data = {
		id: "e",
		type: "ssh-key",
		name: "Deploy",
		publicKey: "ssh-ed25519 AAAA",
		privateKey: "k",
		hosts: ["github.com"],
	};
	h.entries = [data];
	h.openVersion.mockReturnValue({ ...version(1000, "p"), data });
	render(<EntryEditRoute />);
	const { id: _id, hosts: _hosts, ...known } = data;
	await h.form!.onSave({ ...known, name: "Deploy key" });
	const saved = h.updateEntry.mock.calls[0]?.[1] as Record<string, unknown>;
	expect(saved).toMatchObject({ name: "Deploy key", hosts: ["github.com"] });
});

// #150: pushing the detail after a save left the form in history, so back from the detail
// reopened it. Cancel and Save leave the way the header's back does.
// Turned back on, the old password's result would show against the new one.
it("a changed password drops the old password's breach result while checks are off", async () => {
	const breach = { leaked: true, checkedAt: 1 };
	const opened = version(1000, "p");
	const data = { ...opened.data, breach };
	h.entries = [data];
	h.openVersion.mockReturnValue({ ...opened, data });
	render(<EntryEditRoute />);
	await h.form!.onSave(login("p"));
	expect(h.updateEntry.mock.calls[0]?.[1]).toMatchObject({ breach });
	await h.form!.onSave(login("mine"));
	const saved = h.updateEntry.mock.calls[1]?.[1] as Record<string, unknown>;
	expect(saved.breach).toBeUndefined();
});

// The fingerprint already voids it; this keeps a stale one from riding along forever.
it("a changed password drops the old password's accepted risks; an unchanged one keeps them", async () => {
	const riskAccepted = { kinds: ["weak"], fingerprint: "f", at: 1 };
	const opened = version(1000, "p");
	const data = { ...opened.data, riskAccepted };
	h.entries = [data];
	h.openVersion.mockReturnValue({ ...opened, data });
	render(<EntryEditRoute />);
	await h.form!.onSave({ ...login("p"), username: "renamed" });
	expect(h.updateEntry.mock.calls[0]?.[1]).toMatchObject({ riskAccepted });
	await h.form!.onSave(login("mine"));
	const saved = h.updateEntry.mock.calls[1]?.[1] as Record<string, unknown>;
	expect(saved).not.toHaveProperty("riskAccepted");
});

it("cancel and save leave through the route's back, not a fresh push", () => {
	h.entries = [login("p")];
	render(<EntryEditRoute />);
	expect(h.form!.onBack).toBe(h.back);
});

// Editing an entry a newer Bramble made would rewrite it as something this build understands.
it("editing an entry of a type this build doesn't know goes back to its detail", () => {
	h.form = null;
	h.entries = [{ id: "e", type: "wifi", name: "Home" }];
	h.openVersion.mockReturnValue(undefined);
	render(<EntryEditRoute />);
	expect(h.form).toBeNull();
	expect(h.navigate).toHaveBeenCalledWith({
		to: "/vault/$entryId",
		params: { entryId: "e" },
		replace: true,
	});
});

it("an edit keeps a subfield a newer build added to an identity's address", async () => {
	const data = {
		id: "e",
		type: "identity",
		name: "Personal",
		address: { city: "Toronto", district: "Old Toronto" },
	};
	h.entries = [data];
	h.openVersion.mockReturnValue({ ...version(1000, "p"), data });
	render(<EntryEditRoute />);
	await h.form!.onSave({
		type: "identity",
		name: "Personal",
		address: { city: "Ottawa", street: undefined },
	});
	const saved = h.updateEntry.mock.calls.at(-1)?.[1] as Record<string, unknown>;
	expect(saved.address).toEqual({ city: "Ottawa", district: "Old Toronto" });
});

it.each([
	[1, 1, 1],
	[2, 1, undefined],
	[1, -1, undefined],
	[1, 0, undefined],
	[1, 2, undefined],
])("focuses only the HTTP address for this entry revision (%s:%s)", (wall, index, focus) => {
	const entry = { ...login("p"), urls: ["https://example.com", "http://router.test"] };
	h.entries = [entry];
	h.openVersion.mockReturnValue({ ...version(1, "p"), data: entry });
	h.website = { index, stamp: version(wall!, "p").hlc };
	render(<EntryEditRoute />);
	expect(h.form!.focusWebsite).toBe(focus);
});
