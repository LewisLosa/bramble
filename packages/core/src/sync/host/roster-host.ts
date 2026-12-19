// Ongoing device sync: keeping a vault in step with its group after enrollment, for any app that
// hosts it (docs/sync-host.md). A roster-authenticated mesh session exchanges entry payloads and
// merges them into the local blob. Runs while unlocked and enrolled, stops on lock, because a merge
// cannot decrypt anything without the vault's key.
//
// Almost everything here is pinning of one kind or another, and all of it descends from issue
// #27: one process-global VEK plus several vaults means a merge that reads one vault and writes
// another produces a file whose slots wrap a key that cannot open it. Neither the master password
// nor the recovery code recovers from that. So a session is bound to a single vault id for its
// whole life, merges are serialised, and a merge that outlives its session is dropped rather than
// written.

import type { CryptoAdapter } from "../../adapters/crypto";
import type { SlotMarkAdapter } from "../../adapters/slot-marks";
import type { StorageAdapter } from "../../adapters/storage";
import type { BlobStore } from "../../vault/blob-store";
import { createEntriesBlobStore } from "../../vault/entries-blob";
import { checkSlotMark } from "../../vault/slot-mark";
import { parseRegistry, VAULT_REGISTRY_KEY } from "../../vault/vault-registry";
import { decodeVaultBlob } from "../../vault-format";
import { SYNC_LAST_SYNCED_KEY } from "..";
import { admissionStore, liveWaiting, WaitingListSchema, waitingSigKeys } from "../admission-store";
import { applyRemotePayload, createVaultSyncPort, type VaultSyncPort } from "../apply-remote";
import { blobArrived } from "../blob-arrivals";
import { answerBlobStatus } from "../blob-status";
import { ensureDeviceId, makeClock } from "../device-clock";
import {
	decodeEntriesPayload,
	type EntriesPayload,
	encodeEntriesPayload,
} from "../entries-payload";
import { mergeRosterIntoGroup, withSyncGroupLock } from "../group-lock";
import type { HybridClock } from "../hlc";
import { decodeRoster, encodeRoster, mayEnroll, mergeRosters, type RosterPayload } from "../roster";
import { noteSyncStart, syncKeyFor } from "../sync-keys";
import {
	type BlobSyncSession,
	type BlobSyncWasm,
	startBlobSync,
	wantedFromPayload,
} from "../transport/blob-sync";
import type { MeshSession, PeerSource } from "../transport/peer-session";
import { relayOrDefault } from "../transport/relay-url";
import {
	judgeRosterEnvelope,
	type RosterSyncWasm,
	startRosterSync,
} from "../transport/roster-sync";
import type { SyncBus } from "./bus";

export const GROUP_KEY = "sync.group";
export const RELAY_KEY = "sync.relay";
export const ICE_KEY = "sync.iceUrl";
export const ACTIVE_VAULT_KEY = "active-vault";

export interface GroupConfig {
	groupKey: string;
	roster: RosterPayload;
}

/** What a roster session is started with; a host's extra sessions start from the same. */
export type RosterSessionOptions = Parameters<typeof startRosterSync>[0];

