import { useLingui } from "@lingui/react/macro";
import { useLocation } from "@tanstack/react-router";
import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { usePrefs } from "../../hooks/usePrefs";
import {
	type LoginRisk,
	type RiskDecision,
	type StrengthResult,
	useVault,
} from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import type { StrengthScore } from "../../util/password-strength";
import { type VaultHealth, vaultHealth } from "../../vault/health";
import { hasLivePassword, passwordGroups } from "../../vault/password-reuse";
import { acceptedRisks, LOGIN_RISKS, passwordFingerprint } from "../../vault/risk-acceptance";
import { useToast } from "../components/ui/toast";
import {
	type Action,
	type CredentialStamps,
	credentialStamps,
	type Notice,
	newSession,
	type ReviewRun,
	type ReviewScope,
	type RiskChange,
	resumable,
	reviewReducer,
	reviewTargets,
	visibleRun,
} from "../screens/VaultHealth/review";
import { toListItem } from "../screens/VaultHome/list-item";
import type { VaultListItem } from "../screens/VaultHome/VaultHome";
import { usePasswordScores } from "./usePasswordScores";

type Owner = { key: string | null; disclosures: Map<string, boolean> };
function initialState(key: Owner["key"]) {
	return { owner: { key, disclosures: new Map<string, boolean>() }, session: newSession() };
}

/** Only review state belongs to this unlock; keying the provider would unmount the routed UI. */
function useReviewSession(key: Owner["key"]) {
	const [{ owner, session }, setState] = useState(() => initialState(key));
	// Reset before rendering any children, including on a switch with the same entry IDs.
	if (owner.key !== key) setState(initialState(key));
	const dispatch = useCallback(
		(action: Action) => {
			if (owner.key === null) return;
			setState((current) => {
				// A delayed save or Undo may return after locking and reopening the same vault.
				if (current.owner !== owner) return current;
				const session = reviewReducer(current.session, action);
				return session === current.session ? current : { owner, session };
			});
		},
		[owner],
	);
	return { owner, session, dispatch };
}

export interface HealthSnapshot {
	report: VaultHealth;
	scores: ReadonlyMap<string, StrengthScore>;
	stamps: CredentialStamps;
	disclosures: Map<string, boolean>;
	items: VaultListItem[];
	rows: ReadonlyMap<string, VaultListItem>;
	run?: ReviewRun;
	paused: ReadonlyMap<ReviewScope, ReviewRun>;
	notices: readonly Notice[];
	dispatch: (action: Action) => void;
	/** Accept `risk` (or take it off) for these logins' current passwords, with an Undo notice. */
	setRisk: (ids: readonly string[], risk: LoginRisk, accept: boolean, group?: boolean) => void;
}

