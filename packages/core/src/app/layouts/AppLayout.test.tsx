/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import { AppHeader } from "./AppLayout";

vi.mock("../../hooks/useVault", () => ({ useVaultActions: () => ({ lock: async () => {} }) }));
vi.mock("../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({ activeId: null, vaults: [] }),
}));
vi.mock("../components/VaultChoiceList", () => ({ useOpenVaults: () => new Set() }));
vi.mock("../hooks/usePopOut", () => ({ usePopOut: () => ({ canPopOut: false }) }));
vi.mock("../screens/Settings/sync/sync-pages", () => ({
	useSyncPages: () => new Set(),
	useSyncPageTitles: () => ({}),
}));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(cleanup);

it("opens Vault Health on its dashboard after a category, keeping the list's search", async () => {
	const root = createRootRoute({ component: () => <AppHeader /> });
	const paths = ["/vault", "/vault/health", "/vault/$entryId"] as const;
	const router = createRouter({
		routeTree: root.addChildren(
			paths.map((path) => createRoute({ getParentRoute: () => root, path })),
		),
		history: createMemoryHistory({ initialEntries: ["/vault/e?category=weak&q=desk"] }),
	});
	const platform = { target: "extension", shell: { appName: "Bramble" } } as unknown as Platform;
	await act(async () => {
		render(
			<I18nProvider i18n={i18n}>
				<PlatformProvider platform={platform}>
					<RouterProvider router={router as never} />
				</PlatformProvider>
			</I18nProvider>,
		);
	});
	await act(async () => fireEvent.click(screen.getByRole("button", { name: "Vault Health" })));
	expect(router.state.location.href).toBe("/vault/health?q=desk");
});
