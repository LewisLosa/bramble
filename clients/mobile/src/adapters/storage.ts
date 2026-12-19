import { Capacitor } from "@capacitor/core";
import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";
import { Preferences } from "@capacitor/preferences";
import type { StorageAdapter } from "@core/index";
import { base64ToBytes, bytesToBase64 } from "@core/util/bytes";
import {
	addVault,
	EMPTY_REGISTRY,
	parseRegistry,
	VAULT_REGISTRY_KEY,
	type VaultRecord,
	type VaultRegistry,
} from "@core/vault/vault-registry";
import { nativeFileCrypto } from "../native-crypto";
import { pathFromUri } from "./paths";

// POC storage: the encrypted VLT1 blob lives on the app-private native filesystem
// (Directory.Data, not webview IndexedDB which iOS evicts). Metadata rides in
// Preferences. NOTE: Preferences is NOT a secure store; once we add the biometric
// + Keychain/Keystore phase, the VEK-wrapping key moves to a secure-storage plugin.
const VAULT_FILE = "vault.vlt1";
const BACKUP_FILE = "vault.vlt1.bak";
const DIR = Directory.Data;

// Every vault is addressed by id: its blob is the file `vault-<id>.vlt1`. (A pre-namespacing vault's
// blob sat at the fixed `vault.vlt1`; the one-time migration copies it to `vault-<id>.vlt1`.)
function blobFileFor(id: string): string {
	return `vault-${id}.vlt1`;
}
function backupFileFor(id: string): string {
	return `vault-${id}.vlt1.bak`;
}
/** Where a vault's new bytes land before they take its file's place. */
function blobTempFor(id: string): string {
	return `vault-${id}.vlt1.tmp`;
}
/** Entries a vault couldn't decrypt, kept sealed beside it. */
function quarantineFileFor(id: string): string {
	return `vault-${id}.quarantine.json`;
}
/** Where a quarantine write lands before it replaces the store, so a killed write tears only this. */
function quarantineTempFor(id: string): string {
	return `vault-${id}.quarantine.json.tmp`;
}
/** A per-vault sync value's Preferences key: `meta:<base>:<id>`. */
function syncMetaKey(base: string, id: string): string {
	return `meta:${base}:${id}`;
}

// The per-vault sync keys stored in Preferences that the migration namespaces. NOT the full
// PER_VAULT_SYNC_KEYS: on mobile the Noise/Ed25519 keypairs (`sync.deviceKeypair`/`sync.signingKey`)
// live in secure storage (Keychain/Keystore), device-global, so they're left alone here - namespacing
// or deleting a legacy plaintext copy would break sync-manager's secure-store migration + the pairing.
const MOBILE_PER_VAULT_META_KEYS = ["sync.group", "sync.lastSyncedAt", "sync.deviceId"] as const;

async function fileExists(path: string): Promise<boolean> {
	try {
		await Filesystem.stat({ path, directory: DIR });
		return true;
	} catch {
		return false;
	}
}

/**
 * Put new bytes in a vault's place in one step, so a reader (Android's autofill reads the file
 * itself) gets the old vault or the new one. Not Filesystem.rename: on Android it deletes the
 * destination first, and on iOS it refuses an existing one.
 */
async function replaceVaultFile(id: string, data: string): Promise<void> {
	const from = blobTempFor(id);
	const to = blobFileFor(id);
	await Filesystem.writeFile({ path: from, directory: DIR, data });
	if (!Capacitor.isNativePlatform()) {
		await Filesystem.rename({ from, to, directory: DIR, toDirectory: DIR });
		return;
	}
	const plain = async (path: string) =>
		pathFromUri((await Filesystem.getUri({ path, directory: DIR })).uri);
	await nativeFileCrypto.replaceFile({ from: await plain(from), to: await plain(to) });
}

// Each vault's file as the plugin last read or wrote it (base64). A 2,000-entry vault is 3 MB across
// the bridge, seconds on Android with every other native call queued behind it, and one open vault
// has many readers. Only this module writes these files (the autofill services only read them). A
// write moves the generation on as it starts and as it ends, so a read that overlapped it keeps
// nothing, and nor do overlapping writes: they share the temp file, so either one's swap can carry
// the other's bytes.
const vaultFiles = new Map<string, Promise<string>>();
const generations = new Map<string, number>();
const writing = new Map<string, number>();
function nextGeneration(id: string): number {
	const generation = (generations.get(id) ?? 0) + 1;
	generations.set(id, generation);
	vaultFiles.delete(id);
	return generation;
}

