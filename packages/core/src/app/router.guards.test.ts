// @vitest-environment jsdom
// Needs a DOM: with `document` undefined the router takes its server load path,
// which parks a redirect on an internal result object instead of following it,
// leaving state.matches empty and every assertion below trivially true.
import { describe, expect, it } from "vitest";
import type { Entry } from "../hooks/useVault";
import { createAppRouter } from "./router";

// Guards are pure functions of injected context; a headless load() follows the
// redirect chain, so the committed pathname is the guard's decision.
type VaultSlice = {
	isLocked: boolean;
	ready: boolean;
	entries: Entry[];
	unlockedWithRecoveryCode?: boolean;
	lockedAway?: boolean;
};
type RegistrySlice = { ready: boolean; count: number; hasActive: boolean; activeId?: string };

const login = (id: string): Entry => ({
	id,
	type: "login",
	name: id,
	urls: [],
	username: "",
	password: "",
});

async function load(initialPath: string, vault?: VaultSlice, registry?: RegistrySlice) {
	const router = createAppRouter(initialPath);
	router.update({
		context: { vault: vault && { unlockedWithRecoveryCode: false, ...vault }, registry },
	});
	await router.load();
	return router;
}

async function destination(
	initialPath: string,
	vault?: VaultSlice,
	registry?: RegistrySlice,
): Promise<string> {
	return (await load(initialPath, vault, registry)).state.location.pathname;
}

describe("route guards", () => {
	it("opens the static health route only for an unlocked vault, preserving category and sidebar search", async () => {
		const path = "/vault/health?category=http&q=desk";
		const router = await load(path, { isLocked: false, ready: true, entries: [] });
		expect(router.state.location.pathname).toBe("/vault/health");
		expect(router.state.location.search).toMatchObject({ category: "http", q: "desk" });
		expect(await destination(path, { isLocked: true, ready: true, entries: [] })).toBe("/");
	});

	it("redirects an unlocked vault off the auth screen (the unlock transition)", async () => {
		expect(await destination("/", { isLocked: false, ready: true, entries: [] })).toBe("/vault");
	});

	it("keeps a locked vault on the auth screen", async () => {
		expect(await destination("/", { isLocked: true, ready: true, entries: [] })).toBe("/");
	});

	it("bounces a deep route to auth on a lock-while-mounted (parent _app guard wins, not /vault)", async () => {
		expect(await destination("/vault/abc", { isLocked: true, ready: true, entries: [] })).toBe("/");
	});

	it("does NOT bounce a detached deep-link during hydration (ready=false)", async () => {
		expect(await destination("/vault/abc", { isLocked: true, ready: false, entries: [] })).toBe(
			"/vault/abc",
		);
	});

	it("restores a detached deep-link once hydrated with the entry present", async () => {
		expect(
			await destination("/vault/abc", { isLocked: false, ready: true, entries: [login("abc")] }),
		).toBe("/vault/abc");
	});

	it("redirects a stale/deleted entry id to the vault list", async () => {
		expect(await destination("/vault/abc", { isLocked: false, ready: true, entries: [] })).toBe(
			"/vault",
		);
	});

	it("lands a recovery-code unlock on the master password in Settings", async () => {
		const router = await load("/", {
			isLocked: false,
			ready: true,
			entries: [],
			unlockedWithRecoveryCode: true,
		});
		expect(router.state.location.pathname).toBe("/settings");
		expect(router.state.location.search).toEqual({
			tab: "security",
			highlight: "master-password",
		});
	});

	it("opens the generator on an unlocked vault and keeps it behind the lock (#162)", async () => {
		expect(await destination("/generator", { isLocked: false, ready: true, entries: [] })).toBe(
			"/generator",
		);
		expect(await destination("/generator", { isLocked: true, ready: true, entries: [] })).toBe("/");
	});

	it("makes no guard decision before context is injected (first-paint placeholder)", async () => {
		// undefined-vault placeholder: guards must skip, not crash or redirect.
		expect(await destination("/")).toBe("/");
	});
});

