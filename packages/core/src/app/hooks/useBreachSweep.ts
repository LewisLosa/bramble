import { createContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSyncedSettings } from "../../hooks/synced-settings";
import { usePrefs } from "../../hooks/usePrefs";
import { useVault } from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { checkPasswordBreach } from "../../util/pwned";
import type { SweepState } from "../../vault/health";
import {
	type BreachSweep,
	dueForBreachCheck,
	newBreachSweep,
	sweepBreaches,
} from "../breach-sweep";

interface SweepView {
	readonly status: SweepState;
	/** The current session owns both automatic checks and explicit retries. */
	readonly retry?: (id: string, password: string) => Promise<"saved" | "failed" | "deferred">;
}
export const BreachSweepContext = createContext<SweepView>({ status: "idle" });

/**
 * While breach checks are on, checks the open vault's logins that are due: on unlock, and again
 * when new ones arrive (an import, a save from a page, a sync).
 */
export function useBreachSweep(): SweepView {
	const { entries, setEntriesBreach } = useVault();
	const { activeId } = useVaultRegistry();
	const { prefs, loaded } = usePrefs();
	// Unlocked AND the open vault loaded, so a save can't land in the vault being switched away from.
	const { ready: vaultOpen } = useSyncedSettings();
	// A new key starts a session; locking, switching vaults or turning checks off ends one.
	const sessionKey = loaded && prefs.breachCheckEnabled && vaultOpen ? (activeId ?? "") : null;

	const latest = useRef(entries);
	latest.current = entries;
	const [sweep, setSweep] = useState<(BreachSweep & { key: string }) | null>(null);
	const [status, setStatus] = useState<SweepState>("idle");

	useLayoutEffect(() => {
		if (sessionKey === null) return;
		const session = { ...newBreachSweep(), key: sessionKey };
		setStatus("idle");
		setSweep(session);
		return () => {
			session.cancelled = true;
			setSweep(null);
		};
	}, [sessionKey]);

	useLayoutEffect(() => {
		if (!sweep || sweep.key !== sessionKey || sweep.cancelled || sweep.running || sweep.halted)
			return;
		if (!dueForBreachCheck(entries, Date.now()).some((e) => !sweep.tried.has(e.id))) return;
		setStatus("running");
		void sweepBreaches(sweep, {
			due: () => dueForBreachCheck(latest.current, Date.now()),
			check: checkPasswordBreach,
			save: setEntriesBreach,
		}).then(() => {
			if (!sweep.cancelled) setStatus(sweep.halted ? "halted" : "idle");
		});
	}, [sweep, entries, sessionKey, setEntriesBreach]);
	const retry = useMemo<SweepView["retry"]>(() => {
		if (!sweep || sweep.key !== sessionKey) return;
		return async (id: string, password: string) => {
			if (sweep.cancelled || sweep.running) return "deferred";
			sweep.tried.add(id);
			const breach = await checkPasswordBreach(password);
			if (!breach || sweep.cancelled) return "failed";
			await setEntriesBreach([{ id, password, breach }]);
			return sweep.cancelled ? "deferred" : "saved";
		};
	}, [sweep, sessionKey, setEntriesBreach]);
	return useMemo(() => ({ status: retry ? status : "idle", retry }), [status, retry]);
}
