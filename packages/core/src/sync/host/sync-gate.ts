// One app syncs a data folder at a time. The desktop app and the CLI share a folder's vaults, and
// there they are one device in each vault's group: both syncing at once would number that device's
// mailbox messages twice. So the sync hosts follow this gate instead of the vault's lock state: it
// says "unlocked" only while the vault is unlocked and this app holds the folder's sync lease, and
// "locked" before the lease goes, once the work in flight has finished. See docs/cli.md, "Sharing
// the desktop app's vaults".

export interface SyncLease {
	/** Take the right to sync; false while the other app has it. May wait for it. */
	claim(): Promise<boolean>;
	release(): Promise<void>;
}

export interface SyncGate {
	/** For the sync hosts, in place of the vault's own: unlocked only while this app may sync. */
	onVaultStateChange(cb: (locked: boolean) => void): () => void;
	isLocked(): Promise<boolean>;
	/** Whether this app holds the lease. */
	holding(): boolean;
	/** Work to let finish before the lease goes, such as a mailbox round in flight. */
	settleWith(settle: () => Promise<unknown>): void;
	/** Follow the vault's lock state. Call once; returns the unsubscribe, which lets the lease go. */
	start(): () => void;
	/** Ask for the lease again, if the vault is unlocked and it isn't held. */
	retry(): Promise<void>;
	/** Give the lease up while the vault stays unlocked: the other app wants it. */
	yieldLease(): Promise<void>;
}

export function createSyncGate(deps: {
	onVaultStateChange(cb: (locked: boolean) => void): () => void;
	isLocked(): Promise<boolean>;
	lease: SyncLease;
}): SyncGate {
	const listeners = new Set<(locked: boolean) => void>();
	const settlers: (() => Promise<unknown>)[] = [];
	let unlocked = false;
	let open = false;
	/** One change at a time: a claim that waits holds back the lock that follows it. */
	let steps: Promise<void> = Promise.resolve();
	const serially = (step: () => Promise<void>): Promise<void> => {
		const next = steps.then(step).catch((e) => console.warn("[sync] the sync lease:", e));
		steps = next;
		return next;
	};
	const tell = (locked: boolean) => {
		for (const cb of listeners) cb(locked);
	};

	async function openIfFree(): Promise<void> {
		if (open || !unlocked) return;
		if (!(await deps.lease.claim())) return;
		// Locked while the claim waited.
		if (!unlocked) {
			await deps.lease.release();
			return;
		}
		open = true;
		tell(false);
	}

	async function close(): Promise<void> {
		if (!open) return;
		open = false;
		tell(true);
		for (const settle of settlers) await settle().catch(() => {});
		await deps.lease.release();
	}

	return {
		onVaultStateChange(cb) {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
		isLocked: async () => !open,
		holding: () => open,
		settleWith(settle) {
			settlers.push(settle);
		},
		start() {
			// Reports so far: the first read of the lock state counts only if none came before it.
			let reports = 0;
			const off = deps.onVaultStateChange((locked) => {
				reports++;
				unlocked = !locked;
				void serially(locked ? close : openIfFree);
			});
			void deps.isLocked().then(
				(locked) => {
					if (reports > 0 || locked) return;
					unlocked = true;
					void serially(openIfFree);
				},
				() => {},
			);
			return () => {
				off();
				unlocked = false;
				void serially(close);
			};
		},
		retry: () => serially(openIfFree),
		yieldLease: () => serially(close),
	};
}
