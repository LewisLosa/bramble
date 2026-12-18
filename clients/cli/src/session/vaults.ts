// The vaults on this device: the same registry the apps keep (`vault.registry` in meta.json), and
// which one commands use when none is named.

import type { StorageAdapter } from "@core/adapters/storage";
import {
	addVault,
	displayLabel,
	listedVaults,
	parseRegistry,
	removeVault,
	VAULT_REGISTRY_KEY,
} from "@core/vault/vault-registry";
import { msg } from "@lingui/core/macro";
import { CliError } from "../i18n";

/**
 * The vault this app has selected. Its own key, never the desktop app's `active-vault`: in the
 * desktop's folder (docs/cli.md, "Sharing the desktop app's vaults") that one says which vault the
 * running app has open, and its sync, pairing and autofill follow it
 * (clients/desktop/src/sync/roster.ts, src-tauri/src/pairing.rs). Writing it from here would point
 * them at a vault the app isn't in.
 */
export const SELECTED_VAULT_KEY = "cli.selected-vault";

/** The desktop app's open vault: read as where to start when nothing was selected here. */
const APP_OPEN_VAULT_KEY = "active-vault";

export interface VaultSummary {
	id: string;
	/** As the apps show it: the label, or "Vault N" for one without. */
	name: string;
	/**
	 * Its number on this device, as `bramble vaults` shows it and `select 2` takes it: kept in the
	 * registry from when it was added, so a delete never moves another vault onto a number a script
	 * already uses. The N of "Vault N".
	 */
	number: number;
}

export async function readVaults(storage: StorageAdapter): Promise<VaultSummary[]> {
	const listed = listedVaults(parseRegistry(await storage.getMeta(VAULT_REGISTRY_KEY)));
	return listed.map((v, i) => ({ id: v.id, name: displayLabel(v, i), number: v.number ?? i + 1 }));
}

/**
 * A vault by number, by id, by name (ignoring case), or by the start of a unique name. Ambiguity
 * is an error that lists what matched, so a script never acts on a guess.
 */
export function findVault(vaults: VaultSummary[], query: string): VaultSummary {
	const byNumber = /^\d+$/.test(query.trim())
		? vaults.find((v) => v.number === Number(query.trim()))
		: undefined;
	if (byNumber) return byNumber;
	const byId = vaults.find((v) => v.id === query);
	if (byId) return byId;
	const q = query.trim().toLowerCase();
	const exact = vaults.filter((v) => v.name.toLowerCase() === q);
	const matches =
		exact.length > 0 ? exact : vaults.filter((v) => v.name.toLowerCase().startsWith(q));
	if (matches.length === 1) return matches[0] as VaultSummary;
	if (matches.length === 0) throw new CliError(msg`No vault called "${query}" on this device.`);
	const list = matches.map((v) => `  ${v.number}  ${v.name}`).join("\n");
	throw new CliError(msg`More than one vault matches "${query}"; name it by number:\n${list}`);
}

export async function addVaultRecord(storage: StorageAdapter, label: string): Promise<string> {
	const id = crypto.randomUUID();
	const current = parseRegistry(await storage.getMeta(VAULT_REGISTRY_KEY));
	await storage.setMeta(
		VAULT_REGISTRY_KEY,
		addVault(current, { id, label, createdAt: Date.now() }),
	);
	return id;
}

export async function forgetVaultRecord(storage: StorageAdapter, id: string): Promise<void> {
	const current = parseRegistry(await storage.getMeta(VAULT_REGISTRY_KEY));
	await storage.setMeta(VAULT_REGISTRY_KEY, removeVault(current, id));
	if ((await storage.getMeta<string>(SELECTED_VAULT_KEY)) === id) {
		await storage.removeMeta(SELECTED_VAULT_KEY);
	}
}

export async function selectVault(storage: StorageAdapter, id: string): Promise<void> {
	await storage.setMeta(SELECTED_VAULT_KEY, id);
}

/**
 * The vault chosen with `select` (or last created or unlocked here); else, sharing the desktop
 * app's folder, the one the app has open; else the only one; else none.
 */
export async function selectedVault(storage: StorageAdapter): Promise<VaultSummary | undefined> {
	const vaults = await readVaults(storage);
	for (const key of [SELECTED_VAULT_KEY, APP_OPEN_VAULT_KEY]) {
		const id = await storage.getMeta<string>(key);
		const found = vaults.find((v) => v.id === id);
		if (found) return found;
	}
	return vaults.length === 1 ? vaults[0] : undefined;
}

/**
 * The vault a command uses: the one it names, else the selected one. Fails with what to do when
 * there is none, or several and none selected.
 */
export async function chooseVault(storage: StorageAdapter, named?: string): Promise<VaultSummary> {
	const vaults = await readVaults(storage);
	if (vaults.length === 0) {
		throw new CliError(msg`There's no vault on this device yet. Create one with \`bramble init\`.`);
	}
	if (named) return findVault(vaults, named);
	const chosen = await selectedVault(storage);
	if (!chosen) {
		const list = vaults.map((v) => `  ${v.number}  ${v.name}`).join("\n");
		throw new CliError(
			msg`This device has more than one vault. Pick one with --vault, or \`bramble select\`:\n${list}`,
		);
	}
	return chosen;
}
