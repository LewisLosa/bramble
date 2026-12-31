import { useLingui } from "@lingui/react/macro";
import { Outlet, useMatches, useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { Dices, ExternalLink, Lock, Settings as SettingsIcon, ShieldCheck } from "lucide-react";
import { usePlatform } from "../../context/PlatformContext";
import { useVaultActions } from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { parseVaultColor } from "../../vault/vault-colors";
import { BrambleGlyph } from "../components/BrambleGlyph";
import { PasskeySavedToast } from "../components/PasskeySavedToast";
import { BackButton } from "../components/ui/back-button";
import { Button } from "../components/ui/button";
import { useOpenVaults } from "../components/VaultChoiceList";
import { VaultSwitcher } from "../components/VaultSwitcher";
import { leaveVault } from "../entry-save";
import { CardSlotProvider } from "../hooks/useCardSlot";
import { useOldFormBackupCreds } from "../hooks/useOldFormBackupCreds";
import { usePopOut } from "../hooks/usePopOut";
import { useRouteBack } from "../hooks/useRouteBack";
import { useTwoPane } from "../hooks/useTwoPane";
import { VaultHealthProvider } from "../hooks/useVaultHealth";
import { useVaultIdentitySync } from "../hooks/useVaultName";
import { useTitleWithKeys, useVaultShortcuts } from "../hooks/useVaultShortcuts";
import type { SyncPage } from "../screens/Settings/settings-search";
import { useSyncPages, useSyncPageTitles } from "../screens/Settings/sync/sync-pages";
import { HealthNotices } from "../screens/VaultHealth/HealthNotices";

/**
 * The app's header: the vault's ring and name (its switcher), or a screen's own title beside the
 * ring (Settings), then pop-out, generator, lock and settings. `withBack` off where a back button
 * would lead nowhere new: over the list in two-pane mode.
 */
export function AppHeader({ withBack = true }: { withBack?: boolean }) {
	const navigate = useNavigate();
	const { lock } = useVaultActions();
	const titleWithKeys = useTitleWithKeys();
	const { popOut, canPopOut } = usePopOut();
	const { shell } = usePlatform();
	const { t } = useLingui();
	const lockLabel = useOpenVaults().size > 1 ? t`Lock all vaults` : t`Lock vault`;

	// The open vault's colour on the ring; its name, beside it, is the vault switcher.
	const { activeId, vaults } = useVaultRegistry();
	const active = vaults.find((v) => v.id === activeId);
	const hasVault = active !== undefined;
	const vaultColor = parseVaultColor(active?.color);

	const routeBack = useRouteBack();
	const router = useRouter();
	const path = useMatches().at(-1)?.fullPath;
	const healthOpen = path === "/vault/health";
	// A page of the Sync tab is named in the header, and back returns to the tab's list: through
	// history when the list opened it, else straight there (a pop-out window booted onto the page).
	const { page } = useSearch({ strict: false }) as { page?: SyncPage };
	const syncPages = useSyncPages();
	const pageTitles = useSyncPageTitles();
	const syncPage = path === "/settings" && page && syncPages.has(page) ? page : undefined;
	const title = path === "/settings" ? (syncPage ? pageTitles[syncPage] : t`Settings`) : null;
	const onBack = syncPage
		? () => {
				if (router.history.canGoBack()) router.history.back();
				else void navigate({ to: "/settings", search: { tab: "sync" }, replace: true });
			}
		: routeBack;

	return (
		<header className="shrink-0 bg-background z-40">
			<div className="max-w-5xl mx-auto px-3 pt-2.5 pb-1">
				{/* The vault's name keeps 9rem, which grows with the text: with less, the buttons
				    take a row of their own. */}
				<div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-2">
					<div
						className={
							healthOpen && withBack
								? "flex flex-1 items-center gap-1 min-w-0 text-large:min-w-full"
								: "flex flex-1 items-center gap-1 min-w-[min(100%,9rem)]"
						}
					>
						{withBack && onBack && <BackButton onClick={onBack} />}
						<Button
							variant="link"
							size="none"
							onClick={() => navigate({ to: "/vault" })}
							className="flex shrink-0 items-center -my-1 rounded-full active:scale-[0.96]"
							aria-label={t`Go to vault`}
							data-vault-color={vaultColor}
						>
							{/* The ring as tall as the vault's name beside it (the image pads it by a fifth), in
							    the vault's tint. */}
							<BrambleGlyph className="size-[40px] shrink-0 text-tint-ink" />
						</Button>
						{/* A screen with a name of its own (Settings) shows it beside the ring, which still
						    says whose it is; the vault list shows the vault's name, as its switcher. */}
						{title ? (
							<h1 className="font-heading text-xl min-w-0 truncate">{title}</h1>
						) : (
							<>
								<h1 className={hasVault ? "sr-only" : "font-heading text-xl"}>{shell.appName}</h1>
								{hasVault && (
									<VaultSwitcher
										className={healthOpen && withBack ? "max-[380px]:text-sm" : undefined}
									/>
								)}
							</>
						)}
					</div>
					<div className="ms-auto flex items-center gap-0.5 shrink-0">
						{canPopOut && (
							<Button
								variant="ghost"
								size="none"
								className="p-[7px] pointer-coarse:p-2.5"
								onClick={popOut}
								aria-label={t`Open in window`}
								title={t`Open in window`}
							>
								<ExternalLink className="w-4 h-4" />
							</Button>
						)}
						<Button
							variant="ghost"
							size="none"
							className="p-[7px] pointer-coarse:p-2.5 aria-pressed:bg-muted"
							// The list keeps its search; Vault Health opens on its dashboard, not a past category.
							onClick={() =>
								navigate({
									to: healthOpen ? "/vault" : "/vault/health",
									search: (prev) => ({ ...prev, category: undefined }),
								})
							}
							aria-pressed={healthOpen}
							aria-label={t`Vault Health`}
							title={t`Vault Health`}
						>
							<ShieldCheck className="size-4" />
						</Button>
						<Button
							variant="ghost"
							size="none"
							className="p-[7px] pointer-coarse:p-2.5"
							onClick={() => navigate({ to: "/generator" })}
							aria-label={t`Generator`}
							title={t`Generator`}
						>
							<Dices className="w-4 h-4" />
						</Button>
						<Button
							variant="ghost"
							size="none"
							className="p-[7px] pointer-coarse:p-2.5"
							onClick={() => {
								void leaveVault(lock);
							}}
							aria-label={lockLabel}
							title={titleWithKeys(lockLabel, "L")}
						>
							<Lock className="w-4 h-4" />
						</Button>
						<Button
							variant="ghost"
							size="none"
							className="p-[7px] pointer-coarse:p-2.5"
							onClick={() => navigate({ to: "/settings" })}
							aria-label={t`Settings`}
							title={t`Settings`}
						>
							<SettingsIcon className="w-4 h-4" />
						</Button>
					</div>
				</div>
			</div>
		</header>
	);
}

/** App chrome (the header) wrapping the routed Outlet. */
export function AppLayout() {
	useVaultIdentitySync();
	useOldFormBackupCreds();
	useVaultShortcuts();
	const twoPane = useTwoPane();
	const path = useMatches().at(-1)?.fullPath ?? "";
	// An entry's screens draw their own header: back, its tile and name and Edit when viewing;
	// Cancel, the title and Save when editing or creating. In two panes the vault's screens have
	// the header over the list instead (VaultLayout).
	const ownHeader =
		path === "/vault/$entryId" || path === "/vault/$entryId/edit" || path === "/vault/new/$type";
	const showHeader = twoPane ? !path.startsWith("/vault") : !ownHeader;

	return (
		<div className="h-screen flex flex-col bg-background">
			{showHeader && <AppHeader />}
			<VaultHealthProvider>
				<CardSlotProvider>
					<Outlet />
				</CardSlotProvider>
				<HealthNotices />
			</VaultHealthProvider>
			<PasskeySavedToast />
		</div>
	);
}
