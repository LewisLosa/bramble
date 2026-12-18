// One holder of a named lock at a time, across every context an app runs: an extension's popup,
// options page, offscreen document and background share Web Locks, being one origin. Where Web
// Locks are missing, a promise chain does the same within this context. Not reentrant: never take
// a lock again inside its own `run`.

/** A lock by this name: `run` waits for every earlier holder to finish. */
export function namedLock(name: string): <T>(run: () => Promise<T>) => Promise<T> {
	let chain: Promise<unknown> = Promise.resolve();
	return <T>(run: () => Promise<T>): Promise<T> => {
		const locks = (globalThis.navigator as { locks?: LockManager } | undefined)?.locks;
		if (locks) return locks.request(name, run) as Promise<T>;
		const next = chain.then(run);
		chain = next.catch(() => {});
		return next;
	};
}

const vaultWrite = namedLock("bramble:vault-write");
let heldHere = 0;

/**
 * Where another process writes the same files (the desktop app and the command-line app share a
 * data dir), the platform's lock across processes. `acquire` waits for it and resolves with its
 * release. See docs/cli.md, "Sharing the desktop app's vaults".
 */
export interface ProcessWriteLock {
	acquire(): Promise<() => Promise<void>>;
}

let processLock: ProcessWriteLock | undefined;

/** Set once at startup by a platform whose files another process may write. */
export function setProcessWriteLock(lock: ProcessWriteLock | undefined): void {
	processLock = lock;
}

/**
 * One vault writer at a time: in this context, and, where the platform has set one, across
 * processes too, for the whole read-merge-write rather than only the final write.
 */
export function withVaultWriteLock<T>(run: () => Promise<T>): Promise<T> {
	return vaultWrite(async () => {
		heldHere++;
		try {
			const release = await processLock?.acquire();
			try {
				return await run();
			} finally {
				await release?.();
			}
		} finally {
			heldHere--;
		}
	});
}

/** A writer in this context holds the lock, perhaps the caller: taking it here could wait on itself. */
export function vaultWriteLockHeldHere(): boolean {
	return heldHere > 0;
}
