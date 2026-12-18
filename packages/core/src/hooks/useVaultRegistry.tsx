import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useState,
} from "react";
import { markFreshInstall } from "../app/whats-new";
import { usePlatform } from "../context/PlatformContext";
import { syncKeyFor } from "../sync/sync-keys";
import type { VaultColor } from "../vault/vault-colors";
import {
	addVault,
	EMPTY_REGISTRY,
	hideVault,
	listedVaults,
	parseRegistry,
	recolorVault,
	removeVault,
	renameVault,
	repaletteVault,
	VAULT_REGISTRY_KEY,
	type VaultRecord,
	type VaultRegistry,
} from "../vault/vault-registry";

export interface VaultRegistryValue {
	/** True once the registry has been read from storage. */
	ready: boolean;
	/** The vaults to show: not one a combine took off the list. */
	vaults: VaultRecord[];
	/** The first registered vault, hidden or not, as the background reckons it. */
	defaultVaultId: string | undefined;
	/** The vault the app currently operates on, or undefined before it resolves (callers that omit an
	 * id then fall back to the first/only vault). */
	activeId: string | undefined;
	/**
	 * The per-vault storage key for a flat sync key (e.g. `"sync.group"`), namespaced to the active
	 * vault as `<key>:<id>`. Resolves against the active vault, falling back to the first vault
	 * before one is selected.
	 */
	syncKey: (flatKey: string) => string;
	/** Select which vault to operate on (one vault is active at a time). */
	selectVault: (id: string) => void;
	/** Clear the active selection so the picker is shown again (e.g. "switch vault"). */
	clearSelection: () => void;
	/** Register a new empty vault record and select it; returns its id. The blob is written separately. */
	createRecord: (label?: string, color?: VaultColor) => Promise<string>;
	// rename/remove take no target id: they only ever act on the active vault, so a vault
	// can never rename or delete another vault.
	/** Rename the active vault (write-through to storage). */
	rename: (label: string) => Promise<void>;
	/** Set or clear the active vault's cached colour. */
	recolor: (color: VaultColor | undefined) => Promise<void>;
	/** Set or clear the active vault's cached palette. */
	repalette: (palette: string | undefined) => Promise<void>;
	// Low-level state cleanup, NOT a delete: forget the active vault's registry record and
	// deselect it. It does not erase the blob and does not re-authenticate. The only place a
	// vault is actually deleted is useVault.deleteVault(), which re-auths, erases the blob,
	// then calls this. Do not call it directly to delete a vault.
	/** Forget the active vault's registry record (state only; no blob delete, no re-auth). */
	dropActiveRecord: () => Promise<void>;
	/** Re-read the registry from storage (after a create/rename/delete elsewhere). */
	refresh: () => Promise<void>;
	/** Take a vault off the lists (local to this device). Reads storage fresh, since a join has
	 * usually just added a record this render has not seen. */
	hide: (id: string, copy: { blobHash: string; into: string }) => Promise<void>;
	/** Forget the record of a vault deleteEmptyVault has erased. Never the active one: that is
	 * dropActiveRecord's, behind a re-auth. */
	forgetEmptyRecord: (id: string) => Promise<void>;
	/** Forget the record of a closed vault deleteLockedVault has erased, the selected one
	 * included (deselecting it as dropActiveRecord does). */
	forgetRecord: (id: string) => Promise<void>;
}

// Value when no provider is mounted (e.g. isolated hook tests): the registry is "ready"
// and empty with no active id, so consumers resolve to the single/default vault via the
// storage adapter's id-omitted path. Keeps VaultProvider usable without this provider.
const DEFAULT: VaultRegistryValue = {
	ready: true,
	vaults: [],
	defaultVaultId: undefined,
	activeId: undefined,
	syncKey: (k) => k,
	selectVault: () => {},
	clearSelection: () => {},
	createRecord: async () => "",
	rename: async () => {},
	recolor: async () => {},
	repalette: async () => {},
	dropActiveRecord: async () => {},
	refresh: async () => {},
	hide: async () => {},
	forgetEmptyRecord: async () => {},
	forgetRecord: async () => {},
};

const VaultRegistryContext = createContext<VaultRegistryValue>(DEFAULT);

/** The vault to select with no choice made: the only one, since the router skips the picker for it. */
const soleVaultId = (reg: VaultRegistry) => {
	const listed = listedVaults(reg);
	return listed.length === 1 ? listed[0]?.id : undefined;
};

export function useVaultRegistry(): VaultRegistryValue {
	return useContext(VaultRegistryContext);
}

