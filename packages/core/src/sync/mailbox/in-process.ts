// The mailbox for clients that run it in their own process, mobile and desktop: core's driver and
// engine over the app's own pieces, for the unlocked active vault. Rounds run on unlock (or at
// start, onto a vault already unlocked), after a write to that vault or a change to its group or
// this device's opt-out, on the platform's tick while the mailbox is on, on a wake (mobile's
// resume, desktop's focus) unless a round started in the last minute, and on "Sync now". See
// docs/mailbox-service.md, "Clients".

import type { CryptoAdapter } from "../../adapters/crypto";
import type { HttpTransport } from "../../adapters/http";
import type { StorageAdapter } from "../../adapters/storage";
import type { BlobStore } from "../../vault/blob-store";
import type { VaultSyncPort } from "../apply-remote";
import type { EntriesPayload } from "../entries-payload";
import type { RosterPayload } from "../roster";
import { syncKeyFor } from "../sync-keys";
import { type MailboxBlobMover, type MailboxServer, mailboxApi } from "./api";
import {
	MAILBOX_OFF_PREF_KEY,
	mailboxStateKey,
	mailboxStatusKey,
	readMailboxSettings,
} from "./config";
import { createMailboxDriver, type MailboxDriver, type MailboxEngine } from "./driver";
import type { MailboxCryptoPort } from "./envelope";
import { metaStateStore } from "./state";
import { mailboxSync } from "./sync";
import { createMailboxVaultPort } from "./vault-port";

const GROUP_KEY = "sync.group";

export interface InProcessMailboxPlatform {
	storage: StorageAdapter;
	crypto: CryptoAdapter;
	http: HttpTransport;
	/** This device's roster key, which signs its requests and messages. */
	sigKey(): Promise<string>;
	sign(canonical: string): Promise<string>;
	verify(sigKey: string, message: string, sigB64: string): Promise<boolean>;
	group(vaultId: string): Promise<{ groupKey: string } | undefined>;
	/** The vault as P2P reads and merges it, pinned to `vaultId`. */
	vaultDeps(vaultId: string): {
		sync: VaultSyncPort;
		readEntries(): Promise<EntriesPayload>;
		readRoster(): Promise<RosterPayload>;
		readWaiting?(): Promise<string[]>;
		writeRoster(roster: RosterPayload): Promise<void>;
		verifyRoster(rosterJson: string, keepWaiting: boolean): Promise<string | null>;
	};
	refusedFor(vaultId: string): Set<string>;
	/** P2P's merge queue: one VEK for the process, so one merge at a time. */
	queueApply<T>(apply: () => Promise<T>): Promise<T>;
	/** Each vault's file store; left out by a device that keeps no files (the CLI). */
	blobs?(vaultId: string): { store: BlobStore; mover: MailboxBlobMover };
	activeVaultId(): Promise<string | undefined>;
	/** The lock state the mailbox follows: the vault's own, or a sync gate's (sync-gate.ts). */
	onVaultStateChange(cb: (locked: boolean) => void): () => void;
	/** The lock state the mailbox follows now; the vault's own when left out. */
	isLocked?(): Promise<boolean>;
	onVaultWritten(cb: (vaultId: string) => void): () => void;
	/** A periodic cue; it asks for a round only while the mailbox is on. */
	onTick(cb: () => void): () => void;
	/** The app coming back (mobile: resume; desktop: focus). */
	onWake?(cb: () => void): () => void;
	/** Whether Bramble's hosted mailbox is on for this target. */
	hosted: boolean;
	/** A local server standing in for the hosted mailbox, in a test build; Bramble's otherwise. */
	hostedUrl?(): Promise<string | undefined>;
}

export interface InProcessMailbox {
	driver: MailboxDriver;
	/** Follow the unlocked active vault and its cues. Call once; returns the unsubscribe. */
	init(): () => void;
	/** The app is moving to `next` (or none): stop before the process-global key can move, as
	 * P2P does. Re-reporting the vault already followed changes nothing. */
	vaultSwitching(next: string | null): void;
}

