// The open vault, headless: what useVault does for the apps, for one vault at a time, through the
// same core functions (vault/open-vault, vault/erase-vault, vault/entry-mutations, backup/restore).
// The agent keeps one of these; every command goes through it.

import type { CryptoAdapter } from "@core/adapters/crypto";
import type { StorageAdapter } from "@core/adapters/storage";
import { buildBackup } from "@core/backup/archive";
import {
	checkBackupPassword,
	commitRestore,
	type PickedBackup,
	readPickedBackup,
} from "@core/backup/restore";
import type { RandomAccessSource } from "@core/backup/zip";
import type { Entry, EntryData } from "@core/hooks/useVault";
import { openBrambleFile } from "@core/import/bramble";
import type { ImportParserContext, ImportResult } from "@core/import/types";
import { emptyEntriesPayload, type HybridClock } from "@core/sync";
import { DEVICE_ID_KEY, ensureDeviceId, makeClock } from "@core/sync/device-clock";
import { syncKeyFor } from "@core/sync/sync-keys";
import { liveFiles } from "@core/sync/vault-merge";
import { bytesToBase64 } from "@core/util/bytes";
import { buildVaultBytes, wrapPasswordSlot, wrapRecoverySlot } from "@core/vault/build-vault";
import {
	createEntryMutations,
	type EntryMutations,
	type VaultEntries,
	vaultEntriesFromPayload,
} from "@core/vault/entry-mutations";
import { eraseVaultData } from "@core/vault/erase-vault";
import { makeReadDecodedBlob, openEntries } from "@core/vault/open-vault";
import { generateRecoveryCode, normalizeRecoveryCode } from "@core/vault/recovery-code";
import { makeVaultScopedStorage } from "@core/vault/scoped-storage";
import { makeSlotGuard } from "@core/vault/slot-mark";
import { visibleEntries } from "@core/vault/visible";
import { findPasswordSlot, verifierPrefix } from "@core/vault-format";
import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { CliError } from "../i18n";
import {
	addVaultRecord,
	forgetVaultRecord,
	readVaults,
	selectVault,
	type VaultSummary,
} from "./vaults";

interface Open {
	vault: VaultSummary;
	state: VaultEntries;
	mutations: EntryMutations;
	/** Its live attachments when opened. This app keeps none, so what would read the whole vault
	 * refuses rather than leave them out. */
	attachments: number;
}

export interface RestoreReport {
	/** Attachments the backup carried that this app has nowhere to keep; the vault still lists them. */
	attachmentsNotKept: number;
}

/** Thrown for a wrong master password, so callers can tell it from every other failure. */
export class WrongPasswordError extends CliError {
	constructor() {
		super(msg`Incorrect master password`);
	}
}

export class VaultSession {
	#open: Open | undefined;
	#stateListeners = new Set<(locked: boolean) => void>();
	/** Each vault's clock, one per vault, so sync's enrollment and this session's edits share it. */
	#clocks = new Map<string, Promise<HybridClock>>();

	constructor(
		private readonly storage: StorageAdapter,
		private readonly crypto: CryptoAdapter,
	) {}

	/** The open vault, or undefined while locked. */
	get open(): VaultSummary | undefined {
		return this.#open?.vault;
	}

	/** Told true when the open vault locks, false when one opens: transitions only, so reading
	 * the same vault again says nothing, and switching vaults is a lock, then an unlock. */
	onVaultState(cb: (locked: boolean) => void): () => void {
		this.#stateListeners.add(cb);
		return () => this.#stateListeners.delete(cb);
	}

	#tell(locked: boolean): void {
		for (const cb of this.#stateListeners) cb(locked);
	}

	#require(): Open {
		if (!this.#open) throw new CliError(msg`The vault is locked.`);
		return this.#open;
	}

