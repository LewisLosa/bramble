// Sync runs here only while this app holds its folder's sync lease. The command-line app may share
// these vaults, and as this same device it syncs them while this app's are locked; this app comes
// first, as the CLI lets go within moments of this app wanting to sync. See core's sync-gate and
// docs/cli.md, "Sharing the desktop app's vaults".

import { createSyncGate } from "@core/sync/host/sync-gate";
import { invoke } from "@tauri-apps/api/core";
import { desktopCrypto } from "../adapters/crypto";
import { onVaultStateChange } from "../adapters/vault-session";

export const syncGate = createSyncGate({
	onVaultStateChange,
	isLocked: () => desktopCrypto.isLocked(),
	lease: {
		// Waits while the CLI syncs, which is only until it sees this app wanting to.
		claim: async () => {
			await invoke<void>("storage_hold_sync");
			return true;
		},
		release: async () => {
			await invoke<void>("storage_release_sync");
		},
	},
});