export function createInProcessMailbox(platform: InProcessMailboxPlatform): InProcessMailbox {
	/** Which group and roster key an engine speaks for; null outside a group. */
	async function identity(vaultId: string): Promise<string | null> {
		const group = await platform.group(vaultId);
		return group?.groupKey ? `${group.groupKey}|${await platform.sigKey()}` : null;
	}

	function cryptoPort(): MailboxCryptoPort {
		const { mailboxId, mailboxSeal, mailboxOpen } = platform.crypto;
		if (!mailboxId || !mailboxSeal || !mailboxOpen) {
			throw new Error("this build has no mailbox crypto");
		}
		return {
			mailboxId: (groupKeyB64) => mailboxId(groupKeyB64),
			mailboxSeal: (groupKeyB64, aad, plaintext) => mailboxSeal(groupKeyB64, aad, plaintext),
			mailboxOpen: (groupKeyB64, aad, sealedB64) => mailboxOpen(groupKeyB64, aad, sealedB64),
			sign: platform.sign,
			verify: platform.verify,
		};
	}

	/** null: this vault cannot use a mailbox yet (no sync group). */
	async function build(
		vaultId: string,
		server: MailboxServer,
		current: () => boolean,
	): Promise<MailboxEngine | null> {
		const group = await platform.group(vaultId);
		if (!group?.groupKey) return null;
		const crypto = cryptoPort();
		const sigKey = await platform.sigKey();
		const mailboxId = await crypto.mailboxId(group.groupKey);
		const api = mailboxApi({
			http: platform.http,
			server,
			signer: { sigKey, sign: platform.sign },
			mailboxId,
		});
		const random = (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n));
		const { storage } = platform;
		const vault = createMailboxVaultPort({
			...platform.vaultDeps(vaultId),
			rejected: platform.refusedFor(vaultId),
			quarantine: {
				readQuarantine: (id) => storage.readQuarantine?.(id) ?? Promise.resolve(null),
				writeQuarantine: (json, id) => storage.writeQuarantine?.(json, id) ?? Promise.resolve(),
			},
			vaultId,
			current,
		});
		const sync = mailboxSync({
			api,
			crypto,
			// Its merges, and the write that lands them, queue behind P2P's.
			vault: {
				...vault,
				apply: (remote) => platform.queueApply(() => vault.apply(remote)),
				flush: () => platform.queueApply(() => vault.flush()),
			},
			blobs: platform.blobs?.(vaultId),
			groupKeyB64: group.groupKey,
			sigKey,
			state: metaStateStore(storage, mailboxStateKey(vaultId, mailboxId), random),
			random,
		});
		return { sync, api };
	}

	/** Set while the driver wants periodic rounds; the platform's tick supplies the period. */
	let armed = false;
	const driver = createMailboxDriver({
		build,
		identity,
		readSettings: async (vaultId) =>
			readMailboxSettings((await platform.vaultDeps(vaultId).readEntries()).settings),
		offHere: async (vaultId) =>
			(await platform.storage.getMeta<boolean>(syncKeyFor(MAILBOX_OFF_PREF_KEY, vaultId))) === true,
		writeStatus: (vaultId, record) => platform.storage.setMeta(mailboxStatusKey(vaultId), record),
		alarms: {
			create: () => {
				armed = true;
			},
			clear: () => {
				armed = false;
			},
		},
		// Each native request keeps the app alive for itself.
		keepAlive: (run) => run(),
		now: Date.now,
		hosted: platform.hosted,
		hostedUrl: platform.hostedUrl,
	});

	return {
		driver,
		vaultSwitching(next) {
			if (!next || !driver.current(next)) driver.retarget(null);
		},
		init() {
			let watching: (() => void)[] = [];
			const unwatch = () => {
				for (const off of watching) off();
				watching = [];
			};
			const follow = (vaultId: string | null) => {
				unwatch();
				driver.retarget(vaultId);
				if (!vaultId) return;
				const changed = () => driver.changed();
				watching = [GROUP_KEY, MAILBOX_OFF_PREF_KEY].map(
					(key) =>
						platform.storage.subscribeMeta?.(syncKeyFor(key, vaultId), changed) ?? (() => {}),
				);
			};
			// Lock reports so far: an answer still on its way for an earlier one is dropped.
			let reports = 0;
			const followActive = (asOf: number) =>
				void platform.activeVaultId().then((id) => {
					if (asOf === reports) follow(id ?? null);
				});
			// Cues landing together are one round: the others share the quiet window, and the tick's
			// round takes in a change still waiting for it.
			const offs = [
				platform.onVaultStateChange((locked) => {
					reports++;
					if (locked) follow(null);
					else followActive(reports);
				}),
				platform.onVaultWritten((vaultId) => {
					if (driver.current(vaultId)) driver.changed();
				}),
				// A round at once, not through the quiet window's timer: a hidden window throttles
				// timers, which is why desktop ticks from the shell at all.
				platform.onTick(() => {
					if (armed) void driver.alarm();
				}),
				platform.onWake?.(() => driver.woke()) ?? (() => {}),
			];
			// A window that opens onto a vault already unlocked sees no unlock event.
			const asOf = reports;
			void (platform.isLocked ? platform.isLocked() : platform.crypto.isLocked()).then(
				(locked) => {
					if (!locked) followActive(asOf);
				},
				(err) => console.warn("[mailbox] could not read the lock state at start:", err),
			);
			return () => {
				reports++;
				for (const off of offs) off();
				unwatch();
			};
		},
	};
}