async function readVaultFileFromDisk(id: string): Promise<string> {
	return (await Filesystem.readFile({ path: blobFileFor(id), directory: DIR })).data as string;
}

/** One read in flight or done per vault: readers that start together share it. */
function readVaultFile(id: string): Promise<string> {
	const known = vaultFiles.get(id);
	if (known) return known;
	const read = readVaultFileFromDisk(id);
	vaultFiles.set(id, read);
	read.catch(() => {
		if (vaultFiles.get(id) === read) vaultFiles.delete(id);
	});
	return read;
}

/** Replace a vault's file, keeping `data` as its copy only when no other write overlapped. */
async function writeVaultFile(id: string, data: string, write: () => Promise<void>): Promise<void> {
	const generation = nextGeneration(id);
	writing.set(id, (writing.get(id) ?? 0) + 1);
	let written = false;
	try {
		await write();
		written = true;
	} finally {
		// Still running: writes that started before this one, which the generation can't show.
		const others = (writing.get(id) ?? 1) - 1;
		if (others === 0) writing.delete(id);
		else writing.set(id, others);
		if (nextGeneration(id) === generation + 1 && written && others === 0) {
			vaultFiles.set(id, Promise.resolve(data));
		}
	}
}

async function readRegistry(): Promise<VaultRegistry> {
	const r = await Preferences.get({ key: `meta:${VAULT_REGISTRY_KEY}` });
	return parseRegistry(r.value ? JSON.parse(r.value) : null);
}
async function writeRegistry(reg: VaultRegistry): Promise<void> {
	await Preferences.set({ key: `meta:${VAULT_REGISTRY_KEY}`, value: JSON.stringify(reg) });
}

// One-time migration to the uniform per-vault namespace, mirroring the extension: a pre-namespacing
// vault's blob file + sync keys sat at the fixed paths; this COPIES them to their `<...>-<id>` /
// `:<id>` names (never a move - the fixed paths stay authoritative until the copy is done and the
// registry cut over), then deletes them. Crash-safe (copy -> registry cutover -> delete) and
// concurrency-safe (copies only what still exists). Memoised so it runs once. Mobile has no legacy
// FSA path. See docs/multiple-vaults.md.
let migration: Promise<void> | null = null;
function ensureMigrated(): Promise<void> {
	if (!migration) migration = runMigration();
	return migration;
}
async function runMigration(): Promise<void> {
	await migrateNamespacing();
	await reapGhostRecords();
}

// A record with neither a blob file, a recovery snapshot, nor a sync group is an orphan from a
// create/join that registered the vault but never wrote it. The picker still offers it, selecting
// it dead-ends on the first-run screen, and it can't be deleted from the UI, so reap it. Startup
// only: a vault being created is briefly in exactly this state.
async function reapGhostRecords(): Promise<void> {
	const reg = await readRegistry();
	if (reg.vaults.length === 0) return;
	const live: VaultRecord[] = [];
	for (const v of reg.vaults) {
		const enrolled =
			(await Preferences.get({ key: syncMetaKey("sync.group", v.id) })).value != null;
		// The snapshot counts: a crash mid-write can leave one recoverable via restoreVaultFromBackup.
		if (
			enrolled ||
			(await fileExists(blobFileFor(v.id))) ||
			(await fileExists(backupFileFor(v.id)))
		) {
			live.push(v);
		}
	}
	if (live.length !== reg.vaults.length) await writeRegistry({ vaults: live });
}

async function migrateNamespacing(): Promise<void> {
	const rawStr = (await Preferences.get({ key: `meta:${VAULT_REGISTRY_KEY}` })).value;
	if (rawStr != null) {
		// A registry exists. Finish namespacing a vault it still points at the fixed paths via the
		// retired `legacyBlobVaultId` (raw-read; parseRegistry strips it).
		const raw = JSON.parse(rawStr) as { legacyBlobVaultId?: unknown };
		const flatId = typeof raw.legacyBlobVaultId === "string" ? raw.legacyBlobVaultId : null;
		if (flatId == null) return; // already uniform
		await copyFlatVaultToNamespaced(flatId);
		await writeRegistry(parseRegistry(raw)); // cutover: registry without legacyBlobVaultId
		await deleteFlatVaultKeys();
		return;
	}
	if (!(await fileExists(VAULT_FILE))) {
		await writeRegistry(EMPTY_REGISTRY);
		return;
	}
	const id = crypto.randomUUID();
	await copyFlatVaultToNamespaced(id);
	await writeRegistry(addVault(EMPTY_REGISTRY, { id, label: "", createdAt: Date.now() }));
	await deleteFlatVaultKeys();
}

