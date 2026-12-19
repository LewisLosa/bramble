// Security keys that unlock on every device of a sync group. Each travels as a record in the vault's
// synced settings, and each device writes the records into its own file's slots itself, so every
// change to a file's slots is still made by the device holding its slot mark (vault/slot-mark).
// See docs/security-key-sync.md.

export { REMOVED, unlockKeySetting } from "../sync/unlock-key-merge";

import type { SyncedSettings } from "../sync/entries-payload";
import type { Hlc } from "../sync/hlc";
import {
	isRemovedUnlockKey,
	isUnlockKeySetting,
	REMOVED,
	unlockKeySetting,
	unlockKeySlotId,
} from "../sync/unlock-key-merge";
import { base64ToBytes, bytesToBase64 } from "../util/bytes";
import {
	decodeWebauthnPayload,
	encodeWebauthnPayload,
	MAX_SLOTS,
	SLOT_KIND_WEBAUTHN,
	type Slot,
	type VaultBlob,
	type WebauthnSlot,
} from "../vault-format";
import { z } from "../zod";
import { UNLOCK_RP_ID } from "./reserved-rp";
import {
	hasTriedWayIn,
	isHeldByBramble,
	removeWebauthnSlot,
	type StoredKeyLabel,
	type WebauthnKeyMeta,
} from "./slot-policy";
import { backendReachesOnlySecurityKeys, slotRpId } from "./webauthn-ceremony";

/** The file holds 16 slots and older builds refuse more, so this leaves 8 for each device's own. */
export const MAX_TRAVELLING_KEYS = 8;

const AddedSchema = z.object({
	/** The webauthn slot's payload as the file encodes it, base64. */
	slot: z.string().min(1),
	rpId: z.string().min(1),
	label: z.string(),
	addedAt: z.number(),
	/** The adding device's roster id, for its synced name. */
	addedBy: z.string().optional(),
	/** What the adding device called itself then, for when it has no synced name. */
	addedOn: z.string().optional(),
});
export type UnlockKeyRecord = z.infer<typeof AddedSchema>;

interface ParsedRecords {
	added: Map<string, { record: UnlockKeyRecord; slot: WebauthnSlot }>;
	removed: Set<string>;
}

/** The records in a settings map, by slot id. A record whose slot doesn't decode, or names another
 * slot than its key, is ignored. */
function parseRecords(settings: SyncedSettings | undefined): ParsedRecords {
	const added: ParsedRecords["added"] = new Map();
	const removed = new Set<string>();
	for (const [key, rec] of Object.entries(settings ?? {})) {
		if (!isUnlockKeySetting(key)) continue;
		const slotIdB64 = unlockKeySlotId(key);
		if (isRemovedUnlockKey(rec.value)) {
			removed.add(slotIdB64);
			continue;
		}
		const parsed = AddedSchema.safeParse(rec.value);
		if (!parsed.success) continue;
		const slot = slotFromRecord(parsed.data);
		if (!slot || bytesToBase64(slot.slotId) !== slotIdB64) continue;
		added.set(slotIdB64, { record: parsed.data, slot });
	}
	return { added, removed };
}

function slotFromRecord(record: UnlockKeyRecord): WebauthnSlot | null {
	try {
		return decodeWebauthnPayload(base64ToBytes(record.slot));
	} catch {
		return null;
	}
}

/** The keys that travel now, by slot id. */
export function travellingKeys(settings: SyncedSettings | undefined): Map<string, UnlockKeyRecord> {
	return new Map([...parseRecords(settings).added].map(([id, { record }]) => [id, record]));
}

export function recordFor(
	slot: WebauthnSlot,
	meta: Omit<UnlockKeyRecord, "slot" | "rpId">,
): UnlockKeyRecord {
	return {
		slot: bytesToBase64(encodeWebauthnPayload(slot)),
		rpId: UNLOCK_RP_ID,
		label: meta.label,
		addedAt: meta.addedAt,
		...(meta.addedBy ? { addedBy: meta.addedBy } : {}),
		...(meta.addedOn ? { addedOn: meta.addedOn } : {}),
	};
}

/**
 * Whether a slot of this device's may travel: a security key a roaming authenticator answered,
 * under the shared rpID, read with its PIN, not one Bramble Desktop holds. A label that never
 * recorded what answered counts as roaming only where the backend reaches nothing else.
 */