export interface RosterHostDeps {
	storage: StorageAdapter;
	crypto: CryptoAdapter;
	/** The sync primitives; resolved when needed, as mobile loads them (native or WASM). */
	syncCrypto(): (RosterSyncWasm & BlobSyncWasm) | Promise<RosterSyncWasm & BlobSyncWasm>;
	/** Where the marks of each vault's unlock methods are kept; none in the CLI. */
	slotMarks?: SlotMarkAdapter;
	/** Each vault's attachment store; without it there is no file session. */
	files?: { forVault(vaultId: string): { blobs: BlobStore } };
	/** This device's Noise static keypair for a vault (desktop and mobile keep one for all). */
	deviceKeypair(vaultId: string): Promise<{ privateKey: string; publicKey: string }>;
	/** The vault that syncs, where it isn't the recorded active one (the CLI's open vault). */
	activeVaultId?(): Promise<string | undefined>;
	/** The lock state sync follows: the vault's own, or a sync gate's (sync-gate.ts). */
	onVaultStateChange(cb: (locked: boolean) => void): () => void;
	/** The lock state sync follows now; the vault's own when left out. */
	isLocked?(): Promise<boolean>;
	/** Refresh the open vault's list after a merge changed it. */
	notifyExternalChange(): void;
	bus: Pick<SyncBus, "report" | "emit">;
	/** On every unlock, before sync starts. */
	onUnlocked?(): void;
	/** Before a session starts, for the vault it will sync. */
	beforeStart?(vaultId: string): Promise<void>;
	/** After a peer's roster was merged, changed or not. */
	afterRemoteRoster?(vaultId: string): Promise<void>;
	/** Devices the relay sessions leave to another transport. */
	skipPeer?(publicKey: string): boolean;
	/** Sessions beside the relay's, started after it from the same options. */
	moreSessions?(common: RosterSessionOptions, vaultId: string): Promise<MeshSession[]>;
	/** Pipes to peers beside the relay's, for files. */
	blobSources?: PeerSource[];
}

export type RosterHost = ReturnType<typeof createRosterHost>;