// Leaving the app locks it (mobile's default "Immediately" fires on every trip to another app);
// unlocking should land back on the screen that trip interrupted.
describe("unlock after leaving the app returns to the interrupted screen", () => {
	const open: VaultSlice = { isLocked: false, ready: true, entries: [login("abc")] };

	const active = (activeId: string): RegistrySlice => ({
		ready: true,
		count: 2,
		hasActive: true,
		activeId,
	});

	async function lockThenUnlock(
		path: string,
		unlocked: VaultSlice = open,
		vaults: { locked?: RegistrySlice; unlocked?: RegistrySlice } = {},
		lockedAway = true,
	) {
		const router = await load(path, open, vaults.locked);
		const set = async (vault: VaultSlice, registry?: RegistrySlice) => {
			router.update({
				context: { vault: { unlockedWithRecoveryCode: false, ...vault }, registry },
			});
			await router.invalidate();
		};
		await set({ ...open, isLocked: true, lockedAway }, vaults.locked);
		const locked = router.state.location.pathname;
		await set(unlocked, vaults.unlocked ?? vaults.locked);
		return { router, locked };
	}

	it("returns to Settings on the same tab", async () => {
		const { router, locked } = await lockThenUnlock("/settings?tab=sync");
		expect(locked).toBe("/");
		expect(router.state.location.pathname).toBe("/settings");
		expect(router.state.location.search).toMatchObject({ tab: "sync" });
	});

	// Any other lock (the Lock button, an idle timeout, the screen locking) starts over on the list.
	it("opens the list after any other lock, not the screen it left", async () => {
		const { router, locked } = await lockThenUnlock("/settings?tab=sync", open, {}, false);
		expect(locked).toBe("/");
		expect(router.state.location.search).not.toHaveProperty("redirect");
		expect(router.state.location.pathname).toBe("/vault");
	});

	it("drops the list's search after any other lock", async () => {
		const { router } = await lockThenUnlock("/vault?q=bank", open, {}, false);
		expect(router.state.location.pathname).toBe("/vault");
		expect(router.state.location.search).not.toHaveProperty("q");
	});

	it("leaves an open entry after any other lock", async () => {
		const { router } = await lockThenUnlock("/vault/abc", open, {}, false);
		expect(router.state.location.pathname).toBe("/vault");
	});

	it("returns there when the same vault unlocks", async () => {
		const { router } = await lockThenUnlock("/settings?tab=sync", open, { locked: active("a") });
		expect(router.state.location.pathname).toBe("/settings");
	});

	// "Create another vault" on the unlock screen opens the new vault without the picker.
	it("opens a different vault on its list, not the screen the lock left", async () => {
		const { router } = await lockThenUnlock("/settings?tab=sync", open, {
			locked: active("a"),
			unlocked: active("b"),
		});
		expect(router.state.location.pathname).toBe("/vault");
	});

	it("returns to an open entry", async () => {
		const { router } = await lockThenUnlock("/vault/abc");
		expect(router.state.location.pathname).toBe("/vault/abc");
	});

	it("falls back to the list when the entry is gone after unlock", async () => {
		const { router } = await lockThenUnlock("/vault/abc", { ...open, entries: [] });
		expect(router.state.location.pathname).toBe("/vault");
	});

	it("never returns to the passkey confirm, a one-shot window (#187)", async () => {
		const { router } = await lockThenUnlock("/passkey-verify?id=req-1&rp=github.com");
		expect(router.state.location.pathname).toBe("/vault");
	});

	it("still lands a recovery-code unlock on the master password", async () => {
		const { router } = await lockThenUnlock("/generator", {
			...open,
			unlockedWithRecoveryCode: true,
		});
		expect(router.state.location.pathname).toBe("/settings");
		expect(router.state.location.search).toMatchObject({ tab: "security" });
	});

	it("returns to the list with its search", async () => {
		const { router } = await lockThenUnlock("/vault?q=bank");
		expect(router.state.location.pathname).toBe("/vault");
		expect(router.state.location.search).toMatchObject({ q: "bank" });
	});

	it("ignores a return path that isn't an in-app one", async () => {
		expect(await destination("/?redirect=%2F%2Fevil.example", open)).toBe("/vault");
		expect(await destination("/?redirect=https%3A%2F%2Fevil.example", open)).toBe("/vault");
	});
});