export function keyTravels(slot: WebauthnSlot, label: StoredKeyLabel | undefined): boolean {
	if (label?.kind !== "securityKey" || label.uv !== true) return false;
	if (isHeldByBramble(slot.credentialId)) return false;
	if (slotRpId(label) !== UNLOCK_RP_ID) return false;
	return label.roaming ?? backendReachesOnlySecurityKeys();
}

/** This device's slots that may travel and have no record yet, oldest first, as many as fit. */
export function keysToPublish(
	slots: WebauthnSlot[],
	labels: Record<string, StoredKeyLabel>,
	settings: SyncedSettings | undefined,
): WebauthnSlot[] {
	const { added, removed } = parseRecords(settings);
	const room = MAX_TRAVELLING_KEYS - added.size;
	if (room <= 0) return [];
	return slots
		.filter((slot) => {
			const id = bytesToBase64(slot.slotId);
			return !added.has(id) && !removed.has(id) && keyTravels(slot, labels[id]);
		})
		.sort(
			(a, b) =>
				(labels[bytesToBase64(a.slotId)]?.addedAt ?? 0) -
				(labels[bytesToBase64(b.slotId)]?.addedAt ?? 0),
		)
		.slice(0, room);
}

/** The label a device keeps for a key that came from another device: unlock reads labels before
 * the vault opens, to ask under the right rpID and with the PIN. */
export function labelForRecord(record: UnlockKeyRecord): StoredKeyLabel {
	return {
		label: record.label,
		addedAt: record.addedAt,
		kind: "securityKey",
		synced: false,
		uv: true,
		rpId: record.rpId,
		roaming: true,
		untried: true,
	};
}

export interface ReconciledKeys {
	blob: VaultBlob;
	/** Slots written into the file. */
	added: string[];
	/** Slots taken out of the file. */
	removed: string[];
	/** Removed elsewhere, but this device's last way in, so left in the file. */
	kept: string[];
	/** Not written: the file has no room. */
	noRoom: string[];
	/** Labels to write: for each key added here, and any travelling slot without one. */
	labels: Record<string, StoredKeyLabel>;
}

/**
 * Bring the file's slots in line with the records. A slot no record names (the password, the
 * emergency code, platform keys, keys that don't travel) is never touched. A removal that would
 * leave the device no way in but its emergency code, only a key Bramble Desktop holds, or only keys
 * from other devices that have never unlocked here, is not applied: the key stays until another way
 * in exists (`removeWebauthnSlot`'s refusals, and `hasTriedWayIn`).
 */
export function reconcileUnlockKeys(
	blob: VaultBlob,
	settings: SyncedSettings | undefined,
	labels: Record<string, StoredKeyLabel>,
): ReconciledKeys {
	const { added, removed } = parseRecords(settings);
	const out: ReconciledKeys = {
		blob,
		added: [],
		removed: [],
		kept: [],
		noRoom: [],
		labels: {},
	};
	const inFile = () =>
		new Set(
			out.blob.slots
				.filter((s) => s.kind === SLOT_KIND_WEBAUTHN)
				.map((s) => bytesToBase64((s as WebauthnSlot).slotId)),
		);

	for (const id of [...removed].sort()) {
		if (!inFile().has(id)) continue;
		let next: VaultBlob;
		try {
			next = removeWebauthnSlot(out.blob, base64ToBytes(id));
		} catch {
			out.kept.push(id);
			continue;
		}
		if (!hasTriedWayIn(next, labels, bytesToBase64)) {
			out.kept.push(id);
			continue;
		}
		out.blob = next;
		out.removed.push(id);
	}

	const adds = [...added].sort(([, a], [, b]) => a.record.addedAt - b.record.addedAt);
	for (const [id, { record, slot }] of adds) {
		if (inFile().has(id)) {
			if (!labels[id]) out.labels[id] = labelForRecord(record);
			continue;
		}
		if (out.blob.slots.length >= MAX_SLOTS) {
			out.noRoom.push(id);
			continue;
		}
		out.blob = { ...out.blob, slots: [...out.blob.slots, slot] };
		out.added.push(id);
		out.labels[id] = labelForRecord(record);
	}
	return out;
}

