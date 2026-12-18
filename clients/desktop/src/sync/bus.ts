// The one status/event stream both sync halves report on: core's (docs/sync-host.md), made once
// here. Enrollment (./transport) and ongoing sync (./roster) both emit on it, and the Settings
// panel subscribes once.

import { createSyncBus } from "@core/sync/host/bus";

export const { report, emit, onSyncStatus, onSyncEvent } = createSyncBus();
