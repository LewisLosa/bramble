// Device sync: enrollment's host half, core's (docs/sync-host.md), wired here to the desktop's
// adapters. It runs in THIS webview, as @core's transport, relay client and merge engine do: macOS
// WKWebView exposes RTCPeerConnection, RTCDataChannel and WebSocket. The crypto comes from the Rust
// side (`desktopSyncCrypto`), because the VEK lives there and never crosses into the webview. What
// is the desktop's own is the invite over the browser link.

import { createEnrollmentHost, type InviteOptions } from "@core/sync/host/enrollment-host";
import { listen } from "@tauri-apps/api/event";
import { desktopCrypto } from "../adapters/crypto";
import { onVaultStateChange } from "../adapters/vault-session";
import { desktopSyncCrypto } from "../sync-crypto";
import { emit, report } from "./bus";
import { clearSyncIdentity, deviceKeypair, syncAdmissionSign } from "./keys";
import { linkPeerSourceFor } from "./link-peers";
import {
	addToLocalRoster,
	clearGroupState,
	maybeStartRosterSync,
	stopRosterSync,
	syncTargetVaultId,
} from "./roster";

const host = createEnrollmentHost({
	crypto: desktopCrypto,
	syncCrypto: () => desktopSyncCrypto,
	deviceKeypair: () => deviceKeypair(),
	syncAdmissionSign: (password, saltB64, canonical) =>
		syncAdmissionSign(password, saltB64, canonical),
	clearSyncIdentity: () => clearSyncIdentity(),
	onVaultStateChange: (cb) => onVaultStateChange(cb),
	bus: { report: (s) => report(s), emit: (e) => emit(e) },
	roster: {
		syncTargetVaultId: () => syncTargetVaultId(),
		addToLocalRoster: (vaultId, added) => addToLocalRoster(vaultId, added),
		maybeStartRosterSync: () => maybeStartRosterSync(),
		stopRosterSync: () => stopRosterSync(),
		clearGroupState: () => clearGroupState(),
	},
});

export const {
	approveEnrollment,
	getPendingEnrollApproval,
	startEnrollJoin,
	claimShortCode,
	stopEnrollInvite,
	endInviteOnLock,
	stopSync,
	resetSyncState,
} = host;

/**
 * Open an invite. With `viaLink`, it is delivered to a browser over the link: the copy runs on the
 * link, only with the browser that paired in this dialog, and needs no second check. Rust binds the
 * invite to the first browser that links while it is armed; nothing starts until then. Never set
 * for a phone's invite.
 */
export function startEnrollInvite(
	opts: Omit<InviteOptions, "link"> & { viaLink?: boolean },
): Promise<void> {
	const { viaLink, ...invite } = opts;
	return host.startEnrollInvite({
		...invite,
		link: viaLink
			? {
					arm: (start) =>
						listen<{ peerId: string }>("link-paired", (e) =>
							start(linkPeerSourceFor("enroll", () => e.payload.peerId)),
						),
				}
			: undefined,
	});
}
