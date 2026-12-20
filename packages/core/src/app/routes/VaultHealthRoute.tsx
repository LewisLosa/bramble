import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useCallback, useLayoutEffect, useRef } from "react";
import { usePrefs } from "../../hooks/usePrefs";
import { useVault } from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { displayLabel } from "../../vault/vault-registry";
import { VaultKeysBar } from "../components/VaultKeyHints";
import { usePopOut } from "../hooks/usePopOut";
import { useRouteBack } from "../hooks/useRouteBack";
import { useTwoPane } from "../hooks/useTwoPane";
import { useVaultHealth } from "../hooks/useVaultHealth";
import { Category } from "../screens/VaultHealth/Category";
import { CheckStatus, Dashboard } from "../screens/VaultHealth/Dashboard";
import { Review } from "../screens/VaultHealth/ReviewScreen";
import {
	parseReviewStart,
	type ReviewScope,
	reviewStart,
	reviewTargets,
} from "../screens/VaultHealth/review";

export function VaultHealthRoute() {
	const { report, stamps, run, dispatch } = useVaultHealth();
	const { ready, vaultOpen } = useVault();
	const { canPopOut, popOutWith, takeInitialDraft } = usePopOut();
	const { loaded } = usePrefs();
	const { activeId, vaults } = useVaultRegistry();
	const { t } = useLingui();
	const navigate = useNavigate();
	const { category } = useSearch({ from: "/_app/vault/health" });
	const back = useRouteBack();
	const twoPane = useTwoPane();
	const scope = category && category !== "accepted" ? category : "all";
	const begin = (scope: ReviewScope) => {
		if (canPopOut) {
			popOutWith(reviewStart(scope, activeId ?? ""));
			return;
		}
		dispatch({ type: "start", scope, targets: reviewTargets(report, scope, stamps) });
	};
	const handoff = useRef<{
		owner: typeof dispatch;
		draft: ReturnType<typeof parseReviewStart>;
	} | null>(null);
	useLayoutEffect(() => {
		if (!vaultOpen) {
			handoff.current = null;
			return;
		}
		// Claim once in this unlock, even while scores or preferences are still loading.
		handoff.current ??= {
			owner: dispatch,
			draft: parseReviewStart(takeInitialDraft(), activeId ?? ""),
		};
		const { owner, draft } = handoff.current;
		if (owner !== dispatch) {
			handoff.current = null;
			return;
		}
		// A password review waits for every score so the queue matches the dashboard.
		if (!draft || !ready || !loaded) return;
		if (draft.scope !== "http" && report.scored < report.passwordCount) return;
		handoff.current.draft = undefined;
		dispatch({
			type: "start",
			scope: draft.scope,
			targets: reviewTargets(report, draft.scope, stamps),
		});
	}, [ready, loaded, vaultOpen, activeId, report, stamps, takeInitialDraft, dispatch]);
	const waited = useRef(false);
	const focusPage = useCallback((page: HTMLElement | null) => {
		if (!page) return;
		// A page that had to load first leaves focus where the user has put it meanwhile.
		const taken = waited.current && document.activeElement !== document.body;
		waited.current = false;
		if (!taken) page.focus({ preventScroll: true });
	}, []);
	const open = (category: ReviewScope | "accepted") =>
		void navigate({ to: "/vault/health", search: (prev) => ({ ...prev, category }) });
	const index = vaults.findIndex((v) => v.id === activeId);
	const vault = vaults[index];
	const vaultName = vault && displayLabel(vault, index);
	const atRisk = report.atRiskIds.size;
	const titles = {
		all: plural(atRisk, { one: "# at risk", other: "# at risk" }),
		breached: t`Breached passwords`,
		reused: t`Reused passwords`,
		weak: t`Weak passwords`,
		accepted: t`Accepted risks`,
		http: t`Unsecured websites`,
	};
	// Just after a switch, what is loaded is still the last vault's.
	const waiting = !ready || !loaded || !vaultOpen;
	useLayoutEffect(() => {
		if (waiting) waited.current = true;
	}, [waiting]);
	if (waiting) return null;
	if (run)
		return (
			<>
				<Review run={run} />
				{twoPane && <VaultKeysBar />}
			</>
		);
	return (
		<>
			<main
				key={category}
				ref={focusPage}
				tabIndex={-1}
				aria-label={category ? titles[category] : t`Vault Health`}
				data-scroll-restoration-id="vault-health"
				onKeyDown={(event) => {
					if (
						event.key === "Escape" &&
						!event.defaultPrevented &&
						back &&
						event.currentTarget.contains(event.target as Node)
					) {
						event.preventDefault();
						back();
					}
				}}
				className="@container flex-1 min-h-0 overflow-y-auto [overflow-wrap:anywhere] outline-none"
			>
				{category ? (
					<Category
						category={category}
						title={category === "all" ? t`At risk` : titles[category]}
						vaultName={vaultName}
						onReview={() => begin(scope)}
					/>
				) : (
					<Dashboard titles={titles} vaultName={vaultName} onOpen={open} onReview={begin} />
				)}
			</main>
			{!category && report.passwordCount > 0 ? (
				<CheckStatus report={report} />
			) : (
				twoPane && <VaultKeysBar />
			)}
		</>
	);
}