function useSnapshot(): HealthSnapshot {
	const {
		entries,
		entryStamps,
		files,
		conflicts,
		vaultOpen,
		readEntries,
		setEntriesStrength,
		setEntriesAcceptedRisks,
	} = useVault();
	const { activeId } = useVaultRegistry();
	const { show } = useToast();
	const { t } = useLingui();
	// A failed accept or Undo write leaves the vault as it was, so say so.
	const failed = useCallback(
		() => show({ message: t`Couldn't write to the vault.`, variant: "error" }),
		[show, t],
	);
	const { owner, session, dispatch } = useReviewSession(vaultOpen ? (activeId ?? "") : null);
	const { prefs, loaded } = usePrefs();
	const enabled = loaded && prefs.breachCheckEnabled;
	// Remembered, so the next unlock needn't score them again. Best effort, like a breach result.
	const remember = useCallback(
		(results: StrengthResult[]) => void setEntriesStrength(results).catch(() => {}),
		[setEntriesStrength],
	);
	const scores = usePasswordScores(entries, remember);
	const { disclosures } = owner;
	const groups = useMemo(() => passwordGroups(entries), [entries]);
	const stamps = useMemo(() => credentialStamps(entries, entryStamps), [entries, entryStamps]);
	const [asOf, setAsOf] = useState(Date.now);
	const report = useMemo(
		() => vaultHealth(entries, scores, groups, enabled, Math.max(asOf, Date.now())),
		[entries, scores, groups, enabled, asOf],
	);
	const scope = session.run?.scope;
	const targets = useMemo(
		() => (scope ? reviewTargets(report, scope, stamps) : undefined),
		[scope, report, stamps],
	);
	const run = useMemo(
		() => (session.run && targets ? visibleRun(session.run, targets) : undefined),
		[session.run, targets],
	);
	const paused = useMemo(() => {
		if (!session.paused.size) return session.paused;
		const live = new Map(session.paused);
		for (const [scope, run] of live) {
			if (!resumable(run, reviewTargets(report, scope, stamps))) live.delete(scope);
		}
		return live;
	}, [session.paused, report, stamps]);
	useLayoutEffect(() => {
		if (scope || session.notices.length) dispatch({ type: "reconcile", targets });
	}, [dispatch, scope, targets, session.notices.length]);
	// Re-evaluate saved coverage at the seven-day boundary, without starting another sweep.
	useEffect(() => {
		if (!Number.isFinite(report.nextChange)) return;
		const delay = report.nextChange - Math.max(asOf, Date.now());
		const timer = setTimeout(() => setAsOf(Date.now()), Math.min(delay, 2_147_483_647));
		return () => clearTimeout(timer);
	}, [report.nextChange, asOf]);
	const items = useMemo(() => {
		const withFiles = new Set(files.map((f) => f.entryId));
		return entries.map((entry) =>
			toListItem(entry, enabled, {
				conflict: conflicts.get(entry.id),
				hasFiles: withFiles.has(entry.id),
				reuseGroup: groups.get(entry.id),
				score: scores.get(entry.id),
			}),
		);
	}, [entries, files, conflicts, groups, scores, enabled]);
	const rows = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
	const live = {
		dispatch,
		notices: session.notices,
		entries,
		readEntries,
		write: setEntriesAcceptedRisks,
		failed,
	};
	const latest = useRef(live);
	latest.current = live;
	/** Accept a risk or take it off, one change at a time: each starts from what the last one saved,
	 *  so quick clicks don't write over each other. `done` gets the logins it changed. */
	const changeRisk = useMemo(() => {
		let last = Promise.resolve();
		return (
			{ risk, before }: RiskChange,
			accept: boolean,
			done: (changed: RiskChange["before"]) => void,
		) => {
			const prints = new Map(before.map((b) => [b.id, b.fingerprint]));
			const change = async () => {
				const { readEntries, write } = latest.current;
				// An earlier unlock's change writes nothing.
				if (latest.current.dispatch !== dispatch) return;
				const decisions: RiskDecision[] = [];
				const changed: RiskChange["before"][number][] = [];
				for (const entry of readEntries()) {
					const fingerprint = prints.get(entry.id);
					// Never for a password that has replaced the one it was decided for.
					if (
						fingerprint === undefined ||
						!hasLivePassword(entry) ||
						passwordFingerprint(entry.password) !== fingerprint
					)
						continue;
					const { id, password } = entry;
					const had = acceptedRisks(entry);
					if (had.has(risk) === accept) continue;
					// Every other kind the login had accepted stays as it was.
					const kinds = LOGIN_RISKS.filter((k) => (k === risk ? accept : had.has(k)));
					decisions.push({ id, password, kinds });
					changed.push({ id, fingerprint });
				}
				if (decisions.length) await write(decisions);
				done(changed);
			};
			last = last.then(change).catch(() => {
				latest.current.failed();
			});
		};
	}, [dispatch]);
	const setRisk = useCallback(
		(ids: readonly string[], risk: LoginRisk, accept: boolean, group?: boolean) => {
			const wanted = new Set(ids);
			const before: RiskChange["before"][number][] = [];
			for (const entry of latest.current.entries)
				if (wanted.has(entry.id) && hasLivePassword(entry))
					before.push({ id: entry.id, fingerprint: passwordFingerprint(entry.password) });
			changeRisk({ risk, before }, accept, (before) => {
				if (before.length) dispatch({ type: accept ? "accept" : "restore", risk, group, before });
			});
		},
		[dispatch, changeRisk],
	);
	const health = useCallback(
		(action: Action) => {
			const notice =
				action.type === "undo"
					? latest.current.notices.find((n) => n.opId === action.opId)
					: undefined;
			if (!notice || notice.kind === "skip") return dispatch(action);
			// The notice stays until the write lands, so a failed Undo can be retried.
			changeRisk(notice, notice.kind !== "accept", () => dispatch(action));
		},
		[dispatch, changeRisk],
	);
	return useMemo(
		() => ({
			report,
			scores,
			stamps,
			disclosures,
			items,
			rows,
			run,
			paused,
			notices: session.notices,
			dispatch: health,
			setRisk,
		}),
		[
			report,
			scores,
			stamps,
			disclosures,
			items,
			rows,
			run,
			paused,
			session.notices,
			health,
			setRisk,
		],
	);
}

const Context = createContext<HealthSnapshot | null>(null);

export function VaultHealthProvider({ children }: { children: ReactNode }) {
	return <Context.Provider value={useSnapshot()}>{children}</Context.Provider>;
}

export function useVaultHealth() {
	const snapshot = useContext(Context);
	if (!snapshot) throw new Error("VaultHealthProvider missing");
	return snapshot;
}

/** Back restores only presentation state. Nothing is written to browser history. */
export function useHealthDisclosure(name: string, initial: boolean) {
	const { disclosures } = useVaultHealth();
	const page = useLocation({
		select: (l) => `${l.state.key ?? ""}:${l.pathname}:${l.search.category ?? ""}`,
	});
	const key = `${page}:${name}`;
	const [open, setOpen] = useState(() => disclosures.get(key) ?? initial);
	return [
		open,
		(next: boolean) => {
			disclosures.set(key, next);
			setOpen(next);
		},
	] as const;
}