/** Loads the device-local vault registry and tracks which vault is active. */
export function VaultRegistryProvider({
	children,
	// A detached window boots pointed at the vault the popup was on; see PopOutHandoff.vaultId.
	initialActiveId,
}: {
	children: ReactNode;
	initialActiveId?: string;
}) {
	const { storage, shell } = usePlatform();
	const [ready, setReady] = useState(false);
	const [registry, setRegistry] = useState<VaultRegistry>(EMPTY_REGISTRY);
	const [activeId, setActiveId] = useState<string | undefined>(initialActiveId);

	const refresh = useCallback(async () => {
		const reg = parseRegistry(await storage.getMeta(VAULT_REGISTRY_KEY));
		setRegistry(reg);
		// Restore the unlocked vault on reopen: while a vault is unlocked its id is recorded
		// (shell.setActiveVault), so jump straight to it instead of the picker. Otherwise
		// auto-select only when there's exactly one vault; several with none unlocked -> picker.
		const unlocked = (await shell?.getActiveVault?.()) ?? null;
		const restore = unlocked && reg.vaults.some((v) => v.id === unlocked) ? unlocked : undefined;
		setActiveId((cur) => cur ?? restore ?? soleVaultId(reg));
		setReady(true);
	}, [storage, shell]);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	const selectVault = useCallback((id: string) => setActiveId(id), []);
	const clearSelection = useCallback(() => setActiveId(undefined), []);

	// Namespace a flat sync key to the active vault (fallback: the first/only vault, before one is
	// selected). Every vault's sync value lives at `<key>:<id>`.
	const syncKey = useCallback(
		(flatKey: string) => {
			const v = activeId ?? listedVaults(registry)[0]?.id;
			return v ? syncKeyFor(flatKey, v) : flatKey;
		},
		[activeId, registry],
	);

	// Write a new registry to storage and reflect it in state.
	const persist = useCallback(
		async (next: VaultRegistry) => {
			await storage.setMeta(VAULT_REGISTRY_KEY, next);
			setRegistry(next);
		},
		[storage],
	);

	const createRecord = useCallback(
		async (label = "", color?: VaultColor) => {
			const id = crypto.randomUUID();
			// Fresh: another window's delete or add since this render would otherwise be undone, or
			// its number handed out twice.
			const current = parseRegistry(await storage.getMeta(VAULT_REGISTRY_KEY));
			// Before the registry changes, which is what has the prefs re-read it. Never in the way of
			// the vault itself: at worst a new user sees one What's new card.
			if (current.vaults.length === 0)
				await markFreshInstall(storage, shell.version ?? "").catch(() => {});
			await persist(
				addVault(current, { id, label, createdAt: Date.now(), ...(color && { color }) }),
			);
			setActiveId(id);
			return id;
		},
		[storage, shell, persist],
	);
	// rename/remove only ever act on the active vault (no target id), so a vault can never
	// rename or delete another vault.
	const rename = useCallback(
		async (label: string) => {
			if (!activeId) return;
			// Fresh: this runs from a reload after another window's rename, and this render's registry
			// may lack a vault added elsewhere.
			const current = parseRegistry(await storage.getMeta(VAULT_REGISTRY_KEY));
			await persist(renameVault(current, activeId, label));
		},
		[storage, persist, activeId],
	);
	const cacheOnActive = useCallback(
		async (update: (reg: VaultRegistry, id: string) => VaultRegistry) => {
			if (!activeId) return;
			const current = parseRegistry(await storage.getMeta(VAULT_REGISTRY_KEY));
			await persist(update(current, activeId));
		},
		[storage, persist, activeId],
	);
	const recolor = useCallback(
		(color: VaultColor | undefined) => cacheOnActive((reg, id) => recolorVault(reg, id, color)),
		[cacheOnActive],
	);
	const repalette = useCallback(
		(palette: string | undefined) => cacheOnActive((reg, id) => repaletteVault(reg, id, palette)),
		[cacheOnActive],
	);
	// State only: forget the active vault's record and deselect it (selecting the only vault left,
	// as on launch). The blob is erased by
	// useVault.deleteVault() (after re-auth), which then calls this. Not a standalone delete.
	const dropActiveRecord = useCallback(async () => {
		if (!activeId) return;
		const next = removeVault(parseRegistry(await storage.getMeta(VAULT_REGISTRY_KEY)), activeId);
		await persist(next);
		setActiveId(soleVaultId(next));
	}, [storage, persist, activeId]);

	const hide = useCallback(
		async (id: string, copy: { blobHash: string; into: string }) => {
			const current = parseRegistry(await storage.getMeta(VAULT_REGISTRY_KEY));
			await persist(hideVault(current, id, { at: Date.now(), ...copy }));
		},
		[storage, persist],
	);

	const forgetEmptyRecord = useCallback(
		async (id: string) => {
			if (id === activeId) return;
			const current = parseRegistry(await storage.getMeta(VAULT_REGISTRY_KEY));
			await persist(removeVault(current, id));
		},
		[activeId, storage, persist],
	);

	const forgetRecord = useCallback(
		async (id: string) => {
			const next = removeVault(parseRegistry(await storage.getMeta(VAULT_REGISTRY_KEY)), id);
			await persist(next);
			// As on launch: with none chosen (the picker clears the choice) the one left is the one
			// to unlock, since the router skips the picker for it (#270).
			setActiveId((cur) => (cur === undefined || cur === id ? soleVaultId(next) : cur));
		},
		[storage, persist],
	);

	const value = useMemo<VaultRegistryValue>(
		() => ({
			ready,
			vaults: listedVaults(registry),
			defaultVaultId: registry.vaults[0]?.id,
			activeId,
			syncKey,
			selectVault,
			clearSelection,
			createRecord,
			rename,
			recolor,
			repalette,
			dropActiveRecord,
			refresh,
			hide,
			forgetEmptyRecord,
			forgetRecord,
		}),
		[
			ready,
			registry,
			activeId,
			syncKey,
			selectVault,
			clearSelection,
			createRecord,
			rename,
			recolor,
			repalette,
			dropActiveRecord,
			refresh,
			hide,
			forgetEmptyRecord,
			forgetRecord,
		],
	);

	return <VaultRegistryContext.Provider value={value}>{children}</VaultRegistryContext.Provider>;
}

// Moved to vault/scoped-storage, which has no React in it; kept here for the callers that import it
// from this hook.
export { makeVaultScopedStorage } from "../vault/scoped-storage";
