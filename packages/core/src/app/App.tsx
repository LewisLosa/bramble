import { RouterProvider } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { usePlatform } from "../context/PlatformContext";
import { usePendingHandoffs } from "../hooks/usePendingHandoffs";
import { PrefsProvider, usePrefs } from "../hooks/usePrefs";
import { SshAgentRequestsProvider } from "../hooks/useSshAgentRequests";
import { useVault, VaultProvider } from "../hooks/useVault";
import { useVaultRegistry, VaultRegistryProvider } from "../hooks/useVaultRegistry";
import { capturedUrls } from "../vault/pending-login";
import { setAppBackHandler } from "./android-back";
import { CornerSavedToast } from "./components/CornerSavedToast";
import { DevFlagsModal, useHydrateDevFlags } from "./components/DevFlagsModal";
import { ScreenshotBlockedToast } from "./components/ScreenshotBlockedToast";
import { SshAgentRequests } from "./components/SshAgentRequests";
import { ToastProvider } from "./components/ui/toast";
import { ErrorBoundary } from "./ErrorBoundary";
import { BreachSweepContext, useBreachSweep } from "./hooks/useBreachSweep";
import { DisplayProvider } from "./hooks/useDisplay";
import { useIconFetch } from "./hooks/useIconFetch";
import { useNavigateRequests } from "./hooks/useNavigateRequests";
import { isEntryForm, type PendingLogin, usePendingLoginRoute } from "./hooks/usePendingLoginRoute";
import { PopOutProvider } from "./hooks/usePopOut";
import { concealSecrets } from "./hooks/useRevealState";
import { ThemeProvider } from "./hooks/useTheme";
import { type TotpHandoff, useTotpHandoffRoute } from "./hooks/useTotpHandoffRoute";
import { useShowVaultInProvider, useShowVaultPalette } from "./hooks/useVaultName";
import { handedTransfer, VaultTransferProvider } from "./hooks/useVaultTransfer";
import { LocaleGate } from "./LocaleGate";
import { setPendingCreateEntry } from "./pending-create-entry";
import { type AppRouter, createAppRouter, persistableHref } from "./router";

export type { PendingLogin };

interface AppProps {
	// Route + form draft handed over from a pop-out; absent for a normal popup.
	initialPath?: string;
	initialDraft?: unknown;
	/** Vault to boot selected, so a detached window lands where the popup was. */
	initialVaultId?: string;
	// Mobile only: the next captured sign-in to save, surfaced as a prefilled add-login form
	// once the vault is unlocked. Absent on desktop / the extension.
	pendingLogin?: PendingLogin;
	/** Told when `pendingLogin` is in its form, so the host drops it and offers the next. */
	onPendingLoginTaken?: (login: PendingLogin) => void;
	/** Told when the person has closed a capture's form, saved or not, so the host can let it go.
	 * Until then a capture outlives a lock or the app being stopped. */
	onPendingLoginDone?: (login: PendingLogin) => void;
	// An `otpauth://` key the OS handed over (Set Up Codes In on iOS and macOS, an Android
	// otpauth:// intent), routed to the setup screen once unlocked.
	pendingTotp?: TotpHandoff;
	/** Told when `pendingTotp` is on the setup screen, so the host drops it. */
	onPendingTotpTaken?: (handoff: TotpHandoff) => void;
	// BCP-47 tag the host detected (mobile reads Capacitor Device.getLanguageTag,
	// which is reliable where WKWebView's navigator.language is clamped to the app
	// bundle's localizations). Falls back to navigator.language.
	preferredLocale?: string;
}

// Feeds the live vault slice to route guards via the router context prop. Since
// context changes only affect future navigations, we invalidate() on every slice
// change to re-run active beforeLoad guards (bouncing to unlock on auto-lock, etc).
/** Hydrates persisted overrides, then renders the panel its shortcut opens. */
function DevFlags() {
	useHydrateDevFlags();
	return <DevFlagsModal />;
}