	async #summary(id: string): Promise<VaultSummary> {
		const found = (await readVaults(this.storage)).find((v) => v.id === id);
		if (!found) throw new CliError(msg`That vault is no longer on this device.`);
		return found;
	}

	/** A new vault, as the apps make one: a password slot and an emergency-code slot. Left open. */
	async create(
		label: string,
		password: string,
	): Promise<{ vault: VaultSummary; emergencyCode: string }> {
		await this.lock();
		const id = await addVaultRecord(this.storage, label.trim());
		try {
			await this.crypto.generateVek();
			const emergencyCode = generateRecoveryCode();
			const slots = [
				await wrapPasswordSlot(this.crypto, password),
				await wrapRecoverySlot(this.crypto, normalizeRecoveryCode(emergencyCode)),
			];
			const bytes = await buildVaultBytes(this.crypto, slots, emptyEntriesPayload());
			await this.storage.writeVaultBlob(bytes, id);
			await this.#opened(await this.#summary(id));
			return { vault: await this.#summary(id), emergencyCode };
		} catch (e) {
			await this.crypto.lock().catch(() => {});
			await this.storage.deleteVaultBlob(id).catch(() => {});
			await forgetVaultRecord(this.storage, id).catch(() => {});
			throw e;
		}
	}

	/**
	 * A new vault from a backup file, as the apps' Restore screen makes one, opened with the master
	 * password the vault had when it was backed up. Left open.
	 */
	async restore(
		source: RandomAccessSource,
		label: string,
		password: string,
	): Promise<{ vault: VaultSummary; report: RestoreReport }> {
		const read = await readPickedBackup(source);
		if (!read.ok) throw new CliError(PICK_FAILURES[read.reason]);
		const picked: PickedBackup = read.picked;
		if (!(await checkBackupPassword(this.crypto, picked, password))) throw new WrongPasswordError();
		await this.lock();
		let id = "";
		const outcome = await commitRestore(
			{
				// Always a new vault beside any already here, so nothing existing is touched.
				hasVault: true,
				createRecord: async (name) => {
					id = await addVaultRecord(this.storage, name ?? "");
					return id;
				},
				writeVaultBlob: (bytes, vaultId) => this.storage.writeVaultBlob(bytes, vaultId),
				unlock: async () => {},
			},
			picked,
			password,
			label,
		);
		const vault = await this.#summary(id);
		if (!(await this.unlock(vault, password))) throw new WrongPasswordError();
		return { vault, report: { attachmentsNotKept: outcome.unstorable } };
	}

	/** False for a wrong password. */
	async unlock(vault: VaultSummary, password: string): Promise<boolean> {
		await this.lock();
		const { readDecodedBlob } = this.#reader(vault.id);
		const { blob } = await readDecodedBlob();
		const slot = findPasswordSlot(blob);
		if (!slot) throw new CliError(msg`This vault has no master password set.`);
		const ok = await this.crypto.unwrapVekPassword({
			password,
			saltB64: bytesToBase64(slot.salt),
			slotIdB64: bytesToBase64(slot.slotId),
			verifierB64: bytesToBase64(slot.verifier),
			wrapIvB64: bytesToBase64(slot.wrapIv),
			wrappedVekB64: bytesToBase64(slot.wrappedVek),
			magicVersion: verifierPrefix(),
		});
		if (!ok) return false;
		try {
			await this.#opened(vault);
		} catch (e) {
			await this.lock();
			throw e;
		}
		return true;
	}

	/** Reads the open vault again: another process (the desktop app) wrote it since. */
	async reload(): Promise<void> {
		const open = this.#open;
		if (open) await this.#opened(open.vault);
	}

	async lock(): Promise<void> {
		const was = this.#open;
		this.#open = undefined;
		await this.crypto.lock();
		if (was) this.#tell(true);
	}

	/** Removes a vault from this device, as the apps do from the unlock screen. */
	async remove(vault: VaultSummary): Promise<void> {
		if (this.#open?.vault.id === vault.id) await this.lock();
		await eraseVaultData({ storage: this.storage, prefKeys: [] }, vault.id);
		await forgetVaultRecord(this.storage, vault.id);
	}

	/** The open vault's entries, as the apps list them (no unlock-key entries). */
	entries(): Entry[] {
		return visibleEntries(this.#require().state.entries);
	}

	async add(data: EntryData): Promise<Entry> {
		const open = this.#require();
		const before = new Set(open.state.entries.map((e) => e.id));
		open.state = await open.mutations.add(open.state, data);
		const added = open.state.entries.find((e) => !before.has(e.id));
		if (!added) throw new CliError(msg`The entry wasn't saved.`);
		return added;
	}

	async update(id: string, data: EntryData): Promise<Entry> {
		const open = this.#require();
		open.state = await open.mutations.update(open.state, id, data);
		const updated = open.state.entries.find((e) => e.id === id);
		if (!updated) throw new CliError(msg`The entry wasn't saved.`);
		return updated;
	}

	async delete(id: string): Promise<void> {
		const open = this.#require();
		open.state = await open.mutations.remove(open.state, id);
	}

	/** Entries from an import, in one write, as the apps' importEntries makes them. */
	async importMany(items: EntryData[]): Promise<void> {
		const open = this.#require();
		open.state = await open.mutations.importMany(open.state, items);
	}

	/** What core's importers ask of the platform: turning another manager's passkey into ours. */
	importContext(): ImportParserContext {
		return { passkeyImportPkcs8: (pkcs8) => this.crypto.passkeyImportPkcs8(pkcs8) };
	}

	/**
	 * A Bramble export or backup, opened to merge into the open vault, as the apps' Import does.
	 * Null for a wrong password. Its attachments come back described by nothing: this app keeps
	 * none, so they are only counted.
	 */
	async openBramble(source: RandomAccessSource, password: string): Promise<ImportResult | null> {
		const open = this.#require();
		return openBrambleFile(
			{
				crypto: this.crypto,
				describe: async () => ({ name: "attachment", mime: "application/octet-stream" }),
				held: new Set(open.state.entries.map((e) => e.id)),
			},
			source,
			password,
		);
	}

	/** The open vault's live attachments (see `Open.attachments`). */
	attachments(): number {
		return this.#require().attachments;
	}

	/**
	 * The open vault as a backup file, as the apps' Export writes one: its sealed bytes, under its
	 * master password. Only for a vault without attachments, which this app can't add.
	 */
	async backup(): Promise<Uint8Array> {
		const open = this.#require();
		const { storage } = this.#reader(open.vault.id);
		const { body } = await buildBackup({
			vault: await storage.readVaultBlob(),
			blobs: null,
			decryptWithVek: (iv, ct) => this.crypto.decryptWithVek(iv, ct),
		});
		return body.read(0, body.size);
	}

	/** Whether `password` is the open vault's master password, as the apps check it again before
	 * an export that leaves it. */
	async checkPassword(password: string): Promise<boolean> {
		const { readDecodedBlob } = this.#reader(this.#require().vault.id);
		const slot = findPasswordSlot((await readDecodedBlob()).blob);
		if (!slot) return false;
		return this.crypto.verifyPasswordSlot({
			password,
			saltB64: bytesToBase64(slot.salt),
			slotIdB64: bytesToBase64(slot.slotId),
			verifierB64: bytesToBase64(slot.verifier),
			magicVersion: verifierPrefix(),
		});
	}

	#reader(vaultId: string) {
		const scoped = makeVaultScopedStorage(this.storage, vaultId);
		// No slot marks: there is no protected store to keep them in, so the guard keeps none.
		const guard = makeSlotGuard(scoped, undefined, vaultId);
		return {
			storage: guard.storage,
			readDecodedBlob: makeReadDecodedBlob({ storage: guard.storage, slotGuard: guard }),
		};
	}

	#clock(vaultId: string): Promise<HybridClock> {
		let clock = this.#clocks.get(vaultId);
		if (!clock) {
			const key = syncKeyFor(DEVICE_ID_KEY, vaultId);
			clock = ensureDeviceId(
				() => this.storage.getMeta<string>(key),
				(_k, v) => this.storage.setMeta<string>(key, v),
			).then(makeClock);
			clock.catch(() => this.#clocks.delete(vaultId));
			this.#clocks.set(vaultId, clock);
		}
		return clock;
	}

	// ---- for sync (src/sync/host.ts) ----

	/** A vault's clock. */
	clock(vaultId: string): Promise<HybridClock> {
		return this.#clock(vaultId);
	}

	/** Give a vault a new device id, as a join does so a device added again never reuses one. */
	async rotateDeviceId(vaultId: string, id: string): Promise<void> {
		await this.storage.setMeta(syncKeyFor(DEVICE_ID_KEY, vaultId), id);
		this.#clocks.delete(vaultId);
	}

	readDecodedBlob(vaultId: string) {
		return this.#reader(vaultId).readDecodedBlob();
	}

	/** The open vault's entries as stored, for an invite to send. */
	entriesPayload() {
		return this.#require().mutations.readEntriesPayload();
	}

	/** The open vault's synced settings: the names given to devices, for one. */
	settings() {
		return this.#open?.state.settings;
	}

	/** Write one of the open vault's synced settings, stamped from this device's clock, as the apps'
	 * settings do; null clears it. It reaches the other devices with the vault. */
	async setSetting(key: string, value: unknown | null): Promise<void> {
		const open = this.#require();
		open.state = await open.mutations.setSetting(open.state, key, value);
	}

	summary(vaultId: string): Promise<VaultSummary> {
		return this.#summary(vaultId);
	}

	async #opened(vault: VaultSummary): Promise<void> {
		const { storage, readDecodedBlob } = this.#reader(vault.id);
		const clock = await this.#clock(vault.id);
		const opened = await openEntries(
			{ crypto: this.crypto, storage, readDecodedBlob, clock: async () => clock },
			vault.id,
		);
		if (!opened) throw new CliError(msg`The vault didn't open.`);
		const base = vaultEntriesFromPayload(opened.payload ?? emptyEntriesPayload(), opened.decrypted);
		const mutations = createEntryMutations({
			crypto: this.crypto,
			storage,
			// No autofill here: nothing fills pages from a terminal.
			autofill: { setIndex: async () => {} },
			readDecodedBlob,
			clock: async () => clock,
		});
		const attachments = opened.payload ? liveFiles(opened.payload).length : 0;
		const was = this.#open?.vault.id;
		this.#open = { vault, state: { ...base, diskSeen: opened.diskSeen }, mutations, attachments };
		if (was !== vault.id) this.#tell(false);
		await selectVault(this.storage, vault.id);
	}
}

const PICK_FAILURES: Record<"not-a-backup" | "damaged" | "no-password", MessageDescriptor> = {
	"not-a-backup": msg`That file isn't a Bramble backup.`,
	damaged: msg`That backup file is damaged and can't be read.`,
	"no-password": msg`That backup has no master password to open it with.`,
};