async function copyFileIfExists(from: string, to: string): Promise<void> {
	if (!(await fileExists(from))) return;
	const r = await Filesystem.readFile({ path: from, directory: DIR });
	await Filesystem.writeFile({ path: to, directory: DIR, data: r.data as string });
}

/** Copy a pre-namespacing vault's fixed-path blob (+ snapshot) and sync keys to their `<...>-<id>` /
 * `:<id>` names. Copies only what still exists, so a racing context can't clobber a namespaced value
 * once it deleted the fixed one. Preserves values byte-for-byte, so the sync identity stays paired. */
async function copyFlatVaultToNamespaced(id: string): Promise<void> {
	await copyFileIfExists(VAULT_FILE, blobFileFor(id));
	await copyFileIfExists(BACKUP_FILE, backupFileFor(id));
	for (const base of MOBILE_PER_VAULT_META_KEYS) {
		const v = (await Preferences.get({ key: `meta:${base}` })).value;
		if (v != null) await Preferences.set({ key: syncMetaKey(base, id), value: v });
	}
}

/** Delete the fixed-path blob, snapshot, and sync keys after the cutover. Best-effort: any left
 * behind are unread orphans. */
async function deleteFlatVaultKeys(): Promise<void> {
	if (await fileExists(VAULT_FILE))
		await Filesystem.deleteFile({ path: VAULT_FILE, directory: DIR });
	if (await fileExists(BACKUP_FILE))
		await Filesystem.deleteFile({ path: BACKUP_FILE, directory: DIR });
	for (const base of MOBILE_PER_VAULT_META_KEYS) await Preferences.remove({ key: `meta:${base}` });
}

/** Keys an open screen is watching. The automatic backup run writes `backup.targets` from outside
 * React, so without this the settings screen showed a finished backup only after a reopen. */
const metaListeners = new Map<string, Set<() => void>>();
const notifyMeta = (key: string) => {
	for (const cb of metaListeners.get(key) ?? []) cb();
};

/** Told after a vault's file is written, by a local edit or a merge alike: the mailbox's cue. */
const vaultWritten = new Set<(vaultId: string) => void>();
export function onVaultWritten(cb: (vaultId: string) => void): () => void {
	vaultWritten.add(cb);
	return () => vaultWritten.delete(cb);
}

