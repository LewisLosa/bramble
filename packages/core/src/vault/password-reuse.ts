// Which logins share a password with another. Local only: passwords are compared in memory
// and never leave the device (unlike the breach check, which sends a hash prefix).

import type { Entry, LoginEntry } from "../hooks/useVault";

/** A decrypted record can be readable but incomplete. Never check an invalid password. */
export function hasLivePassword(e: Entry): e is LoginEntry {
	return (
		e.type === "login" &&
		e.archivedAt === undefined &&
		typeof e.password === "string" &&
		e.password.length > 0
	);
}

/**
 * Live logins whose password another live login also uses, each mapped to a number its group
 * shares. The numbers only tell groups apart; they hold nothing of the password.
 */
export function passwordGroups(entries: readonly Entry[]): Map<string, number> {
	const byPassword = new Map<string, string[]>();
	for (const e of entries) {
		if (!hasLivePassword(e)) continue;
		const ids = byPassword.get(e.password);
		if (ids) ids.push(e.id);
		else byPassword.set(e.password, [e.id]);
	}
	const groups = new Map<string, number>();
	let group = 0;
	for (const ids of byPassword.values()) {
		if (ids.length < 2) continue;
		for (const id of ids) groups.set(id, group);
		group += 1;
	}
	return groups;
}

/** How many other live logins use the password of the login `id`. */
export function sharingPassword(entries: readonly Entry[], id: string): number {
	const self = entries.find((e) => e.id === id);
	if (!self || !hasLivePassword(self)) return 0;
	return entries.filter((e) => e.id !== id && hasLivePassword(e) && e.password === self.password)
		.length;
}
