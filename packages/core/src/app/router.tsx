import {
	createMemoryHistory,
	createRootRouteWithContext,
	createRoute,
	createRouter,
	lazyRouteComponent,
	Outlet,
	redirect,
	type StaticDataRouteOption,
} from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import type { UseVault } from "../hooks/useVault";
import type { Hlc } from "../sync/hlc";
import { z } from "../zod";
import { RouteError } from "./ErrorBoundary";
import { AppLayout } from "./layouts/AppLayout";
import { VaultLayout } from "./layouts/VaultLayout";
import { AuthRoute } from "./routes/AuthRoute";
import { authSearchSchema } from "./routes/auth-search";
import { passkeyVerifySearchSchema } from "./routes/passkey-verify-search";
import { settingsSearchSchema } from "./screens/Settings/settings-search";
import { vaultSearchSchema } from "./screens/VaultHome/vault-search";

// Code-split the routes that aren't on the first-paint path (Settings pulls in
// backup/sync/import/restore; the entry forms pull in every field editor). The
// unlock screen, the app shell, and the vault list stay eager so opening the app
// needs no extra chunk fetch. Navigating to these shows the current view until
// the chunk resolves (TanStack Router's pending behavior), so no blank flash.
const SelectVaultRoute = lazyRouteComponent(
	() => import("./routes/SelectVaultRoute"),
	"SelectVaultRoute",
);
const CreateEntryRoute = lazyRouteComponent(
	() => import("./routes/CreateEntryRoute"),
	"CreateEntryRoute",
);
const EntryDetailRoute = lazyRouteComponent(
	() => import("./routes/EntryDetailRoute"),
	"EntryDetailRoute",
);
const EntryEditRoute = lazyRouteComponent(
	() => import("./routes/EntryEditRoute"),
	"EntryEditRoute",
);
const SettingsRoute = lazyRouteComponent(() => import("./routes/SettingsRoute"), "SettingsRoute");
const GeneratorRoute = lazyRouteComponent(
	() => import("./routes/GeneratorRoute"),
	"GeneratorRoute",
);
const PasskeyVerifyRoute = lazyRouteComponent(
	() => import("./routes/PasskeyVerifyRoute"),
	"PasskeyVerifyRoute",
);
// Two-pane widths only, so it waits for its chunk like the entry screens.
const VaultOverviewRoute = lazyRouteComponent(
	() => import("./routes/VaultOverviewRoute"),
	"VaultOverviewRoute",
);
const TotpSetupRoute = lazyRouteComponent(
	() => import("./routes/TotpSetupRoute"),
	"TotpSetupRoute",
);

// Slice of vault state route guards read; injected via RouterProvider context.
// Stays `undefined` until React fills it, so guards treat missing vault as
// "not ready, don't decide".
type VaultGuard = Pick<UseVault, "isLocked" | "ready" | "entries" | "unlockedWithRecoveryCode"> &
	Partial<Pick<UseVault, "lockedAway">>;

// Registry slice for the launch-time picker decision: how many vaults exist and whether
// one is chosen. Undefined until React injects it, like the vault slice.
interface RegistryGuard {
	ready: boolean;
	count: number;
	hasActive: boolean;
	activeId?: string;
}

/** Router context: guard slices, undefined until React injects them. */
interface RouterContext {
	vault: VaultGuard | undefined;
	registry: RegistryGuard | undefined;
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
	component: () => <Outlet />,
});

const authRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/",
	validateSearch: authSearchSchema,
	// WARNING: intentionally NOT gated on `ready`. Adding a ready gate here
	// "for symmetry" with _app reintroduces a redirect loop.
	beforeLoad: ({ context, search }) => {
		if (context.vault && !context.vault.isLocked) {
			// A recovery-code unlock usually means a forgotten password: land on changing it.
			if (context.vault.unlockedWithRecoveryCode) {
				throw redirect({
					to: "/settings",
					search: { tab: "security", highlight: "master-password" },
				});
			}
			// Back to the screen the lock left, unless another vault opened (e.g. one just created).
			if (search.redirect && search.vault === (context.registry?.activeId ?? undefined)) {
				throw redirect({ href: search.redirect });
			}
			throw redirect({ to: "/vault" });
		}
		// Several vaults and none chosen yet: pick one first.
		if (context.registry?.ready && context.registry.count > 1 && !context.registry.hasActive) {
			throw redirect({ to: "/select" });
		}
	},
	component: AuthRoute,
});

const selectVaultRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/select",
	// Show the picker only when several vaults exist and none is chosen; otherwise the unlock
	// screen (or the vault, if already unlocked). Exact complement of authRoute, so no loop.
	beforeLoad: ({ context }) => {
		if (context.vault && !context.vault.isLocked) throw redirect({ to: "/vault" });
		if (context.registry?.ready && (context.registry.count <= 1 || context.registry.hasActive)) {
			throw redirect({ to: "/" });
		}
	},
	component: SelectVaultRoute,
});

const appLayoutRoute = createRoute({
	getParentRoute: () => rootRoute,
	id: "_app",
	// Guard for all authed routes: bounce to the unlock screen when locked. A lock opens the list
	// on unlock, except one from leaving the app (mobile), which remembers the screen so the
	// unlock returns to it. Gated on `ready` to avoid redirecting a popped-out window
	// pre-hydration.
	beforeLoad: ({ context, location, matches }) => {
		if (context.vault?.ready && context.vault.isLocked) {
			if (isOneShot(matches) || !context.vault.lockedAway) throw redirect({ to: "/" });
			throw redirect({
				to: "/",
				search: { redirect: location.href, vault: context.registry?.activeId ?? undefined },
			});
		}
	},
	component: AppLayout,
});

// The vault's screens hang off the list: VaultLayout shows them in turn, or the list beside the
// open one at two-pane widths, where the list stays mounted while they change.
const vaultRoute = createRoute({
	getParentRoute: () => appLayoutRoute,
	path: "/vault",
	// Search/filter/sort live in the route so they survive navigating to a detail
	// view and back. Zod-validated (all fields optional); VaultHomeRoute merges in
	// the defaults for any absent/dropped param. Inherited by the entry routes below.
	validateSearch: vaultSearchSchema,
	component: VaultLayout,
});

// The list alone, or the overview beside it at two-pane widths.
const vaultIndexRoute = createRoute({
	getParentRoute: () => vaultRoute,
	path: "/",
	component: VaultOverviewRoute,
});

const healthRoute = createRoute({
	getParentRoute: () => vaultRoute,
	path: "health",
	staticData: { back: { to: "/vault" } },
	validateSearch: z.object({
		category: z
			.enum(["all", "breached", "reused", "weak", "http", "accepted"])
			.optional()
			.catch(undefined),
	}),
	component: lazyRouteComponent(() => import("./routes/VaultHealthRoute"), "VaultHealthRoute"),
});

const createEntryRoute = createRoute({
	getParentRoute: () => vaultRoute,
	path: "new/$type",
	staticData: { back: { to: "/vault" } },
	component: CreateEntryRoute,
});

// Static, so it out-ranks /vault/$entryId rather than being read as an entry id.
const totpSetupRoute = createRoute({
	getParentRoute: () => vaultRoute,
	path: "totp-setup",
	staticData: { back: { to: "/vault" } },
	component: TotpSetupRoute,
});

const entryDetailRoute = createRoute({
	getParentRoute: () => vaultRoute,
	path: "$entryId",
	staticData: { back: { to: "/vault" } },
	// Bail to the vault list on a stale id. Gated on `ready` so a detached
	// window doesn't bounce before `entries` has hydrated.
	beforeLoad: ({ context, params }) => {
		if (context.vault?.ready && !context.vault.entries.find((e) => e.id === params.entryId)) {
			throw redirect({ to: "/vault" });
		}
	},
	component: EntryDetailRoute,
});

