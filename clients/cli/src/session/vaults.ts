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

/** The desktop shell's key for the same thing (clients/desktop/src-tauri/src/pairing.rs). */
export const ACTIVE_VAULT_KEY = "active-vault";

export interface VaultSummary {
	id: string;
	/** As the apps show it: the label, or "Vault N" for one without. */
	name: string;
}

export async function readVaults(storage: StorageAdapter): Promise<VaultSummary[]> {
	const listed = listedVaults(parseRegistry(await storage.getMeta(VAULT_REGISTRY_KEY)));
	return listed.map((v, i) => ({ id: v.id, name: displayLabel(v, i) }));
}

/**
 * A vault by id, by name (ignoring case), or by the start of a unique name. Ambiguity is an error
 * that lists what matched, so a script never acts on a guess.
 */
export function findVault(vaults: VaultSummary[], query: string): VaultSummary {
	const byId = vaults.find((v) => v.id === query);
	if (byId) return byId;
	const q = query.trim().toLowerCase();
	const exact = vaults.filter((v) => v.name.toLowerCase() === q);
	const matches =
		exact.length > 0 ? exact : vaults.filter((v) => v.name.toLowerCase().startsWith(q));
	if (matches.length === 1) return matches[0] as VaultSummary;
	if (matches.length === 0) throw new Error(`No vault called "${query}" on this device.`);
	const list = matches.map((v) => `  ${v.name} (${v.id})`).join("\n");
	throw new Error(`More than one vault matches "${query}"; name it by id:\n${list}`);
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
	if ((await storage.getMeta<string>(ACTIVE_VAULT_KEY)) === id) {
		await storage.removeMeta(ACTIVE_VAULT_KEY);
	}
}

export async function setActiveVault(storage: StorageAdapter, id: string): Promise<void> {
	await storage.setMeta(ACTIVE_VAULT_KEY, id);
}

/** The vault chosen with `select` (or last created or unlocked), else the only one; else none. */
export async function selectedVault(storage: StorageAdapter): Promise<VaultSummary | undefined> {
	const vaults = await readVaults(storage);
	const active = await storage.getMeta<string>(ACTIVE_VAULT_KEY);
	return vaults.find((v) => v.id === active) ?? (vaults.length === 1 ? vaults[0] : undefined);
}

/**
 * The vault a command uses: the one it names, else the selected one. Fails with what to do when
 * there is none, or several and none selected.
 */
export async function chooseVault(storage: StorageAdapter, named?: string): Promise<VaultSummary> {
	const vaults = await readVaults(storage);
	if (vaults.length === 0) {
		throw new Error("There's no vault on this device yet. Create one with `bramble init`.");
	}
	if (named) return findVault(vaults, named);
	const chosen = await selectedVault(storage);
	if (!chosen) {
		const list = vaults.map((v) => `  ${v.name}`).join("\n");
		throw new Error(
			`This device has more than one vault. Pick one with --vault, or \`bramble select\`:\n${list}`,
		);
	}
	return chosen;
}