// The destination picker for an OS-handed 2FA key. It sits under /vault next to the
// $entryId route, and it is reached while the vault is still locked far more often than
// any other route (an app launched from another app with "Immediately" auto-lock).
describe("totp setup route", () => {
	it("is matched as a static path, not read as an entry id", async () => {
		expect(
			await destination("/vault/totp-setup", { isLocked: false, ready: true, entries: [] }),
		).toBe("/vault/totp-setup");
	});

	// The parked key is what survives this trip; the route is re-entered after unlock.
	it("bounces to the unlock screen when the vault is locked", async () => {
		expect(
			await destination("/vault/totp-setup", { isLocked: true, ready: true, entries: [] }),
		).toBe("/");
	});

	it("does not bounce during hydration (ready=false)", async () => {
		expect(
			await destination("/vault/totp-setup", { isLocked: true, ready: false, entries: [] }),
		).toBe("/vault/totp-setup");
	});
});

// The launch-time chooser: several vaults + none selected -> /select; else the unlock
// screen. authRoute and selectVaultRoute redirects are exact complements (no loop).
describe("vault picker guards", () => {
	const locked: VaultSlice = { isLocked: true, ready: true, entries: [] };
	const reg = (count: number, hasActive: boolean): RegistrySlice => ({
		ready: true,
		count,
		hasActive,
	});

	it("sends a multi-vault launch with no selection to the picker", async () => {
		expect(await destination("/", locked, reg(2, false))).toBe("/select");
	});

	it("keeps a single vault on the unlock screen (no picker)", async () => {
		expect(await destination("/", locked, reg(1, false))).toBe("/");
	});

	it("shows the unlock screen once a vault is chosen", async () => {
		expect(await destination("/", locked, reg(2, true))).toBe("/");
	});

	it("renders the picker at /select for a multi-vault launch", async () => {
		expect(await destination("/select", locked, reg(2, false))).toBe("/select");
	});

	it("redirects /select back to unlock once a vault is chosen", async () => {
		expect(await destination("/select", locked, reg(2, true))).toBe("/");
	});

	it("redirects /select back to unlock with only one vault", async () => {
		expect(await destination("/select", locked, reg(1, false))).toBe("/");
	});

	it("an unlocked vault skips the picker and goes to the vault", async () => {
		expect(
			await destination("/select", { isLocked: false, ready: true, entries: [] }, reg(2, false)),
		).toBe("/vault");
	});
});

// Back button prefers history.back(), falling back to staticData.back when canGoBack() is false.
describe("back-button history premise", () => {
	it("a window booted straight onto a deep route has no history (→ uses the fallback target)", async () => {
		const router = createAppRouter("/vault/abc/edit");
		router.update({
			context: {
				vault: {
					isLocked: false,
					ready: true,
					entries: [login("abc")],
					unlockedWithRecoveryCode: false,
				},
				registry: undefined,
			},
		});
		await router.load();
		expect(router.history.canGoBack()).toBe(false);
	});

	it("opening a deep route in-app builds history (→ goes back where it came from)", async () => {
		const router = createAppRouter("/vault");
		router.update({
			context: {
				vault: {
					isLocked: false,
					ready: true,
					entries: [login("abc")],
					unlockedWithRecoveryCode: false,
				},
				registry: undefined,
			},
		});
		await router.load();
		expect(router.history.canGoBack()).toBe(false);
		await router.navigate({ to: "/vault/$entryId/edit", params: { entryId: "abc" } });
		expect(router.history.canGoBack()).toBe(true);
	});
});