const entryEditRoute = createRoute({
	getParentRoute: () => vaultRoute,
	path: "$entryId/edit",
	staticData: { back: { to: "/vault/$entryId", paramKeys: ["entryId"] } },
	beforeLoad: ({ context, params }) => {
		if (context.vault?.ready && !context.vault.entries.find((e) => e.id === params.entryId)) {
			throw redirect({ to: "/vault" });
		}
	},
	component: EntryEditRoute,
});

const settingsRoute = createRoute({
	getParentRoute: () => appLayoutRoute,
	path: "/settings",
	// Active tab in search params so it survives navigation + popup close/reopen.
	validateSearch: settingsSearchSchema,
	staticData: { back: { to: "/vault" } },
	component: SettingsRoute,
});

const generatorRoute = createRoute({
	getParentRoute: () => appLayoutRoute,
	path: "/generator",
	staticData: { back: { to: "/vault" } },
	component: GeneratorRoute,
});

// The extension's passkey provider opens this in a detached window to confirm it's you.
const passkeyVerifyRoute = createRoute({
	getParentRoute: () => appLayoutRoute,
	path: "/passkey-verify",
	staticData: { persistRoute: false },
	validateSearch: passkeyVerifySearchSchema,
	component: PasskeyVerifyRoute,
});

const routeTree = rootRoute.addChildren([
	authRoute,
	selectVaultRoute,
	appLayoutRoute.addChildren([
		vaultRoute.addChildren([
			vaultIndexRoute,
			healthRoute,
			createEntryRoute,
			totpSetupRoute,
			entryDetailRoute,
			entryEditRoute,
		]),
		settingsRoute,
		generatorRoute,
		passkeyVerifyRoute,
	]),
]);

// Shown only when a lazy route's chunk stays pending past defaultPendingMs (1s);
// local chunks resolve in ms, so in practice this never renders — it's the
// graceful fallback for a genuinely slow load rather than blanking the app.
function RoutePending() {
	return (
		<div className="flex-1 min-h-0 flex items-center justify-center">
			<Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
		</div>
	);
}

/**
 * Build a fresh memory-history router. `initialPath` seeds the route so a
 * popped-out window resumes where the user left (default "/").
 */
export function createAppRouter(initialPath = "/") {
	return createRouter({
		routeTree,
		history: createMemoryHistory({ initialEntries: [initialPath] }),
		context: { vault: undefined, registry: undefined },
		defaultPendingComponent: RoutePending,
		defaultErrorComponent: RouteError,
		// Named scrollers keep the router from carrying offsets between screens with the same DOM path.
		scrollRestoration: ({ location }) =>
			location.pathname === "/vault" || location.pathname === "/vault/health",
	});
}

export type AppRouter = ReturnType<typeof createAppRouter>;

/** The href a later view should reopen on: null for the unlock screen and one-shot routes. */
export function persistableHref(router: AppRouter): string | null {
	const { location } = router.state;
	if (!location.href || location.pathname === "/") return null;
	// Not state.matches: App persists at mount, before the first load fills it (#187).
	if (isOneShot(router.matchRoutes(location))) return null;
	return location.href;
}

/** A one-shot window's route (the passkey confirm), which nothing may reopen. */
function isOneShot(matches: readonly { staticData?: StaticDataRouteOption }[]): boolean {
	return matches.some((m) => m.staticData?.persistRoute === false);
}

declare module "@tanstack/react-router" {
	interface Register {
		router: AppRouter;
	}

	interface HistoryState {
		fromHealth?: boolean;
		website?: { index: number; stamp: Hlc };
	}

	// Fallback target for the header Back button when there's no history to pop
	// (e.g. a popped-out window booted onto a deep route). `paramKeys` lists the
	// path params `to` needs, resolved in AppLayout from the current params.
	interface StaticDataRouteOption {
		back?: { to: string; paramKeys?: readonly string[] };
		/** False for a one-shot window's route, which a later view must never reopen on. */
		persistRoute?: false;
	}
}