/** A joining device's slots: its own, then every key the vault's records say travels, as the
 * first open's reconcile would add them. The labels follow at that open, with no second write. */
export function withTravellingKeys(own: Slot[], settings: SyncedSettings | undefined): Slot[] {
	const blob = { slots: own, entriesIv: new Uint8Array(0), entriesCiphertext: new Uint8Array(0) };
	return reconcileUnlockKeys(blob, settings, {}).blob.slots;
}

/** Whether `reconcileUnlockKeys` or `keysToPublish` has anything to do, without reading the file:
 * the open vault's slots and labels are already in memory, and nearly every vault has nothing. */
export function unlockKeysPending(
	slots: WebauthnSlot[],
	labels: Record<string, StoredKeyLabel>,
	settings: SyncedSettings | undefined,
): boolean {
	const { added, removed } = parseRecords(settings);
	const here = new Set(slots.map((s) => bytesToBase64(s.slotId)));
	for (const id of added.keys()) if (!here.has(id) || !labels[id]) return true;
	for (const id of removed) if (here.has(id)) return true;
	return keysToPublish(slots, labels, settings).length > 0;
}

/** What `unlockKeysPending` looked at, as one string: the slots, the labels, the key records, and
 * whether a password slot is there (which lets a kept key go). */
export function unlockKeysState(
	slots: WebauthnSlot[],
	labels: Record<string, StoredKeyLabel>,
	settings: SyncedSettings | undefined,
	hasPassword: boolean,
): string {
	const records = Object.entries(settings ?? {})
		.filter(([key]) => isUnlockKeySetting(key))
		.map(([key, rec]) => [key, rec.hlc.wall, rec.hlc.counter, rec.hlc.node]);
	return JSON.stringify([
		slots.map((s) => bytesToBase64(s.slotId)).sort(),
		Object.entries(labels)
			.map(([id, l]) => [id, l.rpId, l.roaming, l.uv, l.kind, l.untried])
			.sort(),
		records.sort(),
		hasPassword,
	]);
}

/** Removals for every key that travels, each stamped by `stamp` from the stamp of the add it
 * replaces: Rotate secret drops the slots that wrap the old key, and without these its next
 * reconcile would put them back. */
export function withUnlockKeysRemoved(
	settings: SyncedSettings | undefined,
	stamp: (replaced: Hlc) => Hlc,
): SyncedSettings | undefined {
	const { added } = parseRecords(settings);
	if (added.size === 0 || !settings) return settings;
	const next: SyncedSettings = { ...settings };
	for (const id of [...added.keys()].sort()) {
		const key = unlockKeySetting(id);
		next[key] = { hlc: stamp(settings[key]!.hlc), value: REMOVED };
	}
	return next;
}

/** The settings without any key record: Pair again takes keys from the vault it joins only, since
 * the device left behind may have added keys that wrap the key the group no longer uses. */
export function withoutUnlockKeys(
	settings: SyncedSettings | undefined,
): SyncedSettings | undefined {
	if (!settings) return settings;
	return Object.fromEntries(Object.entries(settings).filter(([key]) => !isUnlockKeySetting(key)));
}

/**
 * What the key list says about where each key works. A key listed with a removal recorded is one
 * reconcile kept as this device's last way in.
 */
export function describeTravel(
	keys: WebauthnKeyMeta[],
	settings: SyncedSettings | undefined,
	labels: Record<string, StoredKeyLabel>,
	ownDeviceId: string | undefined,
): WebauthnKeyMeta[] {
	const { added, removed } = parseRecords(settings);
	return keys.map((key) => {
		const entry = added.get(key.slotIdB64);
		if (entry) {
			const from = entry.record.addedBy !== ownDeviceId;
			return {
				...key,
				travels: true,
				...(from && entry.record.addedBy ? { addedBy: entry.record.addedBy } : {}),
				...(from && entry.record.addedOn ? { addedOn: entry.record.addedOn } : {}),
			};
		}
		if (removed.has(key.slotIdB64)) return { ...key, keptHere: true };
		// Chrome's security keys from before the shared rpID: they work in Chrome only.
		if (key.kind === "securityKey" && slotRpId(labels[key.slotIdB64]) === undefined) {
			return { ...key, browserOnly: true };
		}
		return key;
	});
}