export const mobileStorage: StorageAdapter = {
	async hasVaultHandle(vaultId) {
		await ensureMigrated();
		const reg = await readRegistry();
		if (vaultId != null) return fileExists(blobFileFor(vaultId));
		return reg.vaults.length > 0;
	},
	async readVaultBlob(vaultId) {
		await ensureMigrated();
		const targetId = vaultId ?? (await readRegistry()).vaults[0]?.id;
		if (targetId == null) throw new Error("no vault stored");
		return base64ToBytes(await readVaultFile(targetId));
	},
	async writeVaultBlob(blob, vaultId) {
		await ensureMigrated();
		const reg = await readRegistry();
		// An id-less write is only unambiguous when there is exactly one vault it could mean. With
		// several registered, falling back to vaults[0] was a guess, and a wrong guess writes one
		// vault's bytes over another vault's file — the amplifier behind issue #27, where the
		// overwritten file's slots then wrapped a key its entries were no longer sealed under.
		// Refuse instead: every real caller either passes an id or goes through the vault-scoped
		// storage in useVaultRegistry, which supplies the active one.
		if (vaultId == null && reg.vaults.length > 1) {
			throw new Error("writeVaultBlob: no vault id, and several vaults are registered");
		}
		// The single-vault fallback stays for installs that predate ids being threaded through.
		const targetId = vaultId ?? reg.vaults[0]?.id;
		// Never mint a registry record here: a blind write with an empty registry means the caller
		// lost its vault id, and registering one strands a vault the UI can't open or delete.
		if (targetId == null) throw new Error("writeVaultBlob: no vault id, and no vault registered");
		const path = blobFileFor(targetId);
		// Taken before the write starts: once it has, only the disk says what was there.
		const previous = vaultFiles.get(targetId);
		const data = bytesToBase64(blob);
		await writeVaultFile(targetId, data, async () => {
			// Snapshot the previous good bytes, for restoreVaultFromBackup.
			if (await fileExists(path)) {
				const fromDisk = () => readVaultFileFromDisk(targetId);
				const cur = await (previous ? previous.catch(fromDisk) : fromDisk());
				await Filesystem.writeFile({ path: backupFileFor(targetId), directory: DIR, data: cur });
			}
			await replaceVaultFile(targetId, data);
		});
		for (const cb of vaultWritten) cb(targetId);
	},
	/** The recovery snapshot's bytes, without touching the live file. See StorageAdapter. */
	async readVaultBackup(vaultId) {
		await ensureMigrated();
		const reg = await readRegistry();
		const targetId = vaultId ?? (reg.vaults.length === 1 ? reg.vaults[0]?.id : undefined);
		if (targetId == null) return null;
		const bakPath = backupFileFor(targetId);
		if (!(await fileExists(bakPath))) return null;
		const bak = await Filesystem.readFile({ path: bakPath, directory: DIR });
		return base64ToBytes(bak.data as string);
	},
	async restoreVaultFromBackup(vaultId) {
		await ensureMigrated();
		const reg = await readRegistry();
		const targetId = vaultId ?? reg.vaults[0]?.id;
		if (targetId == null) return false;
		const bakPath = backupFileFor(targetId);
		if (!(await fileExists(bakPath))) return false;
		const bak = (await Filesystem.readFile({ path: bakPath, directory: DIR })).data as string;
		await writeVaultFile(targetId, bak, () => replaceVaultFile(targetId, bak));
		return true;
	},
	async readQuarantine(vaultId) {
		if (!vaultId) throw new Error("readQuarantine needs a vault id");
		await ensureMigrated();
		// The temp file only stands in when a write was killed between removing the store and the rename.
		for (const path of [quarantineFileFor(vaultId), quarantineTempFor(vaultId)]) {
			if (!(await fileExists(path))) continue;
			const r = await Filesystem.readFile({ path, directory: DIR, encoding: Encoding.UTF8 });
			return r.data as string;
		}
		return null;
	},
	async writeQuarantine(json, vaultId) {
		if (!vaultId) throw new Error("writeQuarantine needs a vault id");
		await ensureMigrated();
		const path = quarantineFileFor(vaultId);
		const temp = quarantineTempFor(vaultId);
		await Filesystem.writeFile({ path: temp, directory: DIR, data: json, encoding: Encoding.UTF8 });
		// Removed first, so the rename never depends on the platform overwriting an existing file.
		if (await fileExists(path)) await Filesystem.deleteFile({ path, directory: DIR });
		await Filesystem.rename({ from: temp, to: path, directory: DIR, toDirectory: DIR });
	},
	/** Delete a vault's blob file, recovery snapshot and quarantine. Idempotent (missing files are skipped). */
	async deleteVaultBlob(vaultId) {
		await ensureMigrated();
		const path = blobFileFor(vaultId);
		const bak = backupFileFor(vaultId);
		nextGeneration(vaultId);
		try {
			if (await fileExists(path)) await Filesystem.deleteFile({ path, directory: DIR });
		} finally {
			nextGeneration(vaultId);
		}
		if (await fileExists(bak)) await Filesystem.deleteFile({ path: bak, directory: DIR });
		for (const other of [
			blobTempFor(vaultId),
			quarantineFileFor(vaultId),
			quarantineTempFor(vaultId),
		]) {
			if (await fileExists(other)) await Filesystem.deleteFile({ path: other, directory: DIR });
		}
	},

	// Meta reads/writes gate on the migration too: the registry lives here, so a read that skipped
	// it could hand the UI a pre-reap registry, and a write racing it could be clobbered by the
	// fresh-install `writeRegistry(EMPTY_REGISTRY)`. (runMigration uses Preferences directly, so
	// this can't recurse.)
	async getMeta<T>(key: string): Promise<T | undefined> {
		await ensureMigrated();
		const r = await Preferences.get({ key: `meta:${key}` });
		return r.value ? (JSON.parse(r.value) as T) : undefined;
	},
	async setMeta<T>(key: string, value: T): Promise<void> {
		await ensureMigrated();
		await Preferences.set({ key: `meta:${key}`, value: JSON.stringify(value) });
		notifyMeta(key);
	},
	async removeMeta(key: string): Promise<void> {
		await Preferences.remove({ key: `meta:${key}` });
		notifyMeta(key);
	},
	subscribeMeta(key: string, callback: () => void): () => void {
		const set = metaListeners.get(key) ?? new Set();
		metaListeners.set(key, set);
		set.add(callback);
		return () => {
			set.delete(callback);
			if (set.size === 0) metaListeners.delete(key);
		};
	},
};