export function createRosterHost(deps: RosterHostDeps) {
	const { storage, crypto, slotMarks, bus } = deps;
	/** Locked for sync: the vault, or the gate it follows (the other app syncs). */
	const isLocked = async () => (await crypto.isLocked()) || ((await deps.isLocked?.()) ?? false);
	const { report, emit } = bus;

	/**
	 * The vault sync targets: the active one the app recorded, else the only one there is.
	 *
	 * With several vaults registered and no recorded active id there is no safe answer, so this
	 * returns undefined rather than guessing the first: guessing points sync at a vault the user is
	 * not in, which is how a merge sealed under one vault's key landed in another's file.
	 */
	async function activeVaultId(): Promise<string | undefined> {
		if (deps.activeVaultId) return deps.activeVaultId();
		const active = await storage.getMeta<string>(ACTIVE_VAULT_KEY);
		if (active) return active;
		const registry = parseRegistry(await storage.getMeta(VAULT_REGISTRY_KEY));
		return registry.vaults.length === 1 ? registry.vaults[0]?.id : undefined;
	}

	/** The vault's sync group, if it is in one. */
	function storedGroup(vaultId: string): Promise<GroupConfig | undefined> {
		return storage.getMeta<GroupConfig>(syncKeyFor(GROUP_KEY, vaultId));
	}

	/** Ed25519 verify with a roster key; false where the sync crypto has none (an old plugin). */
	async function rosterVerify(sigKey: string, message: string, sigB64: string): Promise<boolean> {
		const syncCrypto = await deps.syncCrypto();
		return (await syncCrypto.roster_verify?.(sigKey, message, sigB64)) === true;
	}

	/**
	 * Merge a device into a vault's stored roster. Used by the enroll host to add a joiner it has
	 * just admitted, so the write does not depend on the vault window still being open.
	 *
	 * A CRDT union, so it never revokes an existing device, and idempotent with the same write from
	 * the UI: the entry is identical and the merge is order-independent.
	 */
	async function addToLocalRoster(vaultId: string, added: RosterPayload): Promise<void> {
		const key = syncKeyFor(GROUP_KEY, vaultId);
		const wrote = await withSyncGroupLock(async () => {
			const group = await storage.getMeta<GroupConfig>(key);
			if (!group) return false; // no group to add to; the invite was for a vault that has since gone
			if (!added.devices.every((device) => mayEnroll(group.roster, device))) return false;
			await storage.setMeta(key, { ...group, roster: mergeRosters(group.roster, added) });
			return true;
		});
		if (wrote) emit({ kind: "roster" });
	}

	let clockCache: { vaultId: string; clock: Promise<HybridClock> } | null = null;

	function getClock(vaultId: string): Promise<HybridClock> {
		if (clockCache?.vaultId !== vaultId) {
			clockCache = {
				vaultId,
				clock: (async () => {
					const ns = (k: string) => syncKeyFor(k, vaultId);
					const id = await ensureDeviceId(
						(k) => storage.getMeta<string>(ns(k)),
						(k, v) => storage.setMeta<string>(ns(k), v),
					);
					return makeClock(id);
				})(),
			};
		}
		return clockCache.clock;
	}

	/**
	 * The reader/writer of the on-disk entries format for ONE vault, so a remote merge writes
	 * exactly what a local edit does, into the file it read from.
	 *
	 * Pinned to `vaultId` rather than re-resolving the active vault per call, so a vault switch
	 * between a merge's read and its write cannot move the target mid-flight.
	 */
	function makeBlobStore(vaultId: string) {
		const pinned: StorageAdapter = {
			...storage,
			// Ignore any id the caller omits AND any it passes: this store serves one vault.
			writeVaultBlob: async (blob) => storage.writeVaultBlob(blob, vaultId),
		};
		return createEntriesBlobStore({
			crypto,
			storage: pinned,
			// A merge never seals new entries into a file whose unlock methods were put back.
			readDecodedBlob: async () => {
				const blob = decodeVaultBlob(await storage.readVaultBlob(vaultId));
				await checkSlotMark(slotMarks, vaultId, blob);
				return { blob };
			},
			// The backstop behind the pinning above: merges are the one writer that can be holding a
			// key belonging to a different vault, because the VEK is process-global.
			verifyVekBeforeWrite: true,
		});
	}

	/** The live sessions: the relay's, reaching phones and browsers anywhere, and any the host adds
	 * beside it. They need no coordination beyond what is here: all merge through the same
	 * serialised chain below, so two peers' payloads cannot interleave their read-modify-write of
	 * one blob. */
	let rosterSessions: MeshSession[] = [];
	/** Attachment bytes, beside entry sync, bound to the same vault as the sessions. */
	let blobSession: BlobSyncSession | null = null;
	/** The vault the live sessions sync. Null when nothing is running. */
	let sessionVaultId: string | null = null;

	// The attachment rows ask why a file hasn't arrived; only this vault's session can say.
	answerBlobStatus(async (vaultId, hashes) =>
		blobSession && sessionVaultId === vaultId ? blobSession.status(hashes) : {},
	);
	/** Bumped on every teardown or retarget. A merge captures it on entry and refuses to write if
	 * it has moved, so an apply that began before a vault switch cannot land after it. */
	let sessionGen = 0;
	/** Serialises merges, so two applies cannot interleave their read-modify-write of one blob. */
	let applyInFlight: Promise<unknown> = Promise.resolve();
	/** Entry versions refused at merge, per vault, shared by P2P and the mailbox. Cleared whenever
	 * sync stops, so a refusal that came of a transient state can't outlive the unlock it happened
	 * in. */
	const refusedByVault = new Map<string, Set<string>>();
	/** Peers rebroadcast every few seconds; stamp a vault's "last synced" at most every 30s. */
	const lastSyncStampAt = new Map<string, number>();

	async function startRoster(): Promise<void> {
		// Behind a sync gate, a start that comes another way (a join just finished) waits for it.
		if (deps.isLocked && (await deps.isLocked())) return;
		const vaultId = await activeVaultId();
		if (!vaultId) return;
		const groupMetaKey = syncKeyFor(GROUP_KEY, vaultId);
		const group = await storage.getMeta<GroupConfig>(groupMetaKey);
		if (!group?.groupKey) return; // not enrolled in a group yet
		const admission = admissionStore(storage, (k) => syncKeyFor(k, vaultId));

		const { privateKey, publicKey } = await deps.deviceKeypair(vaultId);
		const relay = relayOrDefault(await storage.getMeta<string>(RELAY_KEY));
		const iceUrl = (await storage.getMeta<string>(ICE_KEY)) ?? "";
		const syncCrypto = await deps.syncCrypto();

		for (const session of rosterSessions) session.stop();
		rosterSessions = [];
		blobSession?.stop();
		blobSession = null;
		// Everything below is pinned to THIS vaultId for the life of the session. A retarget stops
		// the session and bumps the gen rather than letting a running one follow the active vault.
		const blobStore = makeBlobStore(vaultId);
		const gen = sessionGen;
		const rejected = refusedFor(vaultId);
		sessionVaultId = vaultId;

		const common = {
			relayUrl: relay,
			iceUrl,
			groupKeyB64: group.groupKey,
			devicePrivB64: privateKey,
			devicePubB64: publicKey,
			roster: group.roster,
			wasm: syncCrypto,
			report,
			fetchLocalRoster: async () => {
				const g = await storage.getMeta<GroupConfig>(groupMetaKey);
				return g ? encodeRoster(g.roster) : "";
			},
			pushRemoteRoster: async (rosterJson) => {
				if (await mergeRosterIntoGroup(storage, groupMetaKey, decodeRoster(rosterJson))) {
					emit({ kind: "roster" });
				}
				await deps.afterRemoteRoster?.(vaultId).catch(() => {});
			},
			fetchAdmission: () => admission.state(),
			pushWaiting: async (json) => {
				// Heard by a session since torn down or retargeted: keep nothing it heard.
				if (gen !== sessionGen) return { kept: [], full: [] };
				const added = WaitingListSchema.parse(JSON.parse(json));
				const kept = await withSyncGroupLock(() => admission.addWaiting(added));
				emit({ kind: "roster" });
				return kept;
			},
			isDeclined: (publicKey) => admission.isDeclined(publicKey),
			hearingLog: admission.hearingLog,
			fetchLocalPayload: async () => encodeEntriesPayload(await blobStore.readEntriesPayload()),
			pushRemotePayload: async (json) => {
				// Queue behind any merge already running: applyRemotePayload is a read-modify-write
				// of the whole blob, so two in parallel would race and the loser's edits vanish.
				await queueApply(async () => {
					// This merge's session was torn down or retargeted while it waited. Its blobStore
					// still points at the old vault and the global VEK may now be another vault's, so
					// writing here is precisely the corruption described at the top of this file.
					// Drop it: the peer rebroadcasts, and the new session merges it against the right
					// vault.
					if (gen !== sessionGen) {
						report("sync: dropped a merge for a vault we've since left");
						return;
					}
					const port = createVaultSyncPort({
						store: blobStore,
						crypto,
						witnessRemote: async (stamps) => {
							const clock = await getClock(vaultId);
							for (const hlc of stamps) clock.witness(hlc);
						},
						// Refresh the open list with the peer's edits, rather than leaving the window
						// showing entries the file no longer matches.
						onChanged: deps.notifyExternalChange,
					});
					await applyRemotePayload(port, decodeEntriesPayload(json), { rejected });
					// The merge may name attachments this device lacks.
					blobSession?.poke();
					// Every reconcile, changed or not, means "up to date with a peer".
					const at = Date.now();
					if (at - (lastSyncStampAt.get(vaultId) ?? 0) >= 30_000) {
						lastSyncStampAt.set(vaultId, at);
						await storage.setMeta(syncKeyFor(SYNC_LAST_SYNCED_KEY, vaultId), at);
						emit({ kind: "synced", at });
					}
				});
			},
		} satisfies RosterSessionOptions;

		await deps.beforeStart?.(vaultId);
		// Each session starts on its own: one that fails doesn't cost the others (the desktop's
		// link works with no relay at all), and one that started is kept, so a stop reaches it.
		const failed = (e: unknown) => report(`sync error: ${(e as Error).message}`);
		const relaySession = await startRosterSync({ ...common, skipPeer: deps.skipPeer }).catch(
			async (e) => {
				await noteSyncStart(storage, vaultId, relay, false);
				failed(e);
				return null;
			},
		);
		if (relaySession) await noteSyncStart(storage, vaultId, relay, true);
		const more = await Promise.resolve(deps.moreSessions?.(common, vaultId) ?? []).catch(
			(e): MeshSession[] => {
				failed(e);
				return [];
			},
		);
		const started = relaySession ? [relaySession, ...more] : more;
		// Torn down while the sessions started (a lock, a vault switch): they belong to a vault
		// since left. Kept, they would drop every merge, and stand in for the next start.
		if (gen !== sessionGen) {
			for (const session of started) session.stop();
			return;
		}
		if (started.length === 0) return;
		rosterSessions = started;
		const { files } = deps;
		if (!files) return;
		// Its own failure, reported: entry sync carries on without it.
		try {
			blobSession = await startBlobSync({
				...common,
				blobs: files.forVault(vaultId).blobs,
				wanted: async () => wantedFromPayload(await blobStore.readEntriesPayload()),
				// No relay: files go over the host's own pipes only.
				relay: relaySession ? undefined : false,
				localSources: deps.blobSources,
				skipPeer: deps.skipPeer,
				onReceived: blobArrived,
			});
		} catch (e) {
			report(`file sync error: ${(e as Error).message}`);
		}
	}

	/** A start in progress. `rosterSessions` is only filled at the end of one, so without this two
	 * callers in quick succession each started a full set, and the first set ran on unowned. */
	let starting: Promise<void> | null = null;
	/** The generation that start began in. One from before a teardown makes nothing that lasts, so
	 * it can't stand in for a start asked for since. */
	let startingGen = 0;

	/** Start ongoing sync if it is not running and this vault is in a group. */
	function maybeStartRosterSync(): Promise<void> {
		if (rosterSessions.length > 0) return Promise.resolve();
		if (starting && startingGen === sessionGen) return starting;
		startingGen = sessionGen;
		const run: Promise<void> = (starting ? starting.then(() => startRoster()) : startRoster())
			.catch((e) => report(`sync error: ${(e as Error).message}`))
			.finally(() => {
				if (starting === run) starting = null;
			});
		starting = run;
		return run;
	}

	/**
	 * "Sync now": what an unlock does, without the lock. Every peer is dropped and found again. A
	 * start still under way is let finish first, so its sessions are the ones replaced rather than
	 * kept.
	 */
	async function restartRosterSync(): Promise<void> {
		if (await isLocked()) throw new Error("the vault is locked");
		await starting;
		stopRosterSync();
		await maybeStartRosterSync();
	}

	function stopRosterSync(): void {
		for (const session of rosterSessions) session.stop();
		rosterSessions = [];
		blobSession?.stop();
		blobSession = null;
		sessionVaultId = null;
		refusedByVault.clear();
		// Invalidate any merge still queued: it captured the old gen and must not write.
		sessionGen++;
	}

	/** Run `apply` after the earlier merges, P2P's and the mailbox's alike. A failed merge still
	 * reaches its caller, and the ones queued after it still run. */
	function queueApply<T>(apply: () => Promise<T>): Promise<T> {
		const run = applyInFlight.then(apply);
		applyInFlight = run.catch(() => {});
		return run;
	}

	/** The vault's refused entry versions, shared by P2P and the mailbox. */
	function refusedFor(vaultId: string): Set<string> {
		let refused = refusedByVault.get(vaultId);
		if (!refused) {
			refused = new Set<string>();
			refusedByVault.set(vaultId, refused);
		}
		return refused;
	}

	/** The pieces the mailbox's vault port needs, over the same stores P2P merges into, pinned to
	 * `vaultId` as a P2P session is. */
	function mailboxVaultDeps(vaultId: string): {
		sync: VaultSyncPort;
		readEntries(): Promise<EntriesPayload>;
		readRoster(): Promise<RosterPayload>;
		readWaiting(): Promise<string[]>;
		writeRoster(roster: RosterPayload): Promise<void>;
		verifyRoster(rosterJson: string, keepWaiting: boolean): Promise<string | null>;
	} {
		const admission = admissionStore(storage, (k) => syncKeyFor(k, vaultId));
		const store = makeBlobStore(vaultId);
		const groupMetaKey = syncKeyFor(GROUP_KEY, vaultId);
		// Never an empty roster: reconciling against one would remove every other member.
		const readRoster = async () => {
			const group = await storage.getMeta<GroupConfig>(groupMetaKey);
			if (!group?.groupKey) throw new Error("no sync group for this vault");
			return group.roster;
		};
		return {
			sync: createVaultSyncPort({
				store,
				crypto,
				witnessRemote: async (stamps) => {
					const clock = await getClock(vaultId);
					for (const hlc of stamps) clock.witness(hlc);
				},
				onChanged: deps.notifyExternalChange,
			}),
			readEntries: () => store.readEntriesPayload(),
			readRoster,
			readWaiting: async () =>
				waitingSigKeys(liveWaiting(await admission.waiting(), await readRoster())),
			// Merged again into what is stored now, as P2P's roster push does.
			async writeRoster(roster) {
				if (await mergeRosterIntoGroup(storage, groupMetaKey, roster)) {
					emit({ kind: "roster" });
				}
			},
			async verifyRoster(rosterJson, keepWaiting) {
				const local = await readRoster();
				const judged = await judgeRosterEnvelope(
					{ roster: local, wasm: await deps.syncCrypto(), fetchAdmission: () => admission.state() },
					rosterJson,
					local,
				);
				if (keepWaiting && judged && judged.waiting.length > 0) {
					const waiting = judged.waiting;
					await withSyncGroupLock(() => admission.addWaiting(waiting));
					emit({ kind: "roster" });
				}
				return judged?.roster ?? null;
			},
		};
	}

	/**
	 * Point sync at a different vault, or none. Stops the live session, invalidates queued merges,
	 * and waits for any in-flight one to settle, so the caller can record the new active vault
	 * knowing nothing is still writing against the old one.
	 *
	 * Called BEFORE the new active id is persisted. Ordering matters: a merge that resolves the
	 * active vault after the id moved but while the old session still runs is exactly how a write
	 * lands in the wrong vault's file.
	 */
	async function retargetActiveVault(next: string | null): Promise<void> {
		if (sessionVaultId === next) return;
		stopRosterSync();
		// Drain. The write side is gen-gated, but let it settle so we do not return while a merge is
		// still touching the vault we are leaving.
		await applyInFlight.catch(() => {});
		// The next getClock re-seeds from the new vault's own device id rather than carrying the old.
		clockCache = null;
	}

	/**
	 * Tie ongoing sync to the lock state: run while unlocked and enrolled, stop on lock. Call once
	 * at boot; returns an unsubscribe.
	 */
	function initRosterSync(): () => void {
		const unlocked = () => {
			deps.onUnlocked?.();
			void maybeStartRosterSync();
		};
		const off = deps.onVaultStateChange((locked) => {
			if (locked) stopRosterSync();
			else unlocked();
		});
		// A host that starts onto a vault already unlocked sees no unlock event: on the desktop the
		// key lives in the Rust process, which outlives the window, and on Wayland every reopen is
		// this case, because closing destroys the window.
		void Promise.resolve()
			.then(() => isLocked())
			.then((locked) => {
				if (!locked) unlocked();
			})
			.catch(() => {});
		return off;
	}

	/**
	 * Drop this device's group membership, for a vault being replaced. The identity keys go with
	 * it, in the enrollment host's resetSyncState, which is the only caller.
	 *
	 * The relay and ICE endpoints are device-global rather than per-vault, so they are cleared
	 * flat. `sync.group` and `sync.deviceId` are namespaced per vault and belong to vaults that
	 * still exist, so they are left where they are; a newly created vault has none of its own yet.
	 */
	async function clearGroupState(): Promise<void> {
		clockCache = null;
		await Promise.all([storage.removeMeta(RELAY_KEY), storage.removeMeta(ICE_KEY)]);
	}

	return {
		activeVaultId,
		storedGroup,
		rosterVerify,
		addToLocalRoster,
		maybeStartRosterSync,
		restartRosterSync,
		stopRosterSync,
		queueApply,
		refusedFor,
		mailboxVaultDeps,
		retargetActiveVault,
		initRosterSync,
		clearGroupState,
	};
}
