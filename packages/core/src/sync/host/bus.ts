// The one status and event stream a sync host reports on. Ongoing sync and enrollment both emit
// here, and the app's Settings panel subscribes once. See docs/sync-host.md.

import type { SyncEvent } from "../../adapters/shell";

export interface SyncBus {
	report(status: string): void;
	emit(event: SyncEvent): void;
	/** Each line comes with the epoch ms it was logged at, replayed ones included. */
	onSyncStatus(cb: (status: string, at: number) => void): () => void;
	onSyncEvent(cb: (event: SyncEvent) => void): () => void;
}

export function createSyncBus(): SyncBus {
	const statusSubs = new Set<(s: string, at: number) => void>();
	const eventSubs = new Set<(e: SyncEvent) => void>();
	/** Recent status, replayed to a late subscriber. Sync starts on unlock, long before anyone opens
	 * Settings, and a panel that mounted afterwards would otherwise show nothing at all. */
	const statusHistory: { status: string; at: number }[] = [];
	return {
		report(s) {
			const at = Date.now();
			statusHistory.push({ status: s, at });
			if (statusHistory.length > 50) statusHistory.shift();
			for (const cb of statusSubs) cb(s, at);
		},
		emit(e) {
			for (const cb of eventSubs) cb(e);
		},
		onSyncStatus(cb) {
			statusSubs.add(cb);
			for (const line of statusHistory) cb(line.status, line.at);
			return () => statusSubs.delete(cb);
		},
		onSyncEvent(cb) {
			eventSubs.add(cb);
			return () => eventSubs.delete(cb);
		},
	};
}
