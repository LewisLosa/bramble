// Ongoing device sync: keeping this vault in step with its group after enrollment. The host is
// core's (docs/sync-host.md), wired here to the desktop's adapters; what is the desktop's own is
// the browser link, a second session beside the relay's reaching browsers on this machine.

import { createRosterHost, GROUP_KEY, type GroupConfig } from "@core/sync/host/roster-host";
import { activeDevices } from "@core/sync/roster";
import { syncKeyFor } from "@core/sync/sync-keys";
import { startRosterSync } from "@core/sync/transport/roster-sync";
import { desktopCrypto } from "../adapters/crypto";
import { desktopFiles } from "../adapters/files";
import { desktopSlotMarks } from "../adapters/slot-marks";
import { desktopStorage } from "../adapters/storage";
import { notifyExternalChange } from "../adapters/vault-session";
import { desktopSyncCrypto } from "../sync-crypto";
import { emit, report } from "./bus";
import { syncGate } from "./gate";
import { deviceKeypair, publishSyncIdentity } from "./keys";
import { linkBlobSource } from "./link-blob";
import {
	endLink,
	linkDevicePubs,
	linkPeerSource,
	loadLinkDevices,
	pinLink,
	recordLinkDevice,
} from "./link-peers";

export { ACTIVE_VAULT_KEY } from "@core/sync/host/roster-host";

const onTheLink = (pub: string): boolean => linkDevicePubs().has(pub);

const host = createRosterHost({
	storage: desktopStorage,
	crypto: desktopCrypto,
	syncCrypto: () => desktopSyncCrypto,
	slotMarks: desktopSlotMarks,
	files: desktopFiles,
	deviceKeypair: () => deviceKeypair(),
	onVaultStateChange: (cb) => syncGate.onVaultStateChange(cb),
	isLocked: () => syncGate.isLocked(),
	notifyExternalChange: () => notifyExternalChange(),
	bus: { report: (s) => report(s), emit: (e) => emit(e) },
	onUnlocked: () => void publishSyncIdentity(),
	beforeStart: async (vaultId) => {
		await loadLinkDevices();
		void endRemovedLinks(vaultId).catch(() => {});
	},
	// Unchanged too: a link it couldn't end last time is tried again.
	afterRemoteRoster: (vaultId) => endRemovedLinks(vaultId),
	// A browser on this machine syncs over the link only, never the relay.
	skipPeer: onTheLink,
	// Browsers paired to this app, over the pipe they already have. Started second so a relay
	// failure does not cost the local peers, which are the ones that work offline.
	moreSessions: async (common, vaultId) => [
		await startRosterSync({
			...common,
			peerSource: linkPeerSource,
			onAuthenticated: (pub, linkKey) => {
				recordLinkDevice(pub);
				pinLink(linkKey, vaultId);
				void recordLinkKey(vaultId, pub, linkKey).catch(() => {});
			},
		}),
	],
	blobSources: [linkBlobSource],
});

// A merge still queued finishes before the CLI may sync as this device.
syncGate.settleWith(() => host.queueApply(async () => {}));

export const {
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
} = host;

/** The vault an enrollment should read and write, resolved once at invite time. */
export const syncTargetVaultId = activeVaultId;

/** Each browser's link, by the device key it syncs as, learned when it passes sync's check over the
 * link. A browser can be removed while it's offline, so this has to outlast the connection. */
const LINK_KEYS = "link.keys";
type LinkKeys = Record<string, { linkKey: string; deviceId: string }>;

async function recordLinkKey(vaultId: string, devicePub: string, linkKey: string): Promise<void> {
	const group = await desktopStorage.getMeta<GroupConfig>(syncKeyFor(GROUP_KEY, vaultId));
	const device = group?.roster.devices.find((d) => d.publicKey === devicePub);
	if (!device) return;
	const key = syncKeyFor(LINK_KEYS, vaultId);
	const held = (await desktopStorage.getMeta<LinkKeys>(key)) ?? {};
	const known = held[devicePub];
	if (known?.linkKey === linkKey && known.deviceId === device.id) return;
	await desktopStorage.setMeta(key, { ...held, [devicePub]: { linkKey, deviceId: device.id } });
	// Settings lists a browser that syncs with the other devices, not with the linked browsers.
	emit({ kind: "roster" });
}

/** The link keys of browsers that are sync devices of the open vault. */
export async function syncingLinkKeys(): Promise<string[]> {
	const vaultId = await activeVaultId();
	if (!vaultId) return [];
	const held = await desktopStorage.getMeta<LinkKeys>(syncKeyFor(LINK_KEYS, vaultId));
	const group = await desktopStorage.getMeta<GroupConfig>(syncKeyFor(GROUP_KEY, vaultId));
	if (!held || !group) return [];
	const active = new Set(activeDevices(group.roster).map((d) => `${d.id} ${d.publicKey}`));
	return Object.entries(held)
		.filter(([devicePub, { deviceId }]) => active.has(`${deviceId} ${devicePub}`))
		.map(([, { linkKey }]) => linkKey);
}

/**
 * End the link of every browser this vault's group has removed, so it can't keep filling from a
 * vault it no longer syncs with. Only a tombstone counts: a device merely missing from the roster
 * may be from a group this vault has left. A link that couldn't be ended stays recorded for next
 * time. See docs/desktop-link-onboarding.md.
 */
export async function endRemovedLinks(vaultId: string): Promise<void> {
	const key = syncKeyFor(LINK_KEYS, vaultId);
	const held = await desktopStorage.getMeta<LinkKeys>(key);
	if (!held) return;
	const group = await desktopStorage.getMeta<GroupConfig>(syncKeyFor(GROUP_KEY, vaultId));
	if (!group) return;
	const removed = new Set(group.roster.revoked.map((t) => t.id));
	const active = new Set(activeDevices(group.roster).map((d) => d.publicKey));
	const left = { ...held };
	for (const [devicePub, { linkKey, deviceId }] of Object.entries(held)) {
		if (!removed.has(deviceId) || active.has(devicePub)) continue;
		try {
			await endLink(linkKey, vaultId);
			delete left[devicePub];
		} catch (e) {
			report(`sync: could not end a removed browser's link (${(e as Error).message})`);
		}
	}
	if (Object.keys(left).length === Object.keys(held).length) return;
	await desktopStorage.setMeta(key, left);
	emit({ kind: "roster" });
}

/** The open vault's roster changed here, in Settings rather than through a peer. */
export async function rosterChangedHere(): Promise<void> {
	const vaultId = await syncTargetVaultId();
	if (vaultId) await endRemovedLinks(vaultId);
}