function InnerApp({
	router,
	pendingLogin,
	onPendingLoginTaken,
	onPendingLoginDone,
	pendingTotp,
	onPendingTotpTaken,
}: {
	router: AppRouter;
	pendingLogin?: PendingLogin;
	onPendingLoginTaken?: (login: PendingLogin) => void;
	onPendingLoginDone?: (login: PendingLogin) => void;
	pendingTotp?: TotpHandoff;
	onPendingTotpTaken?: (handoff: TotpHandoff) => void;
}) {
	const { isLocked, ready, entries, unlockedWithRecoveryCode, lockedAway } = useVault();
	const { ready: registryReady, vaults, activeId } = useVaultRegistry();
	const { shell, autofill } = usePlatform();
	const { prefs, loaded: prefsLoaded } = usePrefs();
	useShowVaultPalette();
	useShowVaultInProvider();
	const vault = useMemo(
		() => ({ isLocked, ready, entries, unlockedWithRecoveryCode, lockedAway }),
		[isLocked, ready, entries, unlockedWithRecoveryCode, lockedAway],
	);
	// Registry slice for the launch-time picker decision.
	const registry = useMemo(
		() => ({ ready: registryReady, count: vaults.length, hasActive: activeId != null, activeId }),
		[registryReady, vaults.length, activeId],
	);

	// Mobile: persist passkeys the native provider minted, and apply the associations
	// a confirmed "fill and save" pick handed over.
	usePendingHandoffs();
	const sweep = useBreachSweep();
	useIconFetch();

	// iOS: the AutoFill extension makes passwords the way this app's generator does.
	useEffect(() => {
		if (prefsLoaded) void autofill.setGenerator?.(prefs.generator).catch(() => {});
	}, [prefsLoaded, prefs.generator, autofill]);

	// Stash the current route so a closed-then-reopened popup resumes it (restore in the
	// platform boot, gated on an unlocked session). Skip the "/" unlock/redirect route, so a
	// lock never clobbers the last real route with the unlock screen, and one-shot routes
	// like the passkey confirm, which looped the popup on a finished request (#187).
	//
	// The detached window persists too. Its pop-out handoff is a one-shot read consumed at boot,
	// so it covers being opened but not being RELOADED, and a reload is how a window picks up a
	// permission granted during its own lifetime (see docs/desktop-link-optional-permission.md).
	// Without this such a reload silently dumps the user back at the vault list.
	useEffect(() => {
		if (!shell.persistRoute) return;
		const persist = () => {
			const href = persistableHref(router);
			if (href) shell.persistRoute?.(href);
		};
		persist();
		return router.subscribe("onResolved", persist);
	}, [router, shell]);

	useNavigateRequests((href) => void router.navigate({ href }));

	// The window reopens on this route with its state intact, but not with a password showing.
	useEffect(() => shell.onHide?.(concealSecrets), [shell]);

	// `vault`/`registry` are the change triggers, not body inputs: dropping them would fire
	// invalidate only on mount and defeat the reactive guards.
	// biome-ignore lint/correctness/useExhaustiveDependencies: vault/registry are change triggers for invalidate
	useEffect(() => {
		void router.invalidate();
	}, [router, vault, registry]);

	// Android hardware back (driven by the mobile host's Root listener): step the memory-history
	// router when it can, else report "nowhere to go" so the host minimizes. No-op on the extension.
	useEffect(() => {
		setAppBackHandler(() => {
			if (router.history.canGoBack()) {
				router.history.back();
				return true;
			}
			return false;
		});
		return () => setAppBackHandler(null);
	}, [router]);

	// Autofill save handoff: once the vault is unlocked, seed the create-entry form with
	// the captured credential and route to it. Deferred past unlock so the form actually
	// renders (a locked vault bounces to the unlock screen first), and past any entry form
	// already open, so a capture never replaces one being filled in.
	const [path, setPath] = useState(() => router.state.location.pathname);
	useEffect(
		() => router.subscribe("onResolved", () => setPath(router.state.location.pathname)),
		[router],
	);
	const loginHost = useMemo(() => {
		const prefill = (login: PendingLogin) =>
			setPendingCreateEntry({
				type: "login",
				name: login.name || login.username,
				urls: capturedUrls(login),
				username: login.username,
				password: login.password,
			});
		return {
			prefill,
			go: (login: PendingLogin) => {
				prefill(login);
				// Straight from the unlock screen: put the list behind the form, not that screen, whose
				// redirect to where the lock left would open an empty form on the way back.
				if (router.history.location.pathname === "/") router.history.replace("/vault");
				void router.navigate({ to: "/vault/new/$type", params: { type: "login" } });
			},
			taken: onPendingLoginTaken,
			done: onPendingLoginDone,
		};
	}, [router, onPendingLoginTaken, onPendingLoginDone]);
	usePendingLoginRoute(pendingLogin, ready && !isLocked, isEntryForm(path), loginHost);

	const openTotpSetup = useCallback(
		() => void router.navigate({ to: "/vault/totp-setup" }),
		[router],
	);
	useTotpHandoffRoute(pendingTotp, ready && !isLocked, openTotpSetup, onPendingTotpTaken);

	return (
		<BreachSweepContext.Provider value={sweep}>
			<RouterProvider router={router} context={{ vault, registry }} />
		</BreachSweepContext.Provider>
	);
}

/** Root component: wires theme, vault, pop-out, and router providers around the app. */
export default function App({
	initialPath,
	initialDraft,
	initialVaultId,
	pendingLogin,
	onPendingLoginTaken,
	onPendingLoginDone,
	pendingTotp,
	onPendingTotpTaken,
	preferredLocale,
}: AppProps = {}) {
	// One router per tree, seeded once with the handed-over path.
	const [router] = useState(() => createAppRouter(initialPath));
	const transfer = handedTransfer(initialDraft);
	return (
		<ErrorBoundary>
			<DisplayProvider>
				<LocaleGate preferredLocale={preferredLocale}>
					<ThemeProvider remember>
						<ToastProvider>
							{/* Mounted here, not in AppLayout: the background commits an "Unlock & save"
							    DURING unlock, before the app chrome renders, so a listener scoped to the
							    unlocked layout would miss the broadcast. */}
							<CornerSavedToast />
							<ScreenshotBlockedToast />
							{/* The flag panel and the overrides it persists. Mounted for every host: the
							    shortcut is obscure enough not to be found by accident, and what it flips is
							    UI gating rather than anything standing between a user and their data. */}
							<DevFlags />
							<VaultRegistryProvider initialActiveId={initialVaultId}>
								<VaultProvider>
									<PrefsProvider>
										<VaultTransferProvider handed={transfer}>
											<PopOutProvider
												router={router}
												initialDraft={transfer ? undefined : initialDraft}
											>
												{/* The desktop SSH agent's questions; nothing elsewhere. */}
												<SshAgentRequestsProvider>
													<InnerApp
														router={router}
														pendingLogin={pendingLogin}
														onPendingLoginTaken={onPendingLoginTaken}
														onPendingLoginDone={onPendingLoginDone}
														pendingTotp={pendingTotp}
														onPendingTotpTaken={onPendingTotpTaken}
													/>
													<SshAgentRequests />
												</SshAgentRequestsProvider>
											</PopOutProvider>
										</VaultTransferProvider>
									</PrefsProvider>
								</VaultProvider>
							</VaultRegistryProvider>
						</ToastProvider>
					</ThemeProvider>
				</LocaleGate>
			</DisplayProvider>
		</ErrorBoundary>
	);
}
