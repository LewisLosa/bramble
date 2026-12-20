import { useCallback } from "react";
import { usePrefs } from "../../hooks/usePrefs";
import { type EntryData, type OpenedVersion, useVault } from "../../hooks/useVault";
import { compareHlc } from "../../sync/hlc";
import { checkPasswordBreach } from "../../util/pwned";
import { useVaultHealth } from "./useVaultHealth";

type LoginData = Extract<EntryData, { type: "login" }>;

/**
 * Saves a login whose password changed through `updateEntry`, the one write path, so a
 * concurrent edit becomes a conflict. Resolves false when the login no longer exists, so
 * nothing holds the new password. An active health review is credited only once the new
 * password is the login's latest unarchived revision.
 */
export function useSavePasswordChange() {
	const { prefs } = usePrefs();
	const { updateEntry, openVersion, conflicts } = useVault();
	const { dispatch, run, paused } = useVaultHealth();
	return useCallback(
		async (id: string, data: LoginData, opened: OpenedVersion | undefined): Promise<boolean> => {
			// The result belongs to the password it checked: checked now, or left without one
			// (checks off, or offline) for the next check to fill in.
			const breach = prefs.breachCheckEnabled
				? await checkPasswordBreach(data.password)
				: undefined;
			// Accepted for the old password; its fingerprint already voids it for the new one.
			const { riskAccepted: _riskAccepted, ...rest } = data;
			const prior = opened && data.password && !conflicts.has(id) ? openVersion(id) : undefined;
			await updateEntry(id, { ...rest, breach }, opened);
			const saved = openVersion(id);
			// A login deleted meanwhile takes the edit with it.
			if (!saved) return false;
			if (!prior || !opened || compareHlc(prior.hlc, opened.hlc) !== 0) return true;
			if (
				saved.data.type !== "login" ||
				saved.data.archivedAt !== undefined ||
				saved.data.password !== data.password ||
				compareHlc(saved.hlc, opened.hlc) === 0
			)
				return true;
			if (run || paused.size) dispatch({ type: "password-saved", id });
			return true;
		},
		[prefs.breachCheckEnabled, updateEntry, openVersion, conflicts, dispatch, run, paused],
	);
}
