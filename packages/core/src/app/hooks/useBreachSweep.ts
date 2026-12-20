import { createContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSyncedSettings } from "../../hooks/synced-settings";
import { usePrefs } from "../../hooks/usePrefs";
import { useVault } from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { checkPasswordBreach } from "../../util/pwned";
import type { SweepState } from "../../vault/health";
import {
	type BreachSweep,
	backgroundWait,
	dueForBreachCheck,
	newBreachSweep,
	sweepBreaches,
	takeBreachChecksAsked,
} from "../breach-sweep";

interface SweepView {
	readonly status: SweepState;
	/** Checks one login now, whatever the sweep is waiting for. */
	readonly retry?: (id: string, password: string) => Promise<"saved" | "failed">;
}
export const BreachSweepContext = createContext<SweepView>({ status: "idle" });

/**
 * While breach checks are on, checks the open vault's logins that are due, spread out over time
 * (see backgroundWait), and new ones as they arrive (an import, a save from a page, a sync).
 * Turning checks on checks everything at once.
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
		// Taken even with no session to start, so it can't wait for the next time the vault opens.
		const asked = takeBreachChecksAsked() && vaultOpen;
		if (sessionKey === null) return;
		const session = { ...newBreachSweep(asked), key: sessionKey };
		setStatus("idle");
		setSweep(session);
		return () => {
			session.cancelled = true;
			setSweep(null);
		};
	}, [sessionKey, vaultOpen]);

	useLayoutEffect(() => {
		if (!sweep || sweep.key !== sessionKey || sweep.cancelled || sweep.running || sweep.halted)
			return;
		if (!dueForBreachCheck(entries, Date.now()).some((e) => !sweep.tried.has(e.id))) return;
		// Spread out, a sweep mostly waits: only one the user asked for reads as checking.
		setStatus(sweep.asked ? "running" : "idle");
		void sweepBreaches(sweep, {
			due: () => dueForBreachCheck(latest.current, Date.now()),
			wait: backgroundWait,
			check: checkPasswordBreach,
			// This vault's own, never the latest: another vault may be on screen by then.
			save: setEntriesBreach,
		}).then(() => {
			if (!sweep.cancelled) setStatus(sweep.halted ? "halted" : "idle");
		});
	}, [sweep, entries, sessionKey, setEntriesBreach]);
	const retry = useMemo<SweepView["retry"]>(() => {
		if (!sweep || sweep.key !== sessionKey) return;
		return async (id: string, password: string) => {
			// The sweep leaves it out meanwhile, and takes it back if this fails.
			const mine = !sweep.tried.has(id);
			sweep.tried.add(id);
			const breach = await checkPasswordBreach(password);
			if (!breach || sweep.cancelled) {
				if (mine) sweep.tried.delete(id);
				return "failed";
			}
			await setEntriesBreach([{ id, password, breach }]);
			return "saved";
		};
	}, [sweep, sessionKey, setEntriesBreach]);
	return useMemo(() => ({ status: retry ? status : "idle", retry }), [status, retry]);
}
