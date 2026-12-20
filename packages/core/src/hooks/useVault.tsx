import { useLingui } from "@lingui/react/macro";
import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { SubdomainMatchMode } from "../adapters/autofill";
import type { BiometryType } from "../adapters/biometric";
import {
	CRYPTO_PERSISTENCE_FAILED,
	CRYPTO_SESSION_CHANGED,
	type PasskeyPrfSecrets,
	UnlockWaitError,
	type UnwrapPasswordSlotInput,
	VAULT_OPEN_FAILED,
} from "../adapters/crypto";
import type { PickedAttachment } from "../adapters/files";
import { askedAfterCodeUnlock, markCodeUnlock, wasCodeUnlock } from "../app/code-unlock-mark";
import { buildBackup } from "../backup/archive";
import { noteSave } from "../backup/on-save";
import type { BackupKey } from "../backup/open-with";
import {
	openCredsToRekey,
	putRekeyedCreds,
	type RekeyedCreds,
	sealRekeyedCreds,
} from "../backup/rekeyed-creds";
import { ownSlotsAgain } from "../backup/restored";
import { backupProtection, keepBackupSlots } from "../backup/two-factor";
import type { RandomAccessSource } from "../backup/zip";
import { usePlatform } from "../context/PlatformContext";
import { type IconResult, queueIconFetch, savedWantsIcon } from "../entry-icons/fetch-queue";
import type { EntryIcon } from "../entry-icons/saved";
import { openBrambleFile, storeSealedAttachment } from "../import/bramble";
import type { ImportResult, PlacedAttachment } from "../import/types";
import type { UriMatchType } from "../vault/uri-match";
import { isVaultEmpty, readVaultContents } from "../vault/vault-empty";
import {
	decodeVaultBlob,
	type EncryptedEntry,
	encodeVaultBlob,
	findPasswordSlot,
	findPasswordSlots,
	findRecoverySlots,
	findWebauthnSlots,
	type PasswordSlot,
	type RecoverySlot,
	SLOT_KIND_WEBAUTHN,
	type VaultBlob,
	verifierPrefix,
	type WebauthnSlot,
} from "../vault-format";
import { useNotSaved, useSaveWait } from "./useSaveWait";
import { useSecondFactorMessage } from "./useSecondFactorMessage";
import { useVaultNotice } from "./useVaultNotice";
import { makeVaultScopedStorage, useVaultRegistry } from "./useVaultRegistry";

export interface BreachStatus {
	leaked: boolean;
	checkedAt: number;
}

/** A warning on a login's password. */
export type LoginRisk = "breached" | "reused" | "weak";

/** The owner's OK to keep a login's warnings. See docs/accept-risk.md. */
export interface RiskAcceptance {
	kinds: LoginRisk[];
	/** SHA-256 of the password they were accepted for, in hex: it applies only while that matches. */
	fingerprint: string;
	at: number;
}

/** A breach check's result, with the password it checked so a later edit isn't given it. */
export interface BreachResult {
	id: string;
	password: string;
	breach: BreachStatus;
}

/** A strength score this device made, with the password it scored so a later edit isn't given it. */
export interface StrengthResult {
	id: string;
	password: string;
	score: StrengthScore;
}

/** A remembered strength score, for the password whose `strengthFingerprint` this is. */
export interface RememberedStrength {
	score: StrengthScore;
	fingerprint: string;
}

/** The warnings to accept on a login, with the password they're for; none takes it off. */
export interface RiskDecision {
	id: string;
	password: string;
	kinds: LoginRisk[];
}

/** What a key change re-sealed that a view holds in memory, and what it held when that began. */
type Rekeyed = Pick<VaultEntries, "conflicts" | "manifest" | "settings"> & { from: VaultSyncState };

export type EntryType = "login" | "card" | "note" | "ssh-key" | "identity" | "unlock-key";
/** The kinds a person ever sees; `unlock-key` is never listed, opened or offered. */
export type VisibleEntryType = Exclude<EntryType, "unlock-key">;

/** A user-defined extra field, available on every entry type. See docs/custom-fields.md. */
export interface CustomField {
	key: string;
	value: string;
	hidden?: boolean;
	/** "link", "codes" or "login-id"; absent for Text and Password. */
	type?: string;
	/** Recovery codes only: the codes marked used. */
	used?: string[];
}

/**
 * A WebAuthn passkey (discoverable credential) Bramble hosts for a relying party
 * in its authenticator role. Stored on the login for the same site; `privateKey`
 * rides the entry's existing DEK-under-VEK encryption like any other field. This
 * is the provider direction (other sites sign in with it), the opposite of the
 * security-key unlock in `vault/webauthn-ceremony.ts`. See docs/passkey-provider.md.
 */
// Every base64 field here is STANDARD base64, not the base64url of the WebAuthn wire: the
// Rust core encodes that way and the native bridges decode that way. Convert at the edges
// (webauthn-proxy.ts does, and so does exchange/ for CXF, which is base64url).
export interface PasskeyCredential {
	/** Standard-base64 credential id Bramble minted at creation or imported. */
	credentialId: string;
	/** Relying-party id, e.g. "github.com". Matched against hostnames. */
	rpId: string;
	rpName?: string;
	/** Standard-base64 `user.id` from the RP. Required for discoverable credentials. */
	userHandle: string;
	userName?: string;
	userDisplayName?: string;
	/** COSE algorithm identifier; -7 (ES256) by default. */
	alg: number;
	/** Standard-base64 COSE_Key public key the RP verifies against. */
	publicKeyCose: string;
	/** Standard-base64 raw P-256 scalar. Encrypted at rest with the rest of the entry. */
	privateKey: string;
	/** Always 0: synced passkeys must not increment (a regression reads as a clone). */
	signCount: number;
	createdAt: number;
	lastUsedAt?: number;
	/** PRF secrets. Absent on passkeys made before PRF support; never minted later. */
	prf?: PasskeyPrfSecrets;
	/** CXF `fido2Extensions` members Bramble can't use (largeBlob, ...), kept verbatim (base64url). */
	fido2Extensions?: Record<string, unknown>;
}

/**
 * One superseded password, kept so a rotation that hasn't propagated yet (an IdP
 * can lag by minutes) is recoverable. `changedAt` is the epoch ms at which this
 * value stopped being current, taken from the replacing edit's HLC wall time, so
 * two rotations seconds apart stay distinguishable. Owned by `entry-mutations`:
 * nothing else may write it. See docs/password-changelog.md.
 */
export interface PasswordChange {
	value: string;
	changedAt: number;
}

interface BaseEntryData {
	name: string;
	notes?: string;
	customFields?: CustomField[];
	/** Epoch ms the entry was created; absent on entries older than this field. */
	createdAt?: number;
	/** Epoch ms of the last edit (not bumped by a use). */
	updatedAt?: number;
	/** Epoch ms of the last use (copy/fill); absent until first used. */
	lastUsedAt?: number;
	/**
	 * Free-form labels for organising the vault, searched with `#tag`. Display as typed
	 * but compare case-insensitively; `core/vault/tags.ts` owns every rule about them.
	 * Absent rather than empty when the entry has none.
	 */
	tags?: string[];
	/**
	 * Epoch ms the entry was archived; absent means live. Archiving is a normal entry
	 * update, so it converges through the same last-writer-wins merge as any edit and a
	 * concurrent delete still wins (a tombstone beats a record). Archived entries stay in
	 * the vault and in exports, but leave the list and every autofill projection.
	 */
	archivedAt?: number;
	/** An icon saved on the entry, shown in place of the letter tile (docs/entry-icons.md). Read it
	 *  through `entryIcon`, which checks it. */
	icon?: EntryIcon;
	/** Which write last changed each part (docs/sync-conflicts.md, Phase B); vault/parts.ts writes it. */
	partStamps?: Record<string, Hlc>;
	/** Which write added each list item, by list and item key. */
	itemStamps?: Partial<Record<"urls" | "tags" | "passkeys", Record<string, Hlc>>>;
	/** The version stamp these were written with; a mismatch means a build without them rewrote it. */
	partStampsAt?: Hlc;
}

/**
 * A website credential: the only entry kind that feeds the autofill index and
 * breach checks. `urls` covers every site the same credentials work on (legacy
 * single-`url` vaults are migrated by `normalizeEntryData` on first read).
 */
export interface LoginEntryData extends BaseEntryData {
	type: "login";
	urls: string[];
	username: string;
	password: string;
	totp?: string;
	breach?: BreachStatus;
	/** This device's strength score, remembered so an unlock needn't score every password again.
	 * Per device like `breach`; it counts only while its fingerprint matches the password. */
	strength?: RememberedStrength;
	/** Synced, unlike `breach`: a decision the owner made, not a device's own check. */
	riskAccepted?: RiskAcceptance;
	autofillEnabled?: boolean;
	autoSubmit?: boolean;
	subdomainMatch?: SubdomainMatchMode;
	urlMatches?: Record<string, UriMatchType>;
	/** Passkeys Bramble hosts for this site, in its authenticator role. */
	passkeys?: PasskeyCredential[];
	/** Superseded passwords, newest first, capped at MAX_PASSWORD_CHANGELOG. */
	passwordChangelog?: PasswordChange[];
}

export interface CardEntryData extends BaseEntryData {
	type: "card";
	cardholderName: string;
	number: string;
	brand?: string;
	expMonth: string;
	expYear: string;
	cvv: string;
}

export interface NoteEntryData extends BaseEntryData {
	type: "note";
}

/** A person's name as forms ask for it; the full name is composed, never stored. */
export interface IdentityPerson {
	title?: string;
	first?: string;
	middle?: string;
	last?: string;
}

/** A postal address. `street` holds one line per line; `country` is an ISO 3166-1 alpha-2 code
 * when the app could resolve one, else the text as imported. */
export interface IdentityAddress {
	street?: string;
	city?: string;
	region?: string;
	postalCode?: string;
	country?: string;
}

/** Who you are when a form asks. See docs/identities.md. */
export interface IdentityEntryData extends BaseEntryData {
	type: "identity";
	person?: IdentityPerson;
	email?: string;
	phone?: string;
	company?: string;
	address?: IdentityAddress;
	/** YYYY-MM-DD. */
	birthday?: string;
}

/** An SSH key pair. Stored and copied only, never autofilled. */
export interface SshKeyEntryData extends BaseEntryData {
	type: "ssh-key";
	publicKey: string;
	privateKey: string;
	passphrase?: string;
	keyType?: string;
	/** What you type after `ssh`; the desktop agent offers this key only to these. */
	hosts?: string[];
	/** The agent never offers or signs with this key. Absent means it may. */
	agentDisabled?: true;
}

/**
 * The browser extension's Touch ID passkey (rpID `bramble.sh`), kept by the macOS AutoFill
 * extension. Hidden from every client and never sent off the Mac that made it. See
 * docs/macos-credential-provider.md.
 */
export interface UnlockKeyEntryData extends BaseEntryData {
	type: "unlock-key";
	passkey: PasskeyCredential;
}

export type EntryData =
	| LoginEntryData
	| CardEntryData
	| NoteEntryData
	| SshKeyEntryData
	| IdentityEntryData
	| UnlockKeyEntryData;

export type Entry = EntryData & { id: string };
export type LoginEntry = LoginEntryData & { id: string };
export type CardEntry = CardEntryData & { id: string };
export type SshKeyEntry = SshKeyEntryData & { id: string };

/** Narrows `EntryData`/`Entry` to logins (autofill, breach are login-only). */
export function isLogin<T extends EntryData>(entry: T): entry is Extract<T, LoginEntryData> {
	return entry.type === "login";
}

/**
 * How a joining device unlocks its rebuilt vault: the master password, always. A key-based join
 * was removed - it skipped a check that turned out not to gate anything anyway, and it left
 * password-less vaults as the only caller. They cannot add a device until a per-invite temporary
 * password exists, which has to be enforced by the INVITER before it releases the VEK. See
 * docs/p2p-sync.md.
 */
export type JoinUnlock = { kind: "password"; password: string };

/** Re-auth for deleting a vault: the master password, or a security-key tap. */
export type DeleteVaultAuth = { password: string } | { webauthnKey: true };

import { aliasConfiguredHintKeyFor, aliasHintValue } from "../aliases/config";
import { flagValue } from "../dev-flags";
import { exportToOs } from "../exchange";
import { toKdbxExport } from "../export/kdbx";
import { sealPortableVaultFile } from "../export/portable-vault";
import {
	COMBINE_CONCURRENT_EDITS,
	compareHlc,
	DEVICE_ID_KEY,
	decodeEntriesPayload,
	decodePairingCode,
	type EntryConflict,
	emptyEntriesPayload,
	encodeEntriesPayload,
	ensureDeviceId,
	type FileManifest,
	type FileRecord,
	formatHlc,
	type Hlc,
	type HybridClock,
	INVITE_TTL_MS,
	liveFiles,
	makeClock,
	mergeEntriesPayload,
	PAIRING_CODE_EXPIRED,
	pairingCodeExpired,
	type RosterEntry,
	type SyncedSettings,
	shownFiles,
} from "../sync";
import { deviceNameKey, givenDeviceName } from "../sync/device-names";
import { formerGroups, groupFingerprint, sameVault, withFormerGroup } from "../sync/former-groups";
import { withSyncGroupLock } from "../sync/group-lock";
import {
	formatShortCode,
	parseShortCode,
	SHORT_CODE_BAD_RELAY,
	SHORT_CODE_LENGTH,
	SHORT_CODE_MISMATCH,
	SHORT_CODE_TYPO,
	SHORT_CODE_UNREACHABLE,
	type ShortCode,
} from "../sync/short-code";
import type { GroupAdmission, GroupPasswordChange, JoinedGroup } from "../sync/sync-enrollment";
import {
	holdGroup,
	letGoOfGroup,
	recoverHeldGroup,
	returnGroup,
	syncKeyFor,
} from "../sync/sync-keys";
import type { FileTransferStatus } from "../sync/transport/blob-sync";
import { base64ToBytes, bytesToBase64, sameBytes } from "../util/bytes";
import { defaultDeviceLabel } from "../util/device-label";
import { formatIn } from "../util/format-date";
import type { StrengthScore } from "../util/password-strength";
import { UserFacingError } from "../util/user-facing-error";
import {
	biometricUnlockFlow,
	enableBiometricUnlock,
	reconcileBiometricGate,
} from "../vault/biometric-unlock";
import {
	wrapPasswordSlot as buildPasswordSlot,
	wrapRecoverySlot as buildRecoverySlot,
	buildVaultBytes,
} from "../vault/build-vault";
import { createEntriesBlobStore, loadedKeyFits } from "../vault/entries-blob";
import {
	conflictsOf,
	createEntryMutations,
	emptyVaultEntries,
	type ImportedFile,
	type ImportOptions,
	type OpenedVersion,
	type VaultEntries,
	vaultEntriesFromPayload,
} from "../vault/entry-mutations";
import { entryDataSchema, normalizeEntryData } from "../vault/entry-normalize";
import {
	eraseVaultData as eraseVault,
	RESTORED_COPY_KEY,
	SLOT_CHANGES_KEY,
} from "../vault/erase-vault";
import {
	type AttachInput,
	createFileMutations,
	type FileMeta,
	type ScrubOutcome,
	sealAttachment,
} from "../vault/file-mutations";
import { makeReadDecodedBlob, openEntries as openVaultEntries } from "../vault/open-vault";
import { isVaultOpen, keptOpen, staysOpen } from "../vault/open-vaults";
import { contentChanged } from "../vault/parts";
import { publishToPlatform } from "../vault/publish-index";
import { ReauthFailedError, type VaultReauth } from "../vault/reauth";
import { type KeyFromSlot, undoDeadSlot } from "../vault/recover-entries";
import {
	generateRecoveryCode as makeRecoveryCode,
	normalizeRecoveryCode,
} from "../vault/recovery-code";
import { makeSlotGuard, type OlderCopy, OlderVaultFileError } from "../vault/slot-mark";
import {
	addWebauthnSlot,
	describeWebauthnKeys,
	hasTriedWayIn,
	matchSlotByCredentialId,
	removePasswordSlot,
	removeWebauthnSlot,
	type StoredKeyLabel,
	takesLoneKeys,
	unlockUserVerification,
	upsertRecoverySlot,
	type WebauthnKeyMeta,
} from "../vault/slot-policy";
import { TRANSFER_OUT_KEY } from "../vault/transfer";
import {
	checkMasterPassword,
	everySlotOpens,
	hasMasterPassword,
	masterPasswordId,
	type NewPasswordSlots,
	type SecondFactor,
	SecondFactorError,
	type SecondFactorProblem,
	type SecondFactors,
	type SlotChange,
	secondFactorsOf,
	slotOpens,
	slotsForNewPassword,
	tidySlots,
	type UnlockedWith,
	withSecondFactor,
} from "../vault/two-factor";
import { readBackupSwitch, rekeyTwoFactor, withoutTwoFactor } from "../vault/two-factor-records";
import { isShared, type TwoFactorSlot, twoFactorPayloads } from "../vault/two-factor-slot";
import {
	describeTravel,
	isRemovedUnlockKey,
	keyTravels,
	markOldKeys,
	NO_KEY_RECORDS,
	REMOVED,
	readKeyRecords,
	reconcileUnlockKeys,
	recordsToPublish,
	unlockKeySetting,
	unlockKeysPending,
	unlockKeysState,
	withKeysThatOpen,
} from "../vault/unlock-keys";
import type { VaultColor } from "../vault/vault-colors";
import { displayLabel } from "../vault/vault-registry";
import { visibleEntries } from "../vault/visible";
import {
	allowKey,
	createPrfCredential,
	getPrfSecretAcrossRpIds,
	rpIdFor,
	slotRpId,
	unlockRpIdOrder,
	type WebauthnKeyKind,
} from "../vault/webauthn-ceremony";
import { withKeyChangeLock, withVaultWriteLock } from "../vault/write-lock";
import { type SyncedSettingsAccess, SyncedSettingsContext } from "./synced-settings";
import { useFlag } from "./useFlag";
import { PER_VAULT_PREF_KEYS, PREF_ALIAS_PROVIDER } from "./usePrefs";
import { useSyncEnrollment } from "./useSyncEnrollment";

export type { WebauthnKeyMeta };
export { entryDataSchema };

// Renaming this VALUE would orphan every existing user's key labels; only the constant moved.
const WEBAUTHN_KEY_LABELS_PREF = "pref.securityKeyLabels";
/** Slot id to the rpID its key answered under ("" the implicit one), for slots with no label. */
const WEBAUTHN_KEY_RP_IDS_PREF = "pref.securityKeyRpIds";
/** Set when a vault's damaged file was replaced by the copy saved before it, until dismissed. */

/** A key's secret did not open its slot: the wrong secret, not a refused or missing key. */
export class VerifierMismatchError extends Error {}

/**
 * Whether unlock retries an older key without its PIN when its secret no longer matches. A key
 * added before its PIN existed holds the no-PIN secret, and "preferred" reads the other one once
 * a PIN is set. Off if a device check shows Chrome cannot read a PIN-set key without the PIN.
 * See docs/security-keys-desktop-firefox.md, "Keys use their PIN".
 */
export const REPAIR_WITHOUT_UV = true;

/** A vault just created. Its writes wait until `activeId` is `vaultId`: the app moves to the new
 * vault a render after createVault resolves (docs/multiple-vaults.md, the binding trap). */
export interface CreatedVault {
	vaultId: string;
	recoveryCode: string;
}

/** Reactive vault state. A change here re-renders components that read it. */
export interface VaultState {
	hasVault: boolean;
	isLocked: boolean;
	/** The last lock came from the Lock button, not an auto-lock. Suppresses biometric auto-unlock. */
	lockedByUser: boolean;
	/** The last lock came from leaving the app (mobile), so the unlock returns to the screen it left.
	 * Every other lock unlocks to the list. */
	lockedAway: boolean;
	/** The selected vault is unlocked and its entries are the ones loaded. Unlocked alone isn't
	 * enough: just after a switch, what is loaded is still the last vault's. */
	vaultOpen: boolean;
	/** The vault just selected was open already, and its entries are being read: still `isLocked`, but
	 * no moment to ask for its password. */
	opening: boolean;
	/** Vault has at least one webauthn slot (gates the "Use security key" button). */
	hasWebauthnSlot: boolean;
	/** Vault has a master password, alone or beside a second factor. False for a security-key-only
	 * vault. */
	hasPasswordSlot: boolean;
	/** What an unlock asks for beside the master password, of what this app can ask for. Null when the
	 * password is enough, or there is none. */
	secondFactors: SecondFactors | null;
	/** Unlock methods the last unlocks changed on their own, until dismissed. */
	slotChanges: SlotChange[] | null;
	/** Vault has a recovery code on file. False for pre-recovery-code vaults. */
	hasRecoveryCode: boolean;
	/** This session was unlocked with the recovery code; cleared on lock or vault switch. */
	unlockedWithRecoveryCode: boolean;
	/** Webauthn slots joined with their stored labels, for Settings. */
	webauthnKeys: WebauthnKeyMeta[];
	/** False until mount-time hydration resolves; route guards gate on this. */
	ready: boolean;
	/** A setup-flow join is in progress (created a new vault, now pairing into it). */
	joining: boolean;
	/** The last setup-flow join failure (e.g. password mismatch), or null. */
	joinError: string | null;
	entries: Entry[];
	/** Version of each displayed entry, from the same snapshot as entries. */
	entryStamps: ReadonlyMap<string, Hlc>;
	/** The browser extension's Touch ID keys this device holds, which `entries` leaves out. */
	unlockKeys: (UnlockKeyEntryData & { id: string })[];
	/**
	 * Every attachment the vault shows (see `shownFiles`): not detached, and not taken by a
	 * delete of its entry. Empty where the platform has no file adapter. State, not an action,
	 * or the actions object stops being referentially stable across a change (see
	 * useVault.split.test.tsx).
	 */
	files: FileRecord[];
	/** Whether this platform can store attachments at all; gates the UI. */
	canAttachFiles: boolean;
	/** Whether this platform can hand a decrypted attachment to another app; gates Open. */
	canOpenFiles: boolean;
	/** Whether this platform saves an attachment through a save dialog of its own; gates Save. */
	canSaveFiles: boolean;
	/** Whether this platform picks attachments with its own dialog rather than `<input>`. */
	canPickFiles: boolean;
	/** Entries with sibling versions or a concurrent delete, by id (docs/sync-conflicts.md). */
	conflicts: ReadonlyMap<string, EntryConflict>;
	error: string | null;
	/** A vault exists on disk but its blob couldn't be read/decoded; null when readable. */
	vaultError: string | null;
	/** The vault's file holds unlock methods this device didn't last save (vault/slot-mark): in
	 * the live file, or in the copy saved before it that would replace a damaged one. Nothing opens
	 * or saves until the user chooses to open it anyway. */
	olderVaultFile: OlderCopy | null;
	/** A damaged vault file was replaced by the copy saved before it, so the last save may be
	 * missing. Stays until dismissed. */
	restoredCopy: boolean;
	/** Platform exposes a device-local biometric gate (mobile). Gates the biometric UI entirely. */
	biometricSupported: boolean;
	/** Biometric hardware is present and enrolled, so enabling can be offered. */
	biometricAvailable: boolean;
	/** A VEK is cached behind the biometric gate on this device. */
	biometricEnabled: boolean;
	/** Enrolled modality, for labelling the unlock UI (Face ID vs Touch ID). */
	biometryType: BiometryType;
	/** A biometric is actually enrolled, so a biometry-only gate is possible. False on a
	 * passcode-only device, where passcode fallback is the only gate there is. */
	biometryEnrolled: boolean;
	/** The gate holds the key in memory only, so its switch is the stored pref, not `biometricEnabled`. */
	biometricSessionOnly: boolean;
}

/** Vault actions. Referentially stable for the provider's lifetime. */
/** The open vault as its disk has it. */
export interface DiskVault {
	entries: Entry[];
	files: FileRecord[];
	settings: SyncedSettings | undefined;
	/** Entries in a sync conflict. */
	conflicted: number;
	/** Entries that won't open. */
	unreadable: number;
	/** Each entry's stamp, by id. */
	stamps: ReadonlyMap<string, Hlc>;
}

export interface VaultActions {
	/** `vaultId` names the vault when the caller just minted it and the registry's active id hasn't
	 * caught up through React state yet (restore's first vault). Omit it to unlock the active one. */
	unlock(password: string, vaultId?: string, factor?: SecondFactor): Promise<void>;
	/** From a button, through `leaveVault` (app/entry-save.ts): a running save still needs the key. */
	lock(): Promise<void>;
	/** Lock one vault and leave the others open: the one on screen, which shows its unlock screen, or
	 * one behind it. Where one key is held at a time, `lock`. */
	lockVault(id: string): Promise<void>;
	/** Open the vault although its file holds unlock methods this device didn't last save
	 * (`olderVaultFile`): the user's call. Its methods become the ones kept to from here. */
	openOlderVaultFile(): Promise<void>;
	/** Close the notice that a damaged vault file was replaced by the copy saved before it. */
	dismissRestoredCopy(): void;
	/** Close the notice about `slotChanges`. */
	dismissSlotChanges(): void;
	/** Show another vault: its entries if it's open already, else its unlock screen. The one left stays
	 * open until its own timer closes it; where one key is held at a time it locks. See
	 * docs/multiple-vaults.md "Keeping several vaults open". From a button, through `leaveVault`, as
	 * with `lock`. */
	switchVault(id: string): Promise<void>;
	/** Select a vault with none on screen: from the picker, or going back from another's unlock
	 * screen. It opens at once if it's open already. */
	showVault(id: string): Promise<void>;
	/** Creates a new vault (parallel to any existing ones): its id, and its initial plaintext
	 * recovery code (shown once). `recoveryCode` reuses one another vault made in the same setup
	 * got, so one code opens every vault an import made, as one master password does. */
	createVault(
		password: string,
		label?: string,
		color?: VaultColor,
		recoveryCode?: string,
	): Promise<CreatedVault>;
	/**
	 * Delete the active vault after re-auth (master password, or a security-key tap). This is the
	 * only in-app path that erases a vault's blob: it re-verifies, then erases the bytes and forgets
	 * the record. Returns false if the credential is wrong (nothing is deleted); throws if the
	 * security-key ceremony errors.
	 */
	deleteVault(auth: DeleteVaultAuth): Promise<boolean>;
	/**
	 * Delete a closed vault from the unlock screen, without opening it (#261): one a delete on
	 * another device left listed here, one that won't open, or one whose password is gone. Returns
	 * false, deleting nothing, for the open vault, which deleteVault handles behind a re-auth.
	 */
	deleteLockedVault(id: string): Promise<boolean>;
	/** Remove a vault linking left empty (never the open one; re-checks emptiness). */
	deleteEmptyVault(
		id: string,
		entryCount: number,
		fileCount: number,
		/** The vault's bytes when it was counted: a save since then keeps it. */
		unchangedFrom?: Uint8Array,
		/** Its synced settings when it was counted. */
		settings?: SyncedSettings,
	): Promise<boolean>;
	/** Save an encrypted `.bramble` backup of the vault. Rejects where the platform can't save files. */
	/** Save a backup file. Resolves with any attachments it had to leave out. */
	/** Throws BackupIncompleteError rather than save a backup missing any of the vault. False if
	 * the user cancelled the save (see ShellAdapter.exportBytes). */
	exportVault(): Promise<boolean>;
	/**
	 * Save the vault as a KeePass `.kdbx` (KDBX4), encrypted with `password` — chosen for the
	 * file, unrelated to the master password. Unlike `exportVault` this re-encrypts decrypted
	 * entries, so it only works unlocked, and only after `auth` (see `reauthorize`): the file opens
	 * anywhere under a password of the holder's choosing. Rejects where the platform can't save
	 * files, and with ReauthFailedError when `auth` doesn't check out. False if the user cancelled
	 * the save.
	 */
	exportKdbx(password: string, auth: VaultReauth): Promise<boolean>;
	/**
	 * Save `entries` as a `.bramble` file sealed under `password`, after `auth` as for exportKdbx:
	 * it opens in any Bramble under that password. False if the user cancelled the save.
	 */
	exportSelection(
		entries: readonly (EntryData & { id?: string })[],
		password: string,
		auth: VaultReauth,
	): Promise<boolean>;
	/**
	 * Hand the vault to another app on this device via the OS (FIDO CXP), after `auth` as for
	 * exportKdbx. Like `exportKdbx` this reads decrypted entries, so it needs an unlocked vault;
	 * unlike it, nothing is written to disk. Resolves with any lossy-mapping warnings. Rejects
	 * where the platform has no exchange adapter. See docs/credential-exchange.md.
	 */
	exportToApp(auth: VaultReauth): Promise<string[]>;
	/** Resolves with the new entry's id, or undefined when another vault came on screen meanwhile. */
	addEntry(data: EntryData): Promise<string | undefined>;
	/**
	 * Attach a file to an entry, or to none for a standalone Files item. Rejects where the
	 * platform has no file adapter, so check `canAttachFiles` first.
	 */
	/** Attach a file; resolves to what scrubbing its metadata came to, when that was asked. */
	attachFile(input: AttachInput): Promise<ScrubOutcome | null>;
	/** Tombstone an attachment. Its blob stays until a sweep collects it. */
	detachFile(fileId: string): Promise<void>;
	/** Rename an attachment. Reseals metadata only; no bytes move. */
	renameFile(fileId: string, name: string): Promise<void>;
	/** An attachment's sealed name and type. Decrypted on demand, since the manifest never
	 * holds them in the clear. */
	describeFile(record: FileRecord): Promise<FileMeta>;
	/** Decrypt an attachment and hand it to the OS to open, share or save. Rejects where the
	 * platform cannot, so check `canOpenFiles` first. */
	/** "shown" when the file was shown in its folder rather than opened. See VaultFiles.present. */
	openFile(record: FileRecord): Promise<"shown" | undefined>;
	/** Decrypt an attachment into a place the user picks. False if they cancel. Rejects where
	 * the platform cannot, so check `canSaveFiles` first. */
	saveFile(record: FileRecord): Promise<boolean>;
	/** Whether this device holds an attachment's bytes yet. A file attached on another device
	 * is named by the vault before its bytes arrive (see docs/file-attachments.md). */
	hasFile(record: FileRecord): Promise<boolean>;
	/** Why each of these missing files hasn't arrived; see VaultFiles.transferStatus. */
	fileStatus(hashes: string[]): Promise<Record<string, FileTransferStatus>>;
	/** Pick a file with the platform's own dialog, or null if cancelled. Rejects where there
	 * is none, so check `canPickFiles` first; elsewhere the UI uses `<input type=file>`. */
	pickFile(): Promise<PickedAttachment | null>;
	/**
	 * Add entries in one write, with any files the import brings. Every file is sealed (or, from a
	 * backup, copied over already sealed) first, so one that cannot be stops the import before
	 * anything is written: whole or not at all.
	 * Resolves with the hash of each file stored.
	 */
	importEntries(
		items: EntryData[],
		attachments?: PlacedAttachment[],
		opts?: ImportOptions,
	): Promise<string[]>;
	/**
	 * Open a .bramble to import into this vault: a portable export, or a full backup, whose file
	 * keys are moved over to this vault's key. Null for a wrong password.
	 */
	openBrambleFile(source: RandomAccessSource, key: BackupKey): Promise<ImportResult | null>;
	/** The displayed version of an entry, for an edit form to save against (see `updateEntry`). */
	openVersion(id: string): OpenedVersion | undefined;
	/**
	 * Save an edit. Pass the version the form opened: if another one is displayed by the time it
	 * saves, that one becomes a sibling instead of being overwritten.
	 */
	updateEntry(id: string, data: EntryData, opened?: OpenedVersion): Promise<void>;
	deleteEntry(id: string): Promise<void>;
	/** Delete a bulk selection in one write. Each id is tombstoned, as with `deleteEntry`. */
	deleteEntries(ids: string[]): Promise<void>;
	/** Delete each entry still at the stamp given for it (id to `formatHlc`); one edited since, or in a
	 * conflict, stays.
	 * Resolves with how many went. A move between vaults finishing in its source. */
	deleteEntriesIfUnchanged(expected: ReadonlyMap<string, string>): Promise<number>;
	/**
	 * Archive or restore a selection in one write. Reversible and tombstone-free: the
	 * entries stay in the vault (and in exports) but drop out of the list and of every
	 * autofill projection. Ids already in the requested state are skipped.
	 */
	setEntriesArchived(ids: string[], archived: boolean): Promise<void>;
	/**
	 * Add and/or remove tags across a selection in one write. Removal matches by tag key,
	 * so "work" also removes "Work". Ids whose tags would not change are skipped.
	 */
	setEntriesTags(ids: string[], change: { add?: string[]; remove?: string[] }): Promise<void>;
	/**
	 * Accept warnings on logins, or take acceptances off, in one synced write. A decision is
	 * skipped when its login no longer has the password it was made for.
	 */
	setEntriesAcceptedRisks(decisions: readonly RiskDecision[]): Promise<void>;
	/** Record a use (copy/fill): bumps only the entry's `lastUsedAt`. */
	touchEntry(id: string): Promise<void>;
	/** Save breach check results in one write, without restamping (see `EntryMutations.setBreaches`). */
	setEntriesBreach(results: readonly BreachResult[]): Promise<void>;
	/** Remember strength scores in one write, without restamping (see `EntryMutations.setStrengths`). */
	setEntriesStrength(results: readonly StrengthResult[]): Promise<void>;
	/** Save fetched icons in one write (see `EntryMutations.setIcons`). */
	setEntriesIcon(results: readonly IconResult[]): Promise<void>;
	/** The entry's sibling versions, decrypted, newest first. */
	readConflictVersions(id: string): Promise<ConflictVersion[]>;
	/** Resolve the entry's conflict; every version this device holds is superseded. */
	resolveConflict(id: string, choice: ConflictChoice): Promise<void>;
	/** The current entries, read synchronously: includes writes committed before their
	 * render has landed, so sequential mutations see their own earlier writes. */
	readEntries(): Entry[];
	/** Publish the open vault's autofill index again, after a change it carries that isn't an entry. */
	refreshAutofillIndex(): Promise<void>;
	/** The open vault as its disk has it. Another window's save reaches memory only if the background
	 * made it, so anything that must not miss one reads here. */
	readOpenVaultFromDisk(): Promise<DiskVault>;
	/** A synced setting of the open vault. Throws while that vault is still loading. */
	readSetting(key: string): unknown;
	writeSetting(key: string, value: unknown): Promise<void>;
	verifyMasterPassword(password: string): Promise<boolean>;
	/** Ask again who is at the device. Throws ReauthFailedError when `auth` doesn't check out. */
	reauthorize(auth: VaultReauth | undefined): Promise<void>;
	/** Check a typed master password and, when it's right, derive this device's group admission key
	 * from it, letting in the devices that were waiting. "wrong" derives nothing; otherwise where this
	 * device then stands, "unsupported" when it can't check new devices at all. */
	confirmSyncPassword(password: string): Promise<"wrong" | GroupAdmission>;
	/** Check a recovery code against the vault's recovery slots without changing lock state. */
	verifyRecoveryCode(code: string): Promise<boolean>;
	/** Prove possession of a registered key (a tap) without changing lock state. */
	verifyWithWebauthnKey(): Promise<boolean>;
	/** `currentPassword` absent means a recovery-code reset. `othersOnOldPassword`: this vault syncs,
	 * and its other devices still use the old password until it is changed there too. */
	changeMasterPassword(
		newPassword: string,
		currentPassword?: string,
	): Promise<{ othersOnOldPassword: boolean }>;
	/** Set (or re-enable) the master password by re-wrapping the in-memory VEK, after `auth` as
	 * for exportKdbx: a password is a lasting way in, and the gates below would then take it. */
	setMasterPassword(password: string, auth: VaultReauth): Promise<void>;
	/** Remove the master-password slot, after `auth`. Requires a security key (invariant B). */
	disableMasterPassword(auth: VaultReauth): Promise<void>;
	/** `pin`: the key's PIN typed into Bramble, where the platform takes it there (desktop). */
	unlockWithWebauthnKey(opts?: { pin?: string }): Promise<void>;
	/** `auth` as for exportKdbx: a new key is a new way in. `pin` / `newPin` as for unlock;
	 * `newPin` gives a key that has no PIN its first one. An aborted `signal` stops it between the
	 * check and the key's request, so a cancel during the check adds nothing. `replaces`: the slot
	 * of the same key being added again, whose credential mustn't refuse the new one. */
	registerWebauthnKey(
		label: string,
		kind: WebauthnKeyKind,
		auth: VaultReauth,
		opts?: { pin?: string; newPin?: string; signal?: AbortSignal; replaces?: string },
	): Promise<void>;
	revokeWebauthnKey(slotIdB64: string): Promise<void>;
	/** Generate (or reset) the recovery code; returns the plaintext to show once. */
	generateRecoveryCode(): Promise<string>;
	/** Re-encrypt the vault under a fresh key. Destructive: orphans other devices, invalidates the
	 * recovery code (a new one is returned) and drops security-key slots. See rotateSecret. */
	rotateSecret(password: string, newPassword?: string): Promise<string>;
	/** Pair this vault again with the group that replaced its own when another device rotated the
	 * key, keeping what changed here. Refuses a code from another vault. See pairAgain. */
	pairAgain(pairingCode: string, password: string, opts?: { viaLink?: boolean }): Promise<void>;
	/** `vaultId` as for `unlock`. */
	unlockWithRecoveryCode(code: string, vaultId?: string): Promise<void>;
	/** Cache the in-memory VEK behind the device biometric gate. Requires the vault unlocked.
	 * `allowPasscode` picks the OS gate; re-calling it is how that setting is changed. Turning it on,
	 * or letting the passcode in, is a new way in, so those need `auth` as for exportKdbx. */
	enableBiometric(allowPasscode: boolean, auth?: VaultReauth): Promise<void>;
	/** Forget the device's biometric-cached VEK. */
	disableBiometric(): Promise<void>;
	/** Re-cache the VEK under the gate the settings now ask for, if biometric is enabled.
	 * Never prompts; run after a successful unlock so the gate follows the setting.
	 * `sessionGate`: the stored switch of a session-only gate is on, so arm it. */
	rearmBiometric(allowPasscode: boolean, sessionGate?: boolean): Promise<void>;
	/** Biometric-prompt, unwrap the cached VEK, and unlock. Disables itself if the cache is stale
	 * or the OS invalidated it. `allowPasscode` must match how the gate was armed. */
	unlockWithBiometric(allowPasscode: boolean): Promise<void>;
	/** Re-probe biometric availability + enabled (e.g. when Settings opens). */
	refreshBiometric(): Promise<void>;
	/** Start adding a device: returns a one-time pairing code, and a short code that fetches it (null
	 * over the link), and listens for the joiner. `password` is the re-entered master password
	 * (Item A) that admission-signs the joiner; a vault without one may not pair
	 * (MasterPasswordRequiredError). See docs/short-pairing-code.md. */
	inviteDevice(
		relayUrl: string,
		iceUrl: string | undefined,
		password: string,
		opts?: { viaLink?: boolean },
	): Promise<{ code: string; shortCode: string | null }>;
	/** Join an existing group from a pairing code; rebuilds this device's vault under the chosen unlock method. */
	joinGroup(pairingCode: string, unlock: JoinUnlock, opts?: { viaLink?: boolean }): Promise<void>;
	/** Setup-flow join: create a NEW vault from a pairing code, then run the join in that vault's
	 * context and unlock into it. A code for a group a vault here already holds is refused, or with
	 * `openIfHeld` opens that vault. Resolves when the join completes, with the id of the vault it
	 * opened. Drives `joining` / `joinError`. See docs/multiple-vaults.md. */
	startJoin(
		pairingCode: string,
		unlock: JoinUnlock,
		label?: string,
		opts?: { viaLink?: boolean; openIfHeld?: boolean },
	): Promise<string>;
	/** Revoke a device from the sync group (roster tombstone); propagates over ongoing sync. */
	removeDevice(deviceId: string): Promise<void>;
	/** Turn away the waiting device the user saw: forget it, and tombstone it so no roster brings it
	 * back, or decline one that only introduced itself here alone. False, and nothing done, when
	 * that id no longer waits with those keys and as that kind. */
	removeWaitingDevice(seen: { entry: RosterEntry; introduced: boolean }): Promise<boolean>;
	/** Let in the waiting device the user saw, once this device has a key and a record under it names
	 * that device, and only while that id still waits with those keys. Whether it came in. */
	letInWaitingDevice(seen: RosterEntry): Promise<boolean>;
}

/** The full vault API: reactive state plus actions. */
export interface UseVault extends VaultState, VaultActions {}

/** One sibling version of an entry, decrypted for the compare view. */
export interface ConflictVersion {
	hlc: Hlc;
	data: EntryData;
}

/**
 * A resolution as the UI states it: a sibling is named by its stamp, and `seen` lists the stamps
 * of every sibling the user compared, so a version that synced in meanwhile isn't superseded unseen.
 */
export type ConflictChoice =
	| { kind: "keep"; seen: Hlc[] }
	| { kind: "use"; hlc: Hlc; seen: Hlc[] }
	| { kind: "keepBoth"; hlc: Hlc; seen: Hlc[] };

/** The entry's versions changed after the user looked at them; show them again before resolving. */
export class ConflictChangedError extends Error {}

const sameStamps = (a: readonly Hlc[], b: readonly Hlc[]) =>
	a.length === b.length && a.every((x) => b.some((y) => compareHlc(x, y) === 0));

/** Everything a vault's entry state holds besides the decrypted entries. */
type VaultSyncState = Omit<VaultEntries, "entries">;

function emptyVaultSyncState(): VaultSyncState {
	const { entries: _entries, ...rest } = emptyVaultEntries();
	return rest;
}

const NO_CONFLICTS: ReadonlyMap<string, EntryConflict> = new Map();

/** What the provider's loaded marker compares: a vault's id, or "" before the registry has one. */
const vaultKey = (id: string | null | undefined): string => id ?? "";

// State and actions ride separate contexts so a pure-action consumer (useVaultActions)
// never re-renders on a state change, and the state value carries only state deps.
const VaultStateContext = createContext<VaultState | null>(null);
const VaultActionsContext = createContext<VaultActions | null>(null);

export function VaultProvider({ children }: { children: ReactNode }) {
	const {
		storage: platformStorage,
		crypto: platformCrypto,
		autofill: platformAutofill,
		shell,
		biometric,
		exchange,
		backupCreds,
		backupSlotKeys,
		files: fileAdapter,
		desktopLink,
		slotMarks,
	} = usePlatform();
	// Vault actions reject with copy the screens render directly, so it has to be translated
	// here rather than at each call site. Internal invariants below stay untranslated on purpose.
	const { t } = useLingui();
	const notSaved = useNotSaved();
	const saveWait = useSaveWait();
	// The app operates on one vault at a time; bind its id so this provider's blob reads and
	// writes address the active vault. Metadata stays device-global. See useVaultRegistry.
	const {
		activeId,
		ready: registryReady,
		vaults,
		syncKey,
		createRecord,
		dropActiveRecord,
		forgetEmptyRecord,
		forgetRecord,
		selectVault,
		refresh: refreshRegistry,
	} = useVaultRegistry();
	// Every write through here keeps the mark of the vault's unlock methods (vault/slot-mark).
	const slotGuard = useMemo(
		() => makeSlotGuard(makeVaultScopedStorage(platformStorage, activeId), slotMarks, activeId),
		[platformStorage, slotMarks, activeId],
	);
	const storage = slotGuard.storage;
	// Scope crypto to the active vault the same way storage is scoped, so every VEK-scoped op
	// targets the right vault's key in the background's per-vault map. createVault binds
	// explicitly to the NEW id (below), since the active id lags a fresh vault by a render.
	// See docs/multiple-vaults.md "The scoped view adapter, and the create/join binding trap".
	const crypto = useMemo(
		() => (activeId ? (platformCrypto.withVault?.(activeId) ?? platformCrypto) : platformCrypto),
		[platformCrypto, activeId],
	);
	/** Where the slots of this vault's two-factor backups are kept (backup/two-factor.ts). */
	const keptSlots = useMemo(
		() => ({ meta: storage, crypto, keys: backupSlotKeys }),
		[storage, crypto, backupSlotKeys],
	);
	const secondFactorMessage = useSecondFactorMessage();
	/** The reason said on screen, whichever screen shows the message. */
	const refuse = useCallback(
		(reason: SecondFactorProblem) => secondFactorMessage(new SecondFactorError(reason)),
		[secondFactorMessage],
	);
	// A password check the device made wait (Android counts wrong tries), said as when to retry.
	const sayWhenToRetry = useCallback(
		(e: unknown): never => {
			if (!(e instanceof UnlockWaitError)) throw e;
			throw new Error(t`Too many tries. Try again ${formatIn(e.waitMs)}.`);
		},
		[t],
	);
	const unwrapPassword = useCallback(
		(input: UnwrapPasswordSlotInput) => crypto.unwrapVekPassword(input).catch(sayWhenToRetry),
		[crypto, sayWhenToRetry],
	);
	// And the autofill index, so a native provider's copy names the vault it was written from.
	const autofill = useMemo(
		() =>
			activeId ? (platformAutofill.withVault?.(activeId) ?? platformAutofill) : platformAutofill,
		[platformAutofill, activeId],
	);
	const [hasVault, setHasVault] = useState(false);
	const [isLocked, setIsLocked] = useState(true);
	// Cold start is locked, but nobody locked it; only lock() sets this.
	const [lockedByUser, setLockedByUser] = useState(false);
	const [lockedAway, setLockedAway] = useState(false);
	// Device-local biometric gate (mobile). `available` = hardware present + enrolled;
	// `enabled` = a VEK is cached behind it on this device.
	const [biometricAvailable, setBiometricAvailable] = useState(false);
	const [biometricEnabled, setBiometricEnabled] = useState(false);
	const [biometryType, setBiometryType] = useState<BiometryType>("biometric");
	const [biometryEnrolled, setBiometryEnrolled] = useState(false);
	const [biometricSessionOnly, setBiometricSessionOnly] = useState(false);
	const [ready, setReady] = useState(false);
	const [opening, setOpening] = useState(false);
	// Publish stamps with the entries they describe, never with a later mutation's ref.
	const [{ entries, entryStamps }, setEntrySnapshot] = useState<{
		entries: Entry[];
		entryStamps: ReadonlyMap<string, Hlc>;
	}>(() => ({ entries: [], entryStamps: new Map() }));
	// What every screen gets; the hidden unlock key stays in `entries` for mutations and the mirror.
	const shownEntries = useMemo(() => visibleEntries(entries), [entries]);
	const unlockKeys = useMemo(
		() => entries.filter((e): e is UnlockKeyEntryData & { id: string } => e.type === "unlock-key"),
		[entries],
	);
	const [error, setError] = useState<string | null>(null);
	const [webauthnSlots, setWebauthnSlots] = useState<WebauthnSlot[]>([]);
	const [hasPasswordSlot, setHasPasswordSlot] = useState(false);
	const [secondFactors, setSecondFactors] = useState<SecondFactors | null>(null);
	const [hasRecoveryCode, setHasRecoveryCode] = useState(false);
	const [unlockedWithRecoveryCode, setUnlockedWithRecoveryCode] = useState(false);
	// Set when a vault exists on disk but its blob can't be read/decoded (e.g. an
	// FSA file whose read permission needs a fresh user gesture, or a corrupt blob).
	const [vaultError, setVaultError] = useState<string | null>(null);
	// Both belong to the vault they were seen in, so another vault shows neither.
	const [olderSeen, setOlderSeen] = useState<{ vault?: string; copy: OlderCopy } | null>(null);
	const olderVaultFile = olderSeen && olderSeen.vault === activeId ? olderSeen.copy : null;
	const sawOlderFile = useCallback(
		(copy: OlderCopy | null) => setOlderSeen(copy && { vault: activeId, copy }),
		[activeId],
	);
	const {
		notice: restoredCopyNotice,
		show: showRestoredCopy,
		dismiss: dismissRestoredCopy,
	} = useVaultNotice<true>(storage, activeId ? RESTORED_COPY_KEY(activeId) : null);
	const restoredCopy = restoredCopyNotice === true;
	const sawRestoredCopy = useCallback(() => showRestoredCopy(true), [showRestoredCopy]);
	const {
		notice: slotChanges,
		show: showSlotChanges,
		dismiss: dismissSlotChanges,
	} = useVaultNotice<SlotChange[]>(storage, activeId ? SLOT_CHANGES_KEY(activeId) : null);
	const [webauthnKeyLabels, setWebauthnKeyLabels] = useState<Record<string, StoredKeyLabel>>({});

	// Latest render's reactive state, mirrored to a ref so action callbacks can read
	// current entries / labels / lock state without listing them as deps. That keeps every
	// action referentially stable (its own context, never re-firing pure-action subscribers).
	// Assigned during render: idempotent, the blessed idiom for a latest-value ref.
	const latestRef = useRef({
		entries,
		webauthnKeyLabels,
		isLocked,
		biometricEnabled,
		biometricSessionOnly,
		activeId,
		olderVaultFile,
	});
	latestRef.current = {
		entries,
		webauthnKeyLabels,
		isLocked,
		biometricEnabled,
		biometricSessionOnly,
		activeId,
		olderVaultFile,
	};

	/** The unlock under way: whether it opens its vault. The vault picked stays picked until it ends,
	 * or the one it opens would show under another's name, and the shell go by that other one. */
	const unlockUnderWayRef = useRef<Promise<boolean> | null>(null);
	const holdVault = useCallback(<T,>(unlocking: Promise<T>): Promise<T> => {
		const ends = unlocking.then(
			() => true,
			() => false,
		);
		unlockUnderWayRef.current = ends;
		void ends.then(() => {
			if (unlockUnderWayRef.current === ends) unlockUnderWayRef.current = null;
		});
		return unlocking;
	}, []);
	/** Waits for it to end: true if there was one and it opened its vault. */
	const unlockEnded = useCallback(async () => {
		let opened = false;
		while (unlockUnderWayRef.current) opened = await unlockUnderWayRef.current;
		return opened;
	}, []);

	// Sync metadata kept alongside (not on) the user-facing Entry: per-entry HLC
	// stamps and the deletion graveyard. Held in refs because mutations thread
	// the next value explicitly, mirroring the existing entries-rewrite pattern.
	// Tagged with the vault it belongs to: the device id is per-vault, so a cached clock from the
	// previously active vault would stamp this one's writes with the wrong node. The provider is
	// mounted once for the whole app and vaults switch underneath it, so "cache it forever" is not
	// the same as "cache it for this vault".
	const clockRef = useRef<{ vaultId: string | null; clock: HybridClock } | null>(null);
	// Every mutation rebuilds the payload from this, so anything not threaded through it (stamps,
	// histories, the graveyard, sibling versions, synced settings) is erased by the next entry
	// edit. One ref, reset in one piece, so a closing vault can't leave a field behind.
	// See docs/synced-settings.md and docs/sync-conflicts.md.
	const vaultStateRef = useRef<VaultSyncState>(emptyVaultSyncState());
	// A load shows what it read only if no later load started and no save committed meanwhile.
	const loadSeqRef = useRef(0);
	const commitSeqRef = useRef(0);
	// Which vault those refs hold, or null when they hold none. A mutation rewrites the whole blob
	// from them, so one made before they hold the open vault wipes it, or pours another vault into
	// it. The ref is what writes check; the state is what `synced.ready` reads.
	const loadedVaultRef = useRef<string | null>(null);
	const [loadedVault, setLoadedVault] = useState<string | null>(null);
	const reloadAfterMergeRef = useRef<() => void>(() => {});
	// Records a travelling key's removal (vault/unlock-keys), reached from revokeWebauthnKey, which is
	// defined before the entry mutations the record is written through.
	const recordUnlockKeyRemovalRef = useRef<(slotIdB64: string) => Promise<void>>(async () => {});
	// Moves on when the open vault closes or changes, so a reload that started before can't land after.
	const openGenerationRef = useRef(0);
	const markLoaded = useCallback((key: string | null) => {
		loadedVaultRef.current = key;
		setLoadedVault(key);
	}, []);
	/** Whether the refs still hold the vault this render's actions belong to. With several open, a
	 * slow action can finish after another vault took its place, and its key still works. */
	const holdsOwnVault = useCallback(
		() => loadedVaultRef.current === vaultKey(activeId),
		[activeId],
	);
	// Snapshot the current entry state (latest entries + the stamp/tombstone refs).
	// Reads entries from latestRef so the callback stays stable across entry changes.
	const snapshotEntries = useCallback((): VaultEntries => {
		// Refused rather than written: see loadedVaultRef. The vault on disk is still whole.
		if (!holdsOwnVault()) throw new Error("the open vault has not finished loading");
		return { entries: latestRef.current.entries, ...vaultStateRef.current };
	}, [holdsOwnVault]);
	// Mirrored in state so consumers re-render when a value changes, including when a remote
	// merge lands one. The ref is what mutations thread; this is what the UI reads.
	const [syncedSettings, setSyncedSettings] = useState<SyncedSettings | undefined>(undefined);
	const [conflicts, setConflicts] = useState<ReadonlyMap<string, EntryConflict>>(NO_CONFLICTS);
	// The file manifest rides in vaultStateRef with the rest of the sync state, so every mutation
	// threads it through (docs/file-attachments.md). Mirrored in state so attachment lists
	// re-render, the way syncedSettings is. Only the files shown: the manifest also holds those a
	// deleted entry took, kept in case the entry comes back.
	const [files, setFiles] = useState<FileRecord[]>([]);
	// Read by actions through a ref, as entries are through latestRef, so they stay stable.
	const filesRef = useRef(files);
	filesRef.current = files;

	/** Lazily load this device's id and build its clock. The device id is per-vault (each vault
	 * is its own sync group with its own roster membership), so read/write it under the active
	 * vault's namespaced key. */
	const ensureClock = useCallback(async (): Promise<HybridClock> => {
		const vaultId = activeId ?? null;
		if (clockRef.current?.vaultId !== vaultId) {
			const id = await ensureDeviceId(
				() => storage.getMeta<string>(syncKey(DEVICE_ID_KEY)),
				(_k, v) => storage.setMeta<string>(syncKey(DEVICE_ID_KEY), v),
			);
			clockRef.current = { vaultId, clock: makeClock(id) };
		}
		return clockRef.current.clock;
	}, [storage, syncKey, activeId]);

	/** Take a fresh device id for a (re)join. A device id is stable and persisted, and a tombstoned id
	 * stays dead forever (sticky revocation, B1) — so a device re-added after being revoked must NOT
	 * reuse its old id, or the group's tombstone drops its entry everywhere (it can't see itself and
	 * peers can't see it). The clock moves to `id` with it, so the joiner enters as a genuinely new
	 * member. See docs/p2p-sync-revocation-hardening.md. */
	const rotateDeviceId = useCallback(
		async (id: string): Promise<void> => {
			await storage.setMeta(syncKey(DEVICE_ID_KEY), id);
			clockRef.current = { vaultId: activeId ?? null, clock: makeClock(id) };
		},
		[storage, syncKey, activeId],
	);

	/** Refuse a file whose unlock methods this device didn't last save, and say so on screen. */
	const olderFile = useCallback(
		(e: unknown) => {
			if (!(e instanceof OlderVaultFileError)) return e;
			sawOlderFile(e.copy);
			return new OlderVaultFileError(
				e.copy,
				t`This vault's file is older than the last one saved on this device. Nothing was saved.`,
			);
		},
		[t, sawOlderFile],
	);

	/** Read+decode the vault, falling back to the backup snapshot on decode failure. */
	const readDecodedBlob = useMemo(
		() =>
			makeReadDecodedBlob({
				storage,
				slotGuard,
				onRestored: sawRestoredCopy,
				olderFile,
				onRead: () => sawOlderFile(null),
			}),
		[storage, slotGuard, olderFile, sawOlderFile, sawRestoredCopy],
	);

	const refreshSlotMetadata = useCallback(async () => {
		try {
			const [{ blob }, stored] = await Promise.all([
				readDecodedBlob(),
				storage.getMeta<Record<string, StoredKeyLabel>>(WEBAUTHN_KEY_LABELS_PREF),
			]);
			setWebauthnSlots(findWebauthnSlots(blob));
			setHasPasswordSlot(hasMasterPassword(blob));
			setSecondFactors(secondFactorsOf(blob));
			setHasRecoveryCode(findRecoverySlots(blob).length > 0);
			setWebauthnKeyLabels(stored ?? {});
			setVaultError(null);
		} catch (e) {
			// Don't swallow: a vault that exists but can't be read must surface, not
			// silently degrade to a passwordless/security-key-only unlock screen.
			// An older file reads fine: the unlock screen shows the choice it needs instead.
			const older = e instanceof OlderVaultFileError;
			if (!older) console.error("[vault] could not read vault for slot metadata:", e);
			setWebauthnSlots([]);
			setHasPasswordSlot(false);
			setSecondFactors(null);
			setHasRecoveryCode(false);
			setWebauthnKeyLabels({});
			setVaultError(older ? null : (e as Error).message);
		}
	}, [readDecodedBlob, storage]);

	const openOlderVaultFile = useCallback(async () => {
		const copy = latestRef.current.olderVaultFile;
		if (!copy) return;
		await withVaultWriteLock(() => slotGuard.accept(copy), saveWait);
		sawOlderFile(null);
		if (copy === "snapshot") sawRestoredCopy();
		await refreshSlotMetadata();
	}, [slotGuard, sawOlderFile, sawRestoredCopy, refreshSlotMetadata, saveWait]);

	/**
	 * Publish the autofill index, best-effort.
	 *
	 * A refusal here is not an unlock failure and must never be raised as one. The host refuses
	 * when the lease no longer names the current session, and refusing is the SAFE outcome: it
	 * means stale plaintext was kept out of the index (see the lease notes in the extension's
	 * autofill adapter). The vault is genuinely open either way, so the cost of a refusal is an
	 * index that misses this load, not a vault the user cannot get into.
	 *
	 * Letting it propagate is how a correct master password came to be reported as "unavailable",
	 * with the raw host token rendered in the password field: the VEK unwrapped, this threw, and
	 * so `setIsLocked(false)` never ran. It survived every reopen, because the session generation
	 * only resets when the worker restarts.
	 *
	 * `vaultId` binds the index to a vault this render's `autofill` may not know yet, as the
	 * create/join binding trap does for crypto (docs/multiple-vaults.md).
	 */
	const publishIndex = useCallback(
		async (entries: Entry[], lease: unknown, vaultId?: string) => {
			const target = vaultId
				? (platformAutofill.withVault?.(vaultId) ?? platformAutofill)
				: autofill;
			try {
				await publishToPlatform(target, entries, lease);
			} catch (e) {
				console.warn("[vault] autofill index not updated for this load:", e);
			}
		},
		[autofill, platformAutofill],
	);

	/** Publish the open vault's index again, for a change the index carries that isn't an entry. */
	const refreshAutofillIndex = useCallback(async () => {
		const lease = await autofill.beginIndexUpdate?.().catch(() => undefined);
		if (holdsOwnVault()) await publishIndex(latestRef.current.entries, lease);
	}, [autofill, publishIndex, holdsOwnVault]);

	// Switched back on in AutoFill, macOS holds none of the open vault's suggestions: send them again.
	useEffect(() => {
		if (isLocked || !platformAutofill.onProviderEnabled) return;
		return platformAutofill.onProviderEnabled(() => void refreshAutofillIndex());
	}, [isLocked, platformAutofill, refreshAutofillIndex]);

	/** Read and open the vault's entries, setting aside any it can't decrypt; null when it has none.
	 * `keyFromSlot`: the key was just unwrapped from this file's own slot, so the saved copy may stand
	 * in for entries that won't open under it (vault/recover-entries). */
	const openEntries = useCallback(
		(
			targetId: string | null | undefined,
			superseded?: () => boolean,
			keyFromSlot: KeyFromSlot = false,
		) =>
			openVaultEntries(
				{
					crypto,
					storage,
					readDecodedBlob,
					clock: ensureClock,
					onRestored: sawRestoredCopy,
					olderFile,
				},
				targetId,
				superseded,
				keyFromSlot,
			),
		[readDecodedBlob, crypto, storage, ensureClock, olderFile, sawRestoredCopy],
	);

	/** Decrypt all entries and push the autofill index. */
	// `vaultId` names the vault when the caller just created or selected it and this closure's
	// `activeId` hasn't caught up (the restore screen's first-vault unlock).
	const loadEntries = useCallback(
		async (vaultId?: string, superseded?: () => boolean, keyFromSlot: KeyFromSlot = false) => {
			const targetId = vaultId ?? activeId;
			// The vault shown since keeps its own load.
			const left = () => vaultId === undefined && latestRef.current.activeId !== activeId;
			if (left()) return;
			const load = ++loadSeqRef.current;
			// Bind the eventual plaintext cache publish to the unlocked session that started this
			// load, before any blob read/decrypt await can cross a lock/unlock or vault switch.
			// A lease that cannot be issued is the same class of refusal as one that is rejected
			// later, so it drops the index update rather than the unlock.
			const indexLease = await autofill.beginIndexUpdate?.().catch((e: unknown) => {
				console.warn("[vault] no autofill index lease for this load:", e);
				return undefined;
			});
			let opened: Awaited<ReturnType<typeof openEntries>>;
			for (;;) {
				const commits = commitSeqRef.current;
				opened = await openEntries(targetId, superseded, keyFromSlot);
				// A later load read a newer disk and shows it; a save committed meanwhile is newer than
				// this read, and reading again picks it up.
				if (!opened || load !== loadSeqRef.current || superseded?.() || left()) return;
				if (commits === commitSeqRef.current) break;
			}
			const { diskSeen, payload, decrypted } = opened;
			if (!payload) {
				vaultStateRef.current = { ...emptyVaultSyncState(), diskSeen };
				latestRef.current = { ...latestRef.current, entries: [] };
				markLoaded(vaultKey(targetId));
				setConflicts(NO_CONFLICTS);
				setSyncedSettings(undefined);
				setFiles([]);
				setEntrySnapshot({ entries: [], entryStamps: new Map() });
				await publishIndex([], indexLease, targetId);
				return;
			}
			setSyncedSettings(payload.settings);
			setFiles(liveFiles(payload));
			const loaded = vaultEntriesFromPayload(payload, decrypted);
			const { entries: _entries, ...syncState } = loaded;
			// Stamps and entries change together, as in commitEntries: a write or an opened version
			// read before the render lands would otherwise pair new stamps with old content.
			// What this load read, not what the disk holds by now: a save since then must still merge.
			vaultStateRef.current = { ...syncState, diskSeen };
			latestRef.current = { ...latestRef.current, entries: decrypted };
			markLoaded(vaultKey(targetId));
			setConflicts(conflictsOf(loaded));
			setEntrySnapshot({ entries: decrypted, entryStamps: loaded.stamps });
			await publishIndex(decrypted, indexLease, targetId);
		},
		[openEntries, autofill, publishIndex, activeId, markLoaded],
	);

	// Another window saved: read it, unless this vault has closed or changed by the time that lands.
	const reloadOpenVault = useCallback(() => {
		const generation = openGenerationRef.current;
		void loadEntries(undefined, () => generation !== openGenerationRef.current).catch(() => {});
	}, [loadEntries]);
	useEffect(() => {
		reloadAfterMergeRef.current = reloadOpenVault;
	}, [reloadOpenVault]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: moves on when the open vault changes.
	useEffect(() => {
		openGenerationRef.current++;
	}, [activeId]);

	/** Whether the key loaded now opens this file's entries. */
	const opensWithLoadedKey = useCallback(
		(blob: VaultBlob) =>
			crypto
				.decryptWithVek(bytesToBase64(blob.entriesIv), bytesToBase64(blob.entriesCiphertext))
				.then(
					() => true,
					() => false,
				),
		[crypto],
	);

	/** What an unlock proved about the file's two-factor slots: those that are out of date go, or take
	 * the password just typed. Never fails the unlock; the next one finds the same. */
	const staleSlotsRef = useRef(new Set<string>());
	const tidyTwoFactor = useCallback(
		async (blob: VaultBlob, used: Omit<UnlockedWith, "outOfDate">) => {
			const tidy = await tidySlots(crypto, blob, { ...used, outOfDate: staleSlotsRef.current });
			if (!tidy) return;
			const tidied = await withVaultWriteLock(async () => {
				const { blob: now } = await readDecodedBlob();
				if (!(await loadedKeyFits(crypto, now))) return false;
				await storage.writeVaultBlob(encodeVaultBlob(tidy.apply(now)));
				return true;
			});
			if (!tidied) return;
			showSlotChanges(tidy.changes);
			await refreshSlotMetadata();
			// The provider's copy carries a password slot, which may be one that just went.
			await refreshAutofillIndex();
		},
		[crypto, storage, readDecodedBlob, refreshSlotMetadata, refreshAutofillIndex, showSlotChanges],
	);

	/** With the vault open and its master password just typed or changed: the slots its two-factor
	 * backups are made with, and a restored vault's own (backup/restored.ts). Never fails what it
	 * follows; the next time does the same, and until then those backups wait. */
	const settleBackupSlots = useCallback(
		async (vaultId: string | null | undefined, password: string) => {
			if (!vaultId || loadedVaultRef.current !== vaultKey(vaultId)) return;
			try {
				const { settings } = vaultStateRef.current;
				let { blob } = await readDecodedBlob();
				const own = await ownSlotsAgain(keptSlots, vaultId, blob, settings, password);
				if (own) {
					await withVaultWriteLock(async () => {
						blob = own.apply((await readDecodedBlob()).blob);
						if (!(await everySlotOpens(crypto, blob, password))) {
							throw new Error("the vault's key changed while its slot was made");
						}
						await storage.writeVaultBlob(encodeVaultBlob(blob));
					});
					await own.settled();
					await refreshSlotMetadata();
					await refreshAutofillIndex();
				}
				await keepBackupSlots(keptSlots, vaultId, blob, settings, password);
			} catch (e) {
				console.warn("[vault] the slots for two-factor backups weren't made:", e);
			}
		},
		[crypto, keptSlots, storage, readDecodedBlob, refreshSlotMetadata, refreshAutofillIndex],
	);

	/** What every unlock does once its vault has loaded. */
	const afterOpened = useCallback(
		async (vaultId: string | null, used: Omit<UnlockedWith, "outOfDate"> = {}) => {
			const blob = await readDecodedBlob().then(
				(read) => read.blob,
				() => null,
			);
			// A key change cut short (its window closed, the app was killed) left the vault's group held:
			// it goes back if the key never changed (sync-keys.ts, recoverHeldGroup). Before the slots are
			// tidied, which can give the vault's password another id.
			const passwordId = blob ? masterPasswordId(blob) : undefined;
			const rejoined = await recoverHeldGroup(storage, syncKey, passwordId).catch(() => false);
			if (blob) {
				await tidyTwoFactor(blob, used).catch((e) => {
					console.warn("[vault] tidying the unlock methods failed; the next unlock retries:", e);
				});
			}
			if (used.password !== undefined) await settleBackupSlots(vaultId, used.password);
			if (vaultId) void shell.notifyVaultOpened?.(vaultId);
			if (rejoined) void shell.syncNow?.().catch(() => {});
		},
		[storage, syncKey, shell, readDecodedBlob, tidyTwoFactor, settleBackupSlots],
	);

	/** Open the vault just unlocked: load it, or lock again so nothing syncs a vault that didn't open.
	 * `keyFromSlot` when this window unwrapped its key from a slot of the file, rather than taking one
	 * held from before; `used` is what was typed for it, and `alone` the slot that a password or an
	 * emergency code opened without a second factor. */
	const openUnlocked = useCallback(
		async (
			vaultId: string | null,
			keyFromSlot: KeyFromSlot = false,
			used?: Omit<UnlockedWith, "outOfDate">,
			alone?: { slot: PasswordSlot | RecoverySlot; secret: string },
		) => {
			try {
				await loadEntries(vaultId ?? undefined, undefined, keyFromSlot);
			} catch (e) {
				console.error("[vault] vault failed to open after unlock:", e);
				const wrongKey =
					keyFromSlot &&
					!alone &&
					!(await readDecodedBlob().then(
						({ blob }) => opensWithLoadedKey(blob),
						() => true,
					));
				await (crypto.closeVault?.() ?? crypto.lock()).catch(() => {});
				if (wrongKey) {
					if (used?.slot) staleSlotsRef.current.add(bytesToBase64(used.slot.payload));
					throw refuse("out-of-date");
				}
				const undone =
					alone &&
					(await undoDeadSlot({ crypto, storage }, alone.slot, alone.secret).catch(() => false));
				if (undone) {
					sawRestoredCopy();
					await refreshSlotMetadata();
					throw refuse("out-of-date");
				}
				throw e instanceof UserFacingError ? e : new Error(VAULT_OPEN_FAILED);
			}
			await afterOpened(vaultId, used);
		},
		[
			loadEntries,
			crypto,
			storage,
			readDecodedBlob,
			opensWithLoadedKey,
			afterOpened,
			refuse,
			sawRestoredCopy,
			refreshSlotMetadata,
		],
	);

	/** Drop everything decrypted, in one piece, and show the vault locked. */
	const closeOpenVault = useCallback(() => {
		openGenerationRef.current++;
		vaultStateRef.current = emptyVaultSyncState();
		latestRef.current = { ...latestRef.current, entries: [] };
		markLoaded(null);
		setConflicts(NO_CONFLICTS);
		setSyncedSettings(undefined);
		setFiles([]);
		setEntrySnapshot({ entries: [], entryStamps: new Map() });
		askedAfterCodeUnlock();
		setIsLocked(true);
	}, [markLoaded]);

	/** Before a way in goes into `blob`: it holds the key loaded now, which has to be that file's. The
	 * one a key change loaded isn't, if its window closed before the write. Then the vault locks, and
	 * the next unlock loads the right one. */
	const requireFileKey = useCallback(
		async (blob: VaultBlob, refusal: string) => {
			if (await loadedKeyFits(crypto, blob)) return;
			await (crypto.closeVault?.() ?? crypto.lock()).catch(() => {});
			closeOpenVault();
			throw new Error(refusal);
		},
		[crypto, closeOpenVault],
	);

	// On mount (and when the active vault resolves): detect an existing vault handle and
	// whether crypto is already unlocked (popup reopened mid-session). Waits for the registry
	// so `storage` is bound to the active vault before the first detect.
	useEffect(() => {
		if (!registryReady) return;
		let cancelled = false;
		void (async () => {
			try {
				const has = await storage.hasVaultHandle();
				if (cancelled) return;
				setHasVault(has);
				if (!has) return;

				// A pre-namespacing vault is registered lazily by the storage migration that
				// hasVaultHandle just ran. If the registry was still empty when useVaultRegistry read it
				// (a released single-vault user: flat blob, no registry), re-read it now so the vault is
				// selected and `storage`/`crypto` re-bind to its id - otherwise the unlock is mis-scoped.
				// The re-read flips `activeId`, which re-runs this effect with the right scoping.
				if (vaults.length === 0) {
					await refreshRegistry();
					return;
				}

				await refreshSlotMetadata();

				const locked = await crypto.isLocked();
				if (cancelled) return;
				if (locked) {
					closeOpenVault();
					return;
				}

				try {
					// Open already, from behind another vault: it's the one to sync from here.
					if (activeId) await shell.setActiveVault?.(activeId);
					await loadEntries(undefined, () => cancelled);
					if (cancelled) return;
					if (activeId) void shell.notifyVaultOpened?.(activeId);
				} catch (e) {
					// Reading the vault failed while unlocked (commonly an FSA file whose
					// read permission needs a gesture on popup reopen). Fall back to the
					// unlock screen, where the unlock click re-grants access, instead of
					// showing a misleading empty list.
					console.error("[vault] loadEntries failed on mount; showing unlock screen:", e);
					if (cancelled) return;
					// Locked, then, as it says. Not on the extension, where another window may show the
					// vault (docs/multiple-vaults.md).
					if (!crypto.notifyExternalChange)
						await (crypto.closeVault?.() ?? crypto.lock()).catch(() => {});
					if (!cancelled) setIsLocked(true);
					return;
				}
				// Unlocked only now, as in every other unlock path: whatever mounts under an unlocked
				// vault takes that to mean the vault is in memory. A lock that landed during the load
				// wins, and takes what the load just decrypted with it.
				const lockedSince = await crypto.isLocked();
				if (cancelled) return;
				if (lockedSince) {
					closeOpenVault();
					return;
				}
				if (wasCodeUnlock(activeId ?? null)) setUnlockedWithRecoveryCode(true);
				setIsLocked(false);
				// Session-resume: unlock() won't fire, so commit any parked handoff here.
				void shell.flushPendingCornerCapture().catch(() => {});
			} catch (e) {
				if (!cancelled) setError(String(e));
			} finally {
				if (!cancelled) {
					setReady(true);
					setOpening(false);
				}
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [
		registryReady,
		storage,
		crypto,
		loadEntries,
		shell,
		refreshSlotMetadata,
		vaults.length,
		refreshRegistry,
		activeId,
		closeOpenVault,
	]);

	// Record which vault is unlocked so the background can target it for sync and a reopened popup
	// can restore it. Only WRITE it while unlocked; never clear it here. The background clears it on
	// lock (clearSession). Clearing it on the initially-locked mount (isLocked starts true, before
	// the VEK hydrates) would wipe the id before useVaultRegistry can restore it, dropping a
	// reopened popup onto the picker instead of the unlocked vault.
	//
	// Mobile DOES implement setActiveVault (adapters/shell.ts) — a previous comment here claimed it
	// was absent, which hid the fact that mobile's sync reads this key to pick its target vault.
	// There it also retargets the live roster session, so it is the seam that keeps sync and the
	// process-global VEK pointed at the same vault.
	useEffect(() => {
		if (!isLocked && activeId) void shell.setActiveVault?.(activeId);
	}, [isLocked, activeId, shell]);

	// Not while a vault opens from behind another: its lock screen isn't shown.
	useEffect(() => {
		if (ready && !opening) shell.setVaultOnScreen?.(isLocked ? null : (activeId ?? null));
	}, [ready, opening, isLocked, activeId, shell]);

	// Any unlock clears the lock marks, rather than each of the four unlock paths doing it.
	useEffect(() => {
		if (isLocked) return;
		setLockedByUser(false);
		setLockedAway(false);
	}, [isLocked]);

	// A recovery-code session ends at the next lock or vault switch.
	useEffect(() => {
		if (isLocked) setUnlockedWithRecoveryCode(false);
	}, [isLocked]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: activeId is the change trigger
	useEffect(() => {
		setUnlockedWithRecoveryCode(false);
	}, [activeId]);

	// Reflect a background-initiated lock (auto-lock alarm): drop decrypted state
	// so the guard redirects to the unlock screen.
	useEffect(() => {
		return crypto.onExternalLock((cause) => {
			setLockedAway(cause === "away");
			closeOpenVault();
		});
	}, [crypto, closeOpenVault]);

	// The vault was unlocked elsewhere: in the macOS AutoFill extension, whose key the shell loaded, or
	// in another of the extension's windows. Open it here too, as after this window's own unlock. The
	// id check keeps a stale event from opening another vault; a window already open has nothing to
	// do, and opening it again would tell the others, which would tell it back.
	const isLockedRef = useRef(isLocked);
	isLockedRef.current = isLocked;
	useEffect(() => {
		return crypto.onExternalUnlock?.((vaultId) => {
			if (vaultId !== activeId || !isLockedRef.current) return;
			const opening = openUnlocked(vaultId).then(() => {
				setIsLocked(false);
				void shell.flushPendingCornerCapture().catch(() => {});
			});
			void holdVault(opening).catch((e) =>
				console.error("[vault] an unlock elsewhere did not open the vault:", e),
			);
		});
	}, [crypto, activeId, openUnlocked, shell, holdVault]);

	// Re-decrypt when the background commits a vault write (corner-prompt path)
	// outside this context, keeping in-memory entries in sync with disk.
	useEffect(() => {
		return crypto.onExternalChange(reloadOpenVault);
	}, [crypto, reloadOpenVault]);

	/** Runs with the master password each time it is typed; set once the enrollment hook exists. */
	const afterPasswordEntry = useRef<((password: string) => void) | null>(null);
	/** Moves the group's admission to a new password; set once the enrollment hook exists. */
	const groupPasswordChange = useRef<
		| ((
				current: string | null,
				next: string,
				slotId: string,
		  ) => Promise<GroupPasswordChange | null>)
		| null
	>(null);

	/** Unlock with the master password, decrypt entries, and clear lock state. */
	const unlock = useCallback(
		async (password: string, vaultId?: string, factor?: SecondFactor) => {
			setError(null);
			// Read failures collapse to one generic message; raw decoder errors leak
			// format internals and aren't actionable for end users.
			let blob: VaultBlob;
			try {
				blob = (await readDecodedBlob()).blob;
			} catch (e) {
				console.error("[vault] failed to read vault blob:", e);
				throw new Error(t`Couldn't open this vault. The file may be missing or unreadable.`);
			}
			// More than one where several people's passwords open this file: any of them may be typed.
			const alone = findPasswordSlots(blob);
			if (!hasMasterPassword(blob)) throw new Error(t`This vault has no password set.`);
			if (alone.length === 0 && !factor) {
				// Turned on since this screen read the file: show what it asks for now.
				await refreshSlotMetadata();
				throw refuse("needed");
			}
			// Record the active vault BEFORE the unwrap: the background starts sync the moment the
			// unwrap succeeds (session.ts cryptoHandler), and reads this to pick which vault to sync.
			// Awaited so the write lands first; otherwise the first sync targets the previous vault.
			// An explicit id wins over `activeId`, which a caller that just minted this vault has not
			// seen yet.
			//
			// Never null. The paragraph above used to end by explaining that recording null leaves
			// every untagged crypto op with no vault to resolve, and then the code recorded null
			// anyway whenever neither id was known. Downstream that is not a degraded unlock, it is
			// a failed one: with no active vault the background has no autofill session owner, so
			// the index lease loadEntries takes is refused, unlock throws, and a correct password is
			// reported as wrong. Leaving the existing value alone cannot be worse than clearing it.
			const target = vaultId ?? activeId ?? null;
			if (target !== null) await shell.setActiveVault?.(target);
			let twoFactorSlot: TwoFactorSlot | undefined;
			let openedBy: PasswordSlot | undefined;
			let opened = false;
			let sameTry = false;
			for (const slot of alone) {
				opened = await unwrapPassword({
					password,
					saltB64: bytesToBase64(slot.salt),
					slotIdB64: bytesToBase64(slot.slotId),
					verifierB64: bytesToBase64(slot.verifier),
					wrapIvB64: bytesToBase64(slot.wrapIv),
					wrappedVekB64: bytesToBase64(slot.wrappedVek),
					magicVersion: verifierPrefix(),
					...(sameTry ? { sameTry } : {}),
				});
				if (opened) {
					openedBy = slot;
					break;
				}
				sameTry = true;
			}
			if (!opened && secondFactorsOf(blob)) {
				if (!factor) {
					await refreshSlotMetadata();
					throw refuse("or-second-factor");
				}
				const got = await withSecondFactor(crypto, blob, factor, async (half, again) => {
					const same = sameTry || again.sameTry;
					const ok = await crypto
						.unwrapVekTwoFactor({ password, ...half, ...(same ? { sameTry: same } : {}) })
						.catch(sayWhenToRetry);
					return ok ? true : null;
				}).catch((e: unknown) => {
					throw secondFactorMessage(e);
				});
				opened = got !== null;
				twoFactorSlot = got?.slot;
			}
			if (!opened) throw new Error(t`Incorrect master password`);
			await openUnlocked(
				target,
				twoFactorSlot ? "two-factor" : openedBy,
				{ password, ...(twoFactorSlot ? { slot: twoFactorSlot } : {}) },
				openedBy && { slot: openedBy, secret: password },
			);
			setIsLocked(false);
			afterPasswordEntry.current?.(password);
			// Commit any corner-prompt capture parked while locked, now that the VEK is live.
			void shell.flushPendingCornerCapture().catch(() => {});
		},
		[
			readDecodedBlob,
			refreshSlotMetadata,
			openUnlocked,
			shell,
			activeId,
			t,
			crypto,
			unwrapPassword,
			sayWhenToRetry,
			refuse,
			secondFactorMessage,
		],
	);

	/** Drop the key, the autofill index and everything decrypted, as asked for by hand. */
	const lockWith = useCallback(
		async (dropKey: () => Promise<void>) => {
			// Marked first: an adapter can announce the lock from inside crypto.lock (desktop's does),
			// which shows the unlock screen before this function resumes. Marked after, that screen
			// took it for an auto-lock and "Unlock on open" prompted at the Lock button.
			setLockedByUser(true);
			try {
				await dropKey();
			} catch (e) {
				setLockedByUser(false);
				throw e;
			}
			closeOpenVault();
			setLockedByUser(true);
		},
		[closeOpenVault],
	);

	/** Lock every open vault. */
	const lock = useCallback(
		() =>
			lockWith(async () => {
				await crypto.lock();
				await autofill.clearIndex();
			}),
		[lockWith, crypto, autofill],
	);

	const lockVault = useCallback(
		async (id: string) => {
			const own = staysOpen(platformCrypto, id);
			if (id !== activeId) await own?.closeVault();
			else await (own ? lockWith(own.closeVault) : lock());
		},
		[platformCrypto, activeId, lockWith, lock],
	);

	const showVault = useCallback(
		async (id: string) => {
			// With the selection, in one render: the unlock screen never shows for a vault that's open.
			const open = id !== latestRef.current.activeId && (await isVaultOpen(platformCrypto, id));
			if (await unlockEnded()) return;
			setOpening(open);
			selectVault(id);
		},
		[platformCrypto, selectVault, unlockEnded],
	);

	const switchVault = useCallback(
		async (id: string) => {
			await unlockEnded();
			const keepsOpen = staysOpen(platformCrypto, id) !== null;
			if (!keepsOpen) await lock();
			const open = await isVaultOpen(platformCrypto, id);
			// One render with all of it: the vault left never shows unmarked, and the one picked may
			// prompt.
			if (keepsOpen) closeOpenVault();
			setOpening(open);
			setLockedByUser(false);
			selectVault(id);
		},
		[lock, selectVault, platformCrypto, closeOpenVault, unlockEnded],
	);

	/** Run a get() assertion over the given slots, returning the PRF secret. */
	// Slot wrapping lives in vault/build-vault (shared with device enrollment); these
	// bind the CryptoAdapter and keep the recovery-code normalization at the edge.
	const wrapPasswordSlot = useCallback(
		(password: string): Promise<PasswordSlot> => buildPasswordSlot(crypto, password),
		[crypto],
	);
	const wrapRecoverySlot = useCallback(
		(code: string): Promise<RecoverySlot> => buildRecoverySlot(crypto, normalizeRecoveryCode(code)),
		[crypto],
	);

	// Finish a security-key unlock once the PRF secret is in hand (from a tap, or from
	// the create() ceremony at security-key enrollment): unwrap the VEK, mark unlocked.
	const finishWebauthnUnlock = useCallback(
		async (slot: WebauthnSlot, hmacSecret: Uint8Array): Promise<void> => {
			// See unlock(): record the active vault before the unwrap so sync-on-unlock targets it.
			await shell.setActiveVault?.(activeId ?? null);
			const ok = await crypto.unwrapVekWebauthn({
				hmacSecretB64: bytesToBase64(hmacSecret),
				slotIdB64: bytesToBase64(slot.slotId),
				verifierB64: bytesToBase64(slot.verifier),
				wrapIvB64: bytesToBase64(slot.wrapIv),
				wrappedVekB64: bytesToBase64(slot.wrappedVek),
				magicVersion: verifierPrefix(),
			});
			if (!ok) throw new VerifierMismatchError(t`Security-key unlock failed (verifier mismatch).`);
			await openUnlocked(activeId ?? null, slot);
			setIsLocked(false);
			void shell.flushPendingCornerCapture().catch(() => {});
		},
		[crypto, openUnlocked, shell, activeId, t],
	);

	/** One tap from any registered key, under whichever rpID it lives. Unlock and re-auth share it. */
	const tapAnyWebauthnKey = useCallback(
		async (
			slots: WebauthnSlot[],
			storedLabels: Record<string, StoredKeyLabel>,
			userVerification: UserVerificationRequirement,
			pin?: string,
		) => {
			// The vault file does not record a slot's rpID, so its label does, and a slot without one
			// (a backup restored here) may need each tried, once: where it answered is kept. Per slot of
			// THIS vault: the labels pref is not vault-scoped, so reading it raw would let a key in another
			// vault cost this one an extra prompt. `storedLabels` comes from readKeyLabels.
			const answered =
				(await storage.getMeta<Record<string, string>>(WEBAUTHN_KEY_RP_IDS_PREF)) ?? {};
			const keys = slots.map((s) => {
				const id = bytesToBase64(s.slotId);
				const key = allowKey(s, storedLabels[id]);
				if (key.rpId === null && id in answered) key.rpId = answered[id] || undefined;
				return key;
			});

			// Slots carry their salts, so whichever key is tapped answers with its own: one prompt.
			const attempt = await getPrfSecretAcrossRpIds(
				keys,
				keys[0]!.salt,
				unlockRpIdOrder(keys.map((k) => k.rpId)),
				userVerification,
				pin,
			);
			const used = matchSlotByCredentialId(slots, attempt.rawId);
			const usedId = used && bytesToBase64(used.slotId);
			const rpId = attempt.rpId ?? "";
			if (usedId && !storedLabels[usedId] && answered[usedId] !== rpId) {
				// Not kept, the next unlock guesses again.
				await storage
					.setMeta(WEBAUTHN_KEY_RP_IDS_PREF, { ...answered, [usedId]: rpId })
					.catch(() => {});
			}
			return attempt;
		},
		[storage],
	);

	/**
	 * The labels pref as stored now. Not the mounted state: that loads asynchronously, so a window
	 * that unlocks the instant it opens (the Firefox pop-out handoff does exactly that) would see an
	 * empty map, assume no platform key, try the wrong rpID first, and ask the wrong way.
	 */
	const readKeyLabels = useCallback(
		async () =>
			(await storage.getMeta<Record<string, StoredKeyLabel>>(WEBAUTHN_KEY_LABELS_PREF)) ?? {},
		[storage],
	);

	/** Record how a key answered on a label that does not say yet: with its PIN or not, and whether a
	 * roaming authenticator answered (which lets it travel, docs/security-key-sync.md). Never
	 * overwrites a recorded value, and never invents a label for a slot this device did not add. */
	const backfillKeyFacts = useCallback(
		async (slotIdB64: string, facts: { uv: boolean; roaming?: boolean }) => {
			const labels = await readKeyLabels();
			const existing = labels[slotIdB64];
			if (!existing) return;
			// It just unlocked here, so a key from another device now counts as a way in.
			const { untried: _untried, ...tried } = existing;
			const filled = {
				...tried,
				...(existing.uv === undefined ? { uv: facts.uv } : {}),
				...(existing.roaming === undefined && facts.roaming !== undefined
					? { roaming: facts.roaming }
					: {}),
			};
			if (filled.uv === existing.uv && filled.roaming === existing.roaming && !existing.untried) {
				return;
			}
			const next = { ...labels, [slotIdB64]: filled };
			await storage.setMeta(WEBAUTHN_KEY_LABELS_PREF, next);
			setWebauthnKeyLabels(next);
		},
		[readKeyLabels, storage],
	);

	/** Unlock via a registered security key: one tap, whichever key it is. */
	const unlockWithWebauthnKey = useCallback(
		async (opts: { pin?: string } = {}) => {
			setError(null);
			let slots: WebauthnSlot[];
			try {
				const { blob } = await readDecodedBlob();
				slots = findWebauthnSlots(blob);
			} catch (e) {
				console.error("[vault] failed to read vault blob:", e);
				throw new Error(t`Couldn't open this vault. The file may be missing or unreadable.`);
			}
			if (slots.length === 0) {
				throw new Error(t`No security key registered on this vault.`);
			}

			// Ask the way the keys were added: a key's secret differs with and without its PIN.
			const storedLabels = await readKeyLabels();
			const userVerification = unlockUserVerification(
				slots.map((s) => bytesToBase64(s.slotId)),
				storedLabels,
			);
			const attempt = await tapAnyWebauthnKey(slots, storedLabels, userVerification, opts.pin);
			const used = matchSlotByCredentialId(slots, attempt.rawId);
			if (!used) {
				throw new Error(t`Authenticator returned an unknown credential.`);
			}
			const usedId = bytesToBase64(used.slotId);

			try {
				await finishWebauthnUnlock(used, attempt.hmacSecret);
				await backfillKeyFacts(usedId, attempt);
			} catch (e) {
				if (!(e instanceof VerifierMismatchError)) throw e;
				// An older security key read with its PIN, whose slot holds the no-PIN secret: its owner
				// set a PIN after adding it. One more touch, without the PIN, on that key alone.
				const label = storedLabels[usedId];
				// Not only an unrecorded key: one pinned to uv: false is asked "preferred" as soon as the
				// vault holds another key, and answers with its new PIN just the same.
				const repairable =
					REPAIR_WITHOUT_UV &&
					attempt.uv &&
					label !== undefined &&
					label.uv !== true &&
					(label.kind ?? "securityKey") === "securityKey";
				// A key takes one salt per request. Asked for several keys at once, iOS gave the one that
				// answered another key's salt (#387); asked for that key alone, it can only use its own.
				// The repair above asks it alone too.
				if (!repairable && slots.length < 2) throw e;
				const retry = await getPrfSecretAcrossRpIds(
					[allowKey(used, label)],
					used.salt,
					[attempt.rpId],
					repairable ? "discouraged" : userVerification,
					opts.pin,
				);
				await finishWebauthnUnlock(used, retry.hmacSecret);
				await backfillKeyFacts(usedId, retry);
			}
		},
		[readDecodedBlob, readKeyLabels, finishWebauthnUnlock, tapAnyWebauthnKey, backfillKeyFacts, t],
	);

	/** Check a password without unlocking. One that works only with a second factor needs the vault open. */
	const verifyMasterPassword = useCallback(
		async (password: string) => {
			const { blob } = await readDecodedBlob();
			if (!hasMasterPassword(blob)) return false;
			const matches = await checkMasterPassword(crypto, blob, password);
			// Not "incorrect": no slot here could tell.
			if (matches === null) throw refuse("cannot-check");
			return matches;
		},
		[crypto, readDecodedBlob, refuse],
	);

	/** Check a recovery code against every recovery slot without unlocking. */
	const verifyRecoveryCode = useCallback(
		async (code: string) => {
			const { blob } = await readDecodedBlob();
			const normalized = normalizeRecoveryCode(code);
			for (const slot of findRecoverySlots(blob)) {
				const ok = await crypto.verifyPasswordSlot({
					password: normalized,
					saltB64: bytesToBase64(slot.salt),
					slotIdB64: bytesToBase64(slot.slotId),
					verifierB64: bytesToBase64(slot.verifier),
					magicVersion: verifierPrefix(),
				});
				if (ok) return true;
			}
			return false;
		},
		[crypto, readDecodedBlob],
	);

	/**
	 * Prove possession of a registered key (a tap) without touching lock state.
	 * Authorizes sensitive actions on a password-less vault.
	 */
	const verifyWithWebauthnKey = useCallback(async (): Promise<boolean> => {
		const { blob } = await readDecodedBlob();
		const slots = findWebauthnSlots(blob);
		if (slots.length === 0) return false;
		try {
			// No secret is needed here, so a touch alone must not count as verified: leave it to the
			// key, as a confirm-it's-you prompt always did.
			const attempt = await tapAnyWebauthnKey(slots, await readKeyLabels(), "preferred");
			return matchSlotByCredentialId(slots, attempt.rawId) !== null;
		} catch {
			return false;
		}
	}, [readDecodedBlob, readKeyLabels, tapAnyWebauthnKey]);

	/**
	 * Ask again who is at the device before something an unlocked vault left alone shouldn't allow:
	 * handing the vault out, or adding a way into it. The master password where the vault has one,
	 * and nothing else will do. Where it has none, a tap of one of its keys, or its emergency code:
	 * someone whose keys are gone unlocks with the code, and must still be able to add a new one.
	 */
	const reauthorize = useCallback(
		async (auth: VaultReauth | undefined) => {
			const { blob } = await readDecodedBlob();
			if (hasMasterPassword(blob)) {
				if (!auth || !("password" in auth) || !(await verifyMasterPassword(auth.password))) {
					throw new ReauthFailedError(t`Incorrect master password`);
				}
			} else if (auth && "recoveryCode" in auth) {
				if (!(await verifyRecoveryCode(auth.recoveryCode))) {
					throw new ReauthFailedError(t`Incorrect emergency code`);
				}
			} else if (!auth || !("webauthnKey" in auth) || !(await verifyWithWebauthnKey())) {
				throw new ReauthFailedError(t`Couldn't verify your key. Try again.`);
			}
		},
		[readDecodedBlob, verifyMasterPassword, verifyRecoveryCode, verifyWithWebauthnKey, t],
	);

	/**
	 * Register a new security key against the unlocked vault. Requires the vault
	 * to be unlocked (wraps the in-memory VEK). Usually two taps: create() then a
	 * get() to read the PRF secret, unless the key supports one-tap hmac-secret-mc.
	 */
	const registerWebauthnKey = useCallback(
		async (
			label: string,
			kind: WebauthnKeyKind,
			auth: VaultReauth,
			{
				signal,
				replaces,
				...opts
			}: { pin?: string; newPin?: string; signal?: AbortSignal; replaces?: string } = {},
		) => {
			setError(null);
			const locked = t`Unlock the vault before adding a key.`;
			if (await crypto.isLocked()) throw new Error(locked);
			await reauthorize(auth);
			signal?.throwIfAborted();

			const { blob: before } = await readDecodedBlob();
			if (!takesLoneKeys(before)) throw refuse("needs-update");
			// The keys this vault already has: one of them is refused rather than added twice. Not the
			// one being added again, which may be under the same rpID (a key read without its PIN).
			const others = findWebauthnSlots(before).filter(
				(slot) => bytesToBase64(slot.slotId) !== replaces,
			);
			const exclude = others.map((slot) => slot.credentialId);
			// The salt they use, so one prompt can ask for all of them (askOrder): that of a key under
			// today's rpID first, or two older keys added again one by one would never share one.
			const keyLabels = await readKeyLabels();
			const today = rpIdFor(kind);
			const shares =
				others.find((slot) => slotRpId(keyLabels[bytesToBase64(slot.slotId)]) === today) ??
				others[0];
			const { credentialId, salt, hmacSecret, synced, uv, roaming } = await createPrfCredential(
				label,
				{
					kind,
					...opts,
					exclude,
					salt: shares?.salt,
				},
			);

			const slotIdB64 = await crypto.generateSlotId();
			// Read after the tap, inside the lock: the ceremony takes seconds, and a save that lands
			// meanwhile must not be written over. Wrapped there too, where no other window can change the
			// key.
			await withVaultWriteLock(async () => {
				const { blob } = await readDecodedBlob();
				// On both sides of the wrapping, as opening the slot would take another tap: an unlock in
				// another window can put the file's own key back in the middle.
				await requireFileKey(blob, locked);
				const wrapped = await crypto.wrapVekWebauthn({
					hmacSecretB64: bytesToBase64(hmacSecret),
					slotIdB64,
					magicVersion: verifierPrefix(),
				});
				const slot: WebauthnSlot = {
					kind: SLOT_KIND_WEBAUTHN,
					slotId: base64ToBytes(slotIdB64),
					credentialId,
					salt,
					verifier: base64ToBytes(wrapped.verifier),
					wrapIv: base64ToBytes(wrapped.wrapIv),
					wrappedVek: base64ToBytes(wrapped.wrappedVek),
				};
				await requireFileKey(blob, locked);
				await storage.writeVaultBlob(encodeVaultBlob(addWebauthnSlot(blob, slot)));
			}, saveWait);

			const labels = { ...latestRef.current.webauthnKeyLabels };
			labels[slotIdB64] = {
				label: label.trim() || (kind === "platform" ? "This device" : "Security key"),
				addedAt: Date.now(),
				kind,
				synced,
				uv,
				roaming,
				...(today ? { rpId: today } : {}),
			};
			await storage.setMeta(WEBAUTHN_KEY_LABELS_PREF, labels);

			// A key that can travel goes to the vault's other devices from the effect that publishes keys,
			// once this refresh shows it.
			await refreshSlotMetadata();
		},
		[
			crypto,
			readDecodedBlob,
			readKeyLabels,
			storage,
			refreshSlotMetadata,
			reauthorize,
			t,
			refuse,
			saveWait,
			requireFileKey,
		],
	);

	/** Remove a security-key slot and its stored label. A key that travels is removed on every
	 * device: the removal is recorded first, so a failed write here can't leave it working
	 * elsewhere, and this file's next reconcile drops it if this write didn't. */
	const revokeWebauthnKey = useCallback(
		async (slotIdB64: string) => {
			setError(null);
			// Refused here (the last way in) before the removal can reach any other device.
			removeWebauthnSlot((await readDecodedBlob()).blob, base64ToBytes(slotIdB64));
			await recordUnlockKeyRemovalRef.current(slotIdB64);
			await withVaultWriteLock(async () => {
				const { blob } = await readDecodedBlob();
				// Gone already: the removal's own reconcile, or another window's, took it out first.
				const here = findWebauthnSlots(blob).some((s) => bytesToBase64(s.slotId) === slotIdB64);
				if (!here) return;
				const newBlob = removeWebauthnSlot(blob, base64ToBytes(slotIdB64));
				await storage.writeVaultBlob(encodeVaultBlob(newBlob));
			}, saveWait);
			const labels = { ...latestRef.current.webauthnKeyLabels };
			delete labels[slotIdB64];
			await storage.setMeta(WEBAUTHN_KEY_LABELS_PREF, labels);
			const { [slotIdB64]: gone, ...answered } =
				(await storage.getMeta<Record<string, string>>(WEBAUTHN_KEY_RP_IDS_PREF)) ?? {};
			if (gone !== undefined) await storage.setMeta(WEBAUTHN_KEY_RP_IDS_PREF, answered);
			await refreshSlotMetadata();
		},
		[readDecodedBlob, storage, refreshSlotMetadata, saveWait],
	);

	/** Create a new vault (parallel to any existing ones) with a password slot and an initial recovery slot. */
	const createVault = useCallback(
		async (
			password: string,
			label = "",
			color?: VaultColor,
			recoveryCode?: string,
		): Promise<CreatedVault> => {
			setError(null);
			const isFirst = vaults.length === 0;
			// Register the new vault first so its blob is written under its own id, then selected.
			const newId = await createRecord(label, color);
			// Only the first vault on a device resets sync identity (a clean slate); creating an
			// additional vault must not disturb an existing vault's sync state. Sync state is still
			// device-global until Phase 2 namespaces it per vault. See docs/multiple-vaults.md.
			if (isFirst) await shell.resetSyncState?.();
			// Record the new vault BEFORE generateVek() swaps the process-global VEK. On mobile the
			// swap fires onUnlocked -> maybeStartRosterSync, and the recorded active vault is still
			// the PREVIOUS one, so sync would start a session for that vault while the global key is
			// this new one — a merge then seals the old vault's file with the new vault's key and
			// locks it permanently (issue #27). setActiveVault stops any live session first, so by
			// the time the key moves there is nothing running against the old vault. Mirrors the
			// ordering unlock() already uses.
			await shell.setActiveVault?.(newId);
			// Bind crypto to the NEW vault id explicitly. The ambient `crypto` is still memoized to
			// the previous active id (createRecord only just set the new one via React state), so
			// using it would cache the new vault's VEK under the old id and re-open the original
			// corruption. See docs/multiple-vaults.md "the create/join binding trap".
			const bound = platformCrypto.withVault?.(newId) ?? platformCrypto;
			await bound.generateVek();
			const passwordSlot = await buildPasswordSlot(bound, password);
			const code = recoveryCode ?? makeRecoveryCode();
			const recoverySlot = await buildRecoverySlot(bound, normalizeRecoveryCode(code));
			const bytes = await buildVaultBytes(
				bound,
				[passwordSlot, recoverySlot],
				emptyEntriesPayload(),
			);
			await storage.writeVaultBlob(bytes, newId);
			vaultStateRef.current = {
				...emptyVaultSyncState(),
				diskSeen: decodeVaultBlob(bytes).entriesCiphertext,
			};
			markLoaded(newId);
			setConflicts(NO_CONFLICTS);
			setSyncedSettings(undefined);
			setFiles([]);
			setHasVault(true);
			setEntrySnapshot({ entries: [], entryStamps: new Map() });
			setIsLocked(false);
			// Slot metadata + entries are (re)loaded by the mount effect when it re-runs for the
			// newly selected active id, reading via storage rebound to the new vault.
			return { vaultId: newId, recoveryCode: code };
		},
		[vaults, createRecord, shell, storage, platformCrypto, markLoaded],
	);

	/** Download an encrypted backup of the vault as a `.bramble` file (the encrypted VLT1
	 * blob, so it is safe at rest and still needs the master password to open). */
	// Bound to the active vault: each vault has its own attachment store, so nothing here can
	// read, pack or sweep another vault's files.
	const vaultFiles = useMemo(
		() => (fileAdapter && activeId ? fileAdapter.forVault(activeId) : null),
		[fileAdapter, activeId],
	);

	// Packed exactly as a scheduled backup is, so an exported file restores the same way and
	// carries the vault's attachments with it. Whole or not at all: buildBackup throws rather than
	// lay out a backup missing any of the vault, and the file is streamed, never held.
	const exportVault = useCallback(async (): Promise<boolean> => {
		if (!shell.exportBytes) throw new Error(t`Export isn't available here.`);
		const backup = await buildBackup({
			vault: await storage.readVaultBlob(),
			blobs: vaultFiles?.blobs ?? null,
			decryptWithVek: (iv, ct) => crypto.decryptWithVek(iv, ct),
			protection: activeId ? backupProtection(keptSlots, activeId) : null,
		});
		const stamp = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
		return shell.exportBytes(
			`bramble-vault-${stamp}.bramble`,
			backup.body,
			"application/octet-stream",
		);
	}, [shell, storage, crypto, vaultFiles, keptSlots, activeId, t]);

	/** Export to a KeePass .kdbx under a password the user picks for the file. Reads the
	 * already-decrypted entries (so it needs an unlocked vault) and re-encrypts them in
	 * WASM; the vault's own key never leaves. */
	const exportKdbx = useCallback(
		async (password: string, auth: VaultReauth) => {
			if (!shell.exportBytes) throw new Error(t`Export isn't available here.`);
			if (!crypto.saveKdbx) throw new Error(t`KDBX export isn't available here.`);
			if (!password) throw new Error(t`Choose a password for the exported file.`);
			if (!activeId) throw new Error(t`KDBX export isn't available here.`);
			await reauthorize(auth);
			const describe = (record: FileRecord) => {
				if (!vaultFiles) throw new Error("this platform cannot store file attachments");
				return vaultFiles.sealer.describe(record);
			};
			const out = await toKdbxExport(
				visibleEntries(snapshotEntries().entries),
				filesRef.current,
				t`Attachments`,
				describe,
			);
			// Whole or not at all, as a backup is: a file that hasn't reached this device yet would
			// be missing from an export that looks complete.
			for (const { record } of out.files) {
				if (!(await vaultFiles?.blobs.has(record.hash))) {
					throw new Error(
						t`An attachment hasn't reached this device yet, so the export would be missing it. Try again once it has.`,
					);
				}
			}
			const stamp = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
			const name = `bramble-vault-${stamp}.kdbx`;
			const file = await crypto.saveKdbx({ ...out, vaultId: activeId, name, password });
			try {
				return await shell.exportBytes(name, file, "application/octet-stream");
			} finally {
				// The written file is the vault under a weaker password: it goes once saved, or once
				// the save is cancelled. Another try writes a new one.
				await file.release?.().catch(() => {});
			}
		},
		[shell, crypto, vaultFiles, activeId, reauthorize, snapshotEntries, t],
	);

	/** Send the decrypted entries to another app through the OS. The payload is built inside
	 * the callback, which the adapter runs only after the user has picked a destination. */
	/** Seal entries the caller picked into a `.bramble` under a password chosen for the file. */
	const exportSelection = useCallback(
		async (
			entries: readonly (EntryData & { id?: string })[],
			password: string,
			auth: VaultReauth,
		) => {
			if (!shell.exportBytes) throw new Error(t`Export isn't available here.`);
			await reauthorize(auth);
			const bytes = await sealPortableVaultFile(crypto, entries, password);
			const stamp = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
			return shell.exportBytes(
				`bramble-selection-${stamp}.bramble`,
				bytes,
				"application/octet-stream",
			);
		},
		[shell, crypto, reauthorize, t],
	);

	const exportToApp = useCallback(
		async (auth: VaultReauth) => {
			if (!exchange) throw new Error(t`Transferring to another app isn't available here.`);
			await reauthorize(auth);
			const warnings = await exportToOs(exchange, snapshotEntries().entries, shell.appName);
			// First, because only the first is shown: a file left behind matters more than a field.
			return filesRef.current.length > 0
				? [t`Your attachments weren't sent. They're still here, and in your backups.`, ...warnings]
				: warnings;
		},
		[exchange, shell.appName, reauthorize, snapshotEntries, t],
	);

	/** Re-encrypt all entries with their stamps plus the tombstone list, and write
	 * a new blob; the slot list is unchanged. Stamps come from the caller so a
	 * full rewrite does not re-stamp unchanged entries. */
	// Local entry changes (add/import/update/delete) live behind their own seam:
	// each is a transition that persists and returns the next state, which we
	// commit here. The shared persist primitives also back the sync-enrollment hook.
	const mutations = useMemo(
		() =>
			createEntryMutations({
				crypto,
				storage,
				autofill,
				readDecodedBlob,
				clock: ensureClock,
				onDiskMerged: () => reloadAfterMergeRef.current(),
				saveWait,
				checkFile: async (file) => {
					await vaultFiles?.sealer.describe(file).catch(() => {
						throw notSaved();
					});
				},
			}),
		[crypto, storage, autofill, readDecodedBlob, ensureClock, saveWait, vaultFiles, notSaved],
	);

	// Attachments write through the SAME persist as entry mutations, so the vault keeps one
	// writer and the autofill index cannot drift from disk whichever kind of change caused the
	// write. Null where the platform has no file adapter; the three methods below then reject
	// and the UI hides attachments. See docs/file-attachments.md.
	const fileMutations = useMemo(
		() =>
			vaultFiles
				? createFileMutations({
						sealer: vaultFiles.sealer,
						persist: mutations.persist,
						clock: ensureClock,
					})
				: null,
		[vaultFiles, mutations, ensureClock],
	);

	// Commit a mutation's next state. Only ever runs after a successful persist,
	// so a failed write leaves entries + refs untouched.
	const commitEntries = useCallback(
		(next: VaultEntries) => {
			// Written to its own file; another vault is on screen now.
			if (!holdsOwnVault()) return;
			commitSeqRef.current++;
			const { entries: _entries, ...syncState } = next;
			vaultStateRef.current = syncState;
			setConflicts(conflictsOf(next));
			// Advance the mirror ahead of the render setEntrySnapshot schedules: a second mutation
			// before it lands must snapshot the first one's committed result.
			latestRef.current = { ...latestRef.current, entries: next.entries };
			setSyncedSettings(next.settings);
			setFiles(
				next.manifest ? shownFiles(next.manifest, new Set(next.entries.map((e) => e.id))) : [],
			);
			setEntrySnapshot({ entries: next.entries, entryStamps: next.stamps });
		},
		[holdsOwnVault],
	);

	// What the user added or changed, for backups made after a save. A deletion on its own isn't
	// one, so the last backup still has what was deleted (docs/cloud-storage-backups.md).
	const commitSave = useCallback(
		async (next: VaultEntries) => {
			commitEntries(next);
			await noteSave(storage, activeId);
		},
		[commitEntries, storage, activeId],
	);

	const addEntry = useCallback(
		async (data: EntryData) => {
			const before = snapshotEntries();
			const next = await mutations.add(before, data);
			await commitSave(next);
			const held = new Set(before.entries.map((e) => e.id));
			const added = next.entries.find((e) => !held.has(e.id));
			if (added && savedWantsIcon(added)) void queueIconFetch(storage, [added.id]).catch(() => {});
			return holdsOwnVault() ? added?.id : undefined;
		},
		[mutations, snapshotEntries, commitSave, storage, holdsOwnVault],
	);
	const canAttachFiles = fileMutations !== null;
	const requireFiles = useCallback(() => {
		if (!fileMutations) throw new Error("this platform cannot store file attachments");
		return fileMutations;
	}, [fileMutations]);
	const attachFile = useCallback(
		async (input: AttachInput) => {
			const { entries, scrub } = await requireFiles().attach(snapshotEntries(), input);
			await commitSave(entries);
			return scrub;
		},
		[requireFiles, snapshotEntries, commitSave],
	);
	const detachFile = useCallback(
		async (fileId: string) => commitEntries(await requireFiles().detach(snapshotEntries(), fileId)),
		[requireFiles, snapshotEntries, commitEntries],
	);
	const renameFile = useCallback(
		async (fileId: string, name: string) =>
			commitSave(await requireFiles().rename(snapshotEntries(), fileId, name)),
		[requireFiles, snapshotEntries, commitSave],
	);
	const describeFile = useCallback(
		async (record: FileRecord): Promise<FileMeta> => {
			if (!vaultFiles) throw new Error("this platform cannot store file attachments");
			return vaultFiles.sealer.describe(record);
		},
		[vaultFiles],
	);
	const canOpenFiles = !!vaultFiles?.present;
	const canSaveFiles = !!vaultFiles?.save;
	const canPickFiles = !!vaultFiles?.pick;
	const pickFile = useCallback(async (): Promise<PickedAttachment | null> => {
		if (!vaultFiles?.pick) throw new Error("this platform has no file dialog of its own");
		return vaultFiles.pick();
	}, [vaultFiles]);
	const openFile = useCallback(
		async (record: FileRecord): Promise<"shown" | undefined> => {
			if (!vaultFiles?.present) throw new Error("this platform cannot open attachments");
			return vaultFiles.present(record);
		},
		[vaultFiles],
	);
	const saveFile = useCallback(
		async (record: FileRecord): Promise<boolean> => {
			if (!vaultFiles?.save) throw new Error("this platform cannot save attachments");
			return vaultFiles.save(record);
		},
		[vaultFiles],
	);
	const hasFile = useCallback(
		async (record: FileRecord): Promise<boolean> => !!(await vaultFiles?.blobs.has(record.hash)),
		[vaultFiles],
	);
	const fileStatus = useCallback(
		async (hashes: string[]): Promise<Record<string, FileTransferStatus>> =>
			(await vaultFiles?.transferStatus?.(hashes)) ?? {},
		[vaultFiles],
	);

	const openBramble = useCallback(
		(source: RandomAccessSource, key: BackupKey) =>
			openBrambleFile(
				{
					crypto,
					describe: describeFile,
					held: new Set(snapshotEntries().entries.map((e) => e.id)),
				},
				source,
				key,
			).catch((e: unknown) => {
				throw secondFactorMessage(e);
			}),
		[crypto, describeFile, snapshotEntries, secondFactorMessage],
	);

	const importEntries = useCallback(
		async (
			items: EntryData[],
			attachments: PlacedAttachment[] = [],
			opts?: ImportOptions,
		): Promise<string[]> => {
			const files: ImportedFile[] = [];
			for (const a of attachments) {
				if (!vaultFiles) throw new Error("this platform cannot store file attachments");
				const sealed =
					a.source.kind === "sealed"
						? await storeSealedAttachment(vaultFiles.blobs, a.source)
						: (await sealAttachment(vaultFiles.sealer, { ...a, source: a.source })).file;
				files.push(
					"item" in a.onto
						? { sealed, item: items.indexOf(a.onto.item) }
						: { sealed, entryId: a.onto.entryId },
				);
			}
			await commitSave(await mutations.importMany(snapshotEntries(), items, files, opts));
			return files.map((f) => f.sealed.hash);
		},
		[mutations, snapshotEntries, commitSave, vaultFiles],
	);
	const openVersion = useCallback((id: string): OpenedVersion | undefined => {
		const data = latestRef.current.entries.find((e) => e.id === id);
		const hlc = vaultStateRef.current.stamps.get(id);
		return data && hlc ? { hlc, ...vaultStateRef.current.causal.get(id), data } : undefined;
	}, []);
	const updateEntry = useCallback(
		async (id: string, data: EntryData, opened?: OpenedVersion) => {
			const before = snapshotEntries();
			const next = await mutations.update(before, id, data, opened);
			commitEntries(next);
			const saved = next.entries.find((e) => e.id === id);
			const was = before.entries.find((e) => e.id === id);
			if (saved && (!was || contentChanged(was, saved))) await noteSave(storage, activeId);
			if (saved && savedWantsIcon(saved, was)) {
				void queueIconFetch(storage, [id]).catch(() => {});
			}
			// A save that left siblings may combine with them: a load combines and writes it back.
			if (COMBINE_CONCURRENT_EDITS && next.conflicts.some((e) => e.id === id)) {
				await loadEntries();
			}
		},
		[mutations, snapshotEntries, commitEntries, loadEntries, storage, activeId],
	);
	const deleteEntry = useCallback(
		async (id: string) => commitEntries(await mutations.remove(snapshotEntries(), id)),
		[mutations, snapshotEntries, commitEntries],
	);
	const deleteEntries = useCallback(
		async (ids: string[]) => commitEntries(await mutations.removeMany(snapshotEntries(), ids)),
		[mutations, snapshotEntries, commitEntries],
	);
	const deleteEntriesIfUnchanged = useCallback(
		async (expected: ReadonlyMap<string, string>) => {
			const current = snapshotEntries();
			// A conflict that synced in since keeps its stamp; the delete would take the other version.
			const conflicted = conflictsOf(current);
			const ids = [...expected]
				.filter(([id, hlc]) => {
					const now = current.stamps.get(id);
					return now !== undefined && formatHlc(now) === hlc && !conflicted.has(id);
				})
				.map(([id]) => id);
			if (ids.length > 0) commitEntries(await mutations.removeMany(current, ids));
			return ids.length;
		},
		[mutations, snapshotEntries, commitEntries],
	);
	const setEntriesArchived = useCallback(
		async (ids: string[], archived: boolean) =>
			commitSave(await mutations.setArchived(snapshotEntries(), ids, archived)),
		[mutations, snapshotEntries, commitSave],
	);
	const setEntriesTags = useCallback(
		async (ids: string[], change: { add?: string[]; remove?: string[] }) =>
			commitSave(await mutations.setTags(snapshotEntries(), ids, change)),
		[mutations, snapshotEntries, commitSave],
	);
	const touchEntry = useCallback(
		async (id: string) => commitEntries(await mutations.touch(snapshotEntries(), id)),
		[mutations, snapshotEntries, commitEntries],
	);
	const setEntriesAcceptedRisks = useCallback(
		async (decisions: readonly RiskDecision[]) =>
			commitEntries(await mutations.setAcceptedRisks(snapshotEntries(), decisions)),
		[mutations, snapshotEntries, commitEntries],
	);
	const setEntriesBreach = useCallback(
		async (results: readonly BreachResult[]) =>
			commitEntries(await mutations.setBreaches(snapshotEntries(), results)),
		[mutations, snapshotEntries, commitEntries],
	);
	const setEntriesStrength = useCallback(
		async (results: readonly StrengthResult[]) =>
			commitEntries(await mutations.setStrengths(snapshotEntries(), results)),
		[mutations, snapshotEntries, commitEntries],
	);
	const setEntriesIcon = useCallback(
		async (results: readonly IconResult[]) =>
			commitEntries(await mutations.setIcons(snapshotEntries(), results)),
		[mutations, snapshotEntries, commitEntries],
	);
	// Decrypted on demand only: siblings never reach the list, autofill or the index.
	const readConflictVersions = useCallback(
		async (id: string): Promise<ConflictVersion[]> => {
			const siblings = vaultStateRef.current.conflicts
				.filter((e) => e.id === id)
				.sort((a, b) => compareHlc(b.hlc, a.hlc));
			const plaintexts = await crypto.decryptEntries(
				siblings.map(({ ciphertext, iv, wrappedDek, dekIv }) => ({
					ciphertext,
					iv,
					wrappedDek,
					dekIv,
				})),
			);
			return siblings.flatMap((e, i) => {
				const plaintext = plaintexts[i];
				return plaintext == null
					? []
					: [{ hlc: e.hlc, data: normalizeEntryData(JSON.parse(plaintext)) }];
			});
		},
		[crypto],
	);
	const resolveConflict = useCallback(
		async (id: string, choice: ConflictChoice) => {
			const versions = await readConflictVersions(id);
			const changed = () =>
				new ConflictChangedError(
					t`These versions changed while you were comparing them. Have another look.`,
				);
			if (
				!sameStamps(
					versions.map((v) => v.hlc),
					choice.seen,
				)
			)
				throw changed();
			// Every version the kept entry replaces, so its passwords go into the changelog.
			const siblings = versions.map((v) => v.data);
			if (choice.kind === "keep") {
				await commitSave(
					await mutations.resolve(snapshotEntries(), id, { kind: "keep", superseded: siblings }),
				);
				return;
			}
			const chosen = versions.find((v) => compareHlc(v.hlc, choice.hlc) === 0);
			if (!chosen) throw changed();
			const others = versions.filter((v) => v !== chosen).map((v) => v.data);
			const shown = latestRef.current.entries.find((e) => e.id === id);
			await commitSave(
				await mutations.resolve(
					snapshotEntries(),
					id,
					choice.kind === "use"
						? {
								kind: "use",
								data: chosen.data,
								superseded: [...(shown ? [shown] : []), chosen.data, ...others],
								// Its own stamp and history, so the content taken keeps its part stamps.
								version: vaultStateRef.current.conflicts.find(
									(e) => e.id === id && compareHlc(e.hlc, chosen.hlc) === 0,
								),
							}
						: { kind: "keepBoth", data: chosen.data, superseded: others },
				),
			);
		},
		[mutations, snapshotEntries, commitSave, readConflictVersions, t],
	);
	const readEntries = useCallback((): Entry[] => latestRef.current.entries, []);
	const readSetting = useCallback(
		(key: string): unknown => snapshotEntries().settings?.[key]?.value,
		[snapshotEntries],
	);
	const writeSetting = useCallback(
		async (key: string, value: unknown) => {
			commitEntries(await mutations.setSetting(snapshotEntries(), key, value));
		},
		[mutations, snapshotEntries, commitEntries],
	);

	// Security keys that travel (docs/security-key-sync.md): write every record into this file's slots,
	// then publish this device's own. Only here, through the slot-guarded storage, so every change to
	// the file's slots is still this device's own. One run at a time: the effect below and a key change
	// may both ask.
	const unlockKeysRunRef = useRef<Promise<void>>(Promise.resolve());
	const syncUnlockKeys = useCallback((): Promise<void> => {
		// The vault this run was asked for: the storage and crypto it holds are that vault's.
		const vault = activeId;
		const run = async () => {
			if (latestRef.current.activeId !== vault) return;
			if (loadedVaultRef.current !== vaultKey(vault)) return;
			if (await crypto.isLocked()) return;
			const here = {
				addedBy: (await storage.getMeta<string>(syncKey(DEVICE_ID_KEY))) ?? undefined,
				addedOn: (await shell.deviceLabel?.()) ?? defaultDeviceLabel(),
			};
			const { done, publish } = await withVaultWriteLock(async () => {
				const { blob } = await readDecodedBlob();
				// The records as this view holds them, with any the file has since (a removal another
				// window wrote): reconciling from memory alone could put back a key removed meanwhile.
				const disk =
					blob.entriesCiphertext.length === 0
						? emptyEntriesPayload()
						: decodeEntriesPayload(
								await crypto.decryptWithVek(
									bytesToBase64(blob.entriesIv),
									bytesToBase64(blob.entriesCiphertext),
								),
							);
				const { settings } = mergeEntriesPayload(
					{ ...emptyEntriesPayload(), settings: snapshotEntries().settings },
					{ ...emptyEntriesPayload(), settings: disk.settings },
				);
				const records = await readKeyRecords(crypto, settings);
				const labels = await readKeyLabels();
				const done = reconcileUnlockKeys(blob, records, labels);
				if (done.added.length > 0 || done.removed.length > 0) {
					await storage.writeVaultBlob(encodeVaultBlob(done.blob));
				}
				// Sealed in here too, under the key that opens the file the slots are in.
				const slots = findWebauthnSlots(done.blob);
				return { done, publish: await recordsToPublish(crypto, slots, labels, records, here) };
			});
			const labelIds = Object.keys(done.labels);
			if (labelIds.length > 0 || done.removed.length > 0) {
				const next = { ...(await readKeyLabels()), ...done.labels };
				for (const id of done.removed) delete next[id];
				await storage.setMeta(WEBAUTHN_KEY_LABELS_PREF, next);
			}
			for (const [name, record] of publish) {
				// Removed meanwhile: never written over.
				if (isRemovedUnlockKey(snapshotEntries().settings?.[name]?.value)) continue;
				await writeSetting(name, record);
			}
			// Whatever this run wrote: another window of the vault may have written the same keys first,
			// leaving this one's list behind the file with nothing left for it to write.
			await refreshSlotMetadata();
		};
		const next = unlockKeysRunRef.current.then(run).catch((e: unknown) => {
			console.warn(
				"[vault] security keys from other devices weren't brought in; the next open retries:",
				e,
			);
		});
		unlockKeysRunRef.current = next;
		return next;
	}, [
		activeId,
		crypto,
		readDecodedBlob,
		readKeyLabels,
		storage,
		syncKey,
		shell,
		snapshotEntries,
		writeSetting,
		refreshSlotMetadata,
	]);

	// A key of this device's that would travel gets a removal even before it was published, so a
	// publish still under way leaves it out (it checks for a removal right before writing).
	const recordUnlockKeyRemoval = useCallback(
		async (slotIdB64: string) => {
			const name = unlockKeySetting(slotIdB64);
			const recorded = vaultStateRef.current.settings?.[name] !== undefined;
			const slot = findWebauthnSlots((await readDecodedBlob()).blob).find(
				(s) => bytesToBase64(s.slotId) === slotIdB64,
			);
			const wouldTravel =
				flagValue("securityKeySync") && slot
					? keyTravels(slot, (await readKeyLabels())[slotIdB64])
					: false;
			if (!recorded && !wouldTravel) return;
			await writeSetting(name, REMOVED);
		},
		[writeSetting, readDecodedBlob, readKeyLabels],
	);

	useEffect(() => {
		recordUnlockKeyRemovalRef.current = recordUnlockKeyRemoval;
	}, [recordUnlockKeyRemoval]);

	/**
	 * Write the slots a new master password makes (`slotsForNewPassword`), all in one write. Shared
	 * core of set, re-enable, and change. Does NOT rotate the VEK (other slots depend on it), only
	 * the password's KEK + verifier. The slots open the file before it is written, and it is put back
	 * unless what was written is what the disk holds. `locked` says why it can't be done locked.
	 */
	const writeMasterPassword = useCallback(
		async (password: string, slots: NewPasswordSlots, locked: string) => {
			const failed = () => new Error(t`Couldn't save the master password. Please try again.`);
			// The slow part is done: read and write inside the lock, so a save that landed while the
			// password was stretched isn't written over, and putting the file back can't undo anyone else's.
			await withVaultWriteLock(async () => {
				const { blob } = await readDecodedBlob();
				await requireFileKey(blob, locked);
				const next = slots.apply(blob);
				// Another window may have changed the key while they were made, even there and back.
				const open = await everySlotOpens(crypto, next, password).catch(() => {
					throw failed();
				});
				if (!open) throw notSaved();
				const bytes = encodeVaultBlob(next);
				await storage.writeVaultBlob(bytes);
				const written = await readDecodedBlob().catch(() => null);
				if (!written || !sameBytes(written.bytes, bytes)) {
					await slotGuard.undoWrite(blob).catch(() => false);
					throw failed();
				}
			}, saveWait);
			await refreshSlotMetadata();
			// The provider's copy carries the password slot: the old password must stop opening it.
			await refreshAutofillIndex();
			await settleBackupSlots(activeId, password);
		},
		[
			crypto,
			readDecodedBlob,
			storage,
			slotGuard,
			refreshSlotMetadata,
			refreshAutofillIndex,
			settleBackupSlots,
			activeId,
			t,
			saveWait,
			notSaved,
			requireFileKey,
		],
	);

	/** Change the master password. Requires the vault unlocked; does not rotate the VEK. */
	const changeMasterPasswordNow = useCallback(
		async (newPassword: string, currentPassword?: string) => {
			setError(null);
			const locked = t`Unlock the vault before changing the master password.`;
			if (await crypto.isLocked()) throw new Error(locked);
			const { blob } = await readDecodedBlob();
			if (!hasMasterPassword(blob)) {
				throw new Error(t`This vault has no master password to change.`);
			}
			// The new slots' id first: the group's admission moves to it before they are written.
			const slots = await slotsForNewPassword(crypto, blob, newPassword).catch((e: unknown) => {
				throw secondFactorMessage(e);
			});
			const change = await groupPasswordChange.current?.(
				currentPassword ?? null,
				newPassword,
				slots.id,
			);
			try {
				await writeMasterPassword(newPassword, slots, locked);
			} catch (e) {
				await change?.revert().catch(() => {});
				throw e;
			}
			// Only now: a link published before a failed save would leave every other device behind.
			// The password has changed either way; records that fail to go out wait for the next unlock.
			await change?.publish().catch((e) => {
				console.warn("[sync] the password change's records go out at the next unlock:", e);
			});
			return { othersOnOldPassword: change?.othersOnOldPassword ?? false };
		},
		[crypto, readDecodedBlob, writeMasterPassword, t, secondFactorMessage],
	);
	const changeMasterPassword = useCallback(
		(newPassword: string, currentPassword?: string) =>
			withKeyChangeLock(() => changeMasterPasswordNow(newPassword, currentPassword), saveWait),
		[changeMasterPasswordNow, saveWait],
	);

	/** Set (or re-enable) the master password. Requires the vault unlocked, and `auth`. */
	const setMasterPassword = useCallback(
		async (password: string, auth: VaultReauth) => {
			setError(null);
			const locked = t`Unlock the vault before setting a master password.`;
			if (await crypto.isLocked()) throw new Error(locked);
			await reauthorize(auth);
			const { blob } = await readDecodedBlob();
			if (isShared(blob)) throw refuse("several-people");
			// It would open the vault alone.
			if (!takesLoneKeys(blob)) throw refuse("needs-update");
			await writeMasterPassword(
				password,
				await slotsForNewPassword(crypto, blob, password),
				locked,
			);
			afterPasswordEntry.current?.(password);
		},
		[crypto, readDecodedBlob, writeMasterPassword, reauthorize, t, refuse],
	);

	/** Remove the master-password slot. Requires the vault unlocked, `auth`, and a security key
	 * (invariant B). */
	const disableMasterPassword = useCallback(
		async (auth: VaultReauth) => {
			setError(null);
			if (await crypto.isLocked()) {
				throw new Error(t`Unlock the vault before disabling the master password.`);
			}
			// Pairing needs the password, and a synced vault can pair again at any time.
			if ((await storage.getMeta(syncKey("sync.group"))) != null) {
				throw new Error(
					t`Disconnect this device from sync before turning off the master password.`,
				);
			}
			await reauthorize(auth);
			const labels = await readKeyLabels();
			await withVaultWriteLock(async () => {
				const { blob } = await readDecodedBlob();
				if (isShared(blob)) throw refuse("several-people");
				if (twoFactorPayloads(blob).length > 0) throw refuse("needs-update");
				// Throws (invariant B) if no security key remains to unlock with.
				const newBlob = removePasswordSlot(blob);
				// A key from another device that never unlocked here may not work here at all.
				if (!hasTriedWayIn(newBlob, labels, bytesToBase64)) {
					throw new Error(
						t`Unlock with one of your keys on this device once before you can turn off the master password.`,
					);
				}
				await storage.writeVaultBlob(encodeVaultBlob(newBlob));
			}, saveWait);
			await refreshSlotMetadata();
			await refreshAutofillIndex();
		},
		[
			crypto,
			readDecodedBlob,
			readKeyLabels,
			storage,
			syncKey,
			refreshSlotMetadata,
			refreshAutofillIndex,
			reauthorize,
			t,
			refuse,
			saveWait,
		],
	);

	/** Which attachments open under the loaded key: a key change must not lose one that did. */
	const filesThatOpen = useCallback(
		async (manifest: FileManifest | undefined): Promise<boolean[]> => {
			const files = manifest?.files ?? [];
			if (files.length === 0) return [];
			if (!vaultFiles) {
				throw new Error(t`Changing the key isn't available here for a vault with attachments.`);
			}
			return Promise.all(
				files.map((f) =>
					vaultFiles.sealer.describe(f).then(
						() => true,
						() => false,
					),
				),
			);
		},
		[vaultFiles, t],
	);

	/** Attachment keys moved from the key `before`'s password slot wraps to the loaded one, through
	 * the full-backup path; sealed bytes and names stay. Throws if one that opened before doesn't. */
	const rewrapFileKeys = useCallback(
		async (
			manifest: FileManifest | undefined,
			opened: readonly boolean[],
			before: VaultBlob,
			password: string,
		): Promise<FileManifest | undefined> => {
			const files = manifest?.files ?? [];
			if (!manifest || files.length === 0) return manifest;
			const slot = findPasswordSlot(before);
			if (!slot || !crypto.openVaultBackup) {
				throw new Error("this platform can't move the attachments' keys");
			}
			const moved = await crypto.openVaultBackup({
				password,
				file: {
					slotId: bytesToBase64(slot.slotId),
					salt: bytesToBase64(slot.salt),
					verifier: bytesToBase64(slot.verifier),
					wrapIv: bytesToBase64(slot.wrapIv),
					wrappedVek: bytesToBase64(slot.wrappedVek),
					entriesIv: bytesToBase64(before.entriesIv),
					entriesCiphertext: bytesToBase64(before.entriesCiphertext),
				},
				magicVersion: verifierPrefix(),
				entries: [],
				files: files.map(({ wrappedFek, fekIv }) => ({ wrappedFek, fekIv })),
			});
			if (!moved) throw new Error("the old key wouldn't open to move the attachments' keys");
			const next = {
				...manifest,
				files: files.map((f, i) => {
					const key = moved.files[i];
					return key ? { ...f, wrappedFek: key.wrappedFek, fekIv: key.fekIv } : f;
				}),
			};
			const now = await filesThatOpen(next);
			if (opened.some((was, i) => was && !now[i])) {
				throw new Error("an attachment wouldn't open under the new key");
			}
			return next;
		},
		[crypto, filesThatOpen],
	);

	const openBackupCreds = useCallback(
		() =>
			openCredsToRekey(
				storage,
				[...new Set([...(activeId ? [activeId] : []), ...vaults.map((v) => v.id)])],
				(c) => crypto.decryptWithVek(c.iv, c.ciphertext),
			),
		[storage, activeId, vaults, crypto],
	);

	/** Once the vault is written under its new key. A failure can't undo that: a backup then says its
	 * credentials don't open. */
	const keepBackupCreds = useCallback(
		(sealed: RekeyedCreds) =>
			putRekeyedCreds(storage, sealed).catch((e) =>
				console.error("[vault] keeping the backup credentials failed", e),
			),
		[storage],
	);

	/** The written vault opens: with `password` through its slot, and under the loaded key. */
	const verifyRekeyedVault = useCallback(
		async (password: string) => {
			const { blob: written } = await readDecodedBlob();
			const slot = findPasswordSlot(written);
			if (!slot || !(await slotOpens(crypto, written, slot, password))) {
				throw new Error("the new password slot failed its post-write check");
			}
			await crypto.decryptWithVek(
				bytesToBase64(written.entriesIv),
				bytesToBase64(written.entriesCiphertext),
			);
		},
		[crypto, readDecodedBlob],
	);

	/** After a key change: what this view holds under the old key gives way first, so a failed
	 * reload can't let the next save write it back. What it read since then is newer, and stays. */
	const afterRekey = useCallback(
		async (rekeyed: Rekeyed) => {
			if (vaultStateRef.current === rekeyed.from) {
				vaultStateRef.current = {
					...rekeyed.from,
					conflicts: rekeyed.conflicts,
					manifest: rekeyed.manifest,
					...(rekeyed.settings ? { settings: rekeyed.settings } : {}),
				};
			}
			// Sealed under the old key, a list of entries moving out would never open again.
			if (activeId) await storage.removeMeta(TRANSFER_OUT_KEY(activeId)).catch(() => {});
			// The biometric gate holds the old key: turn it off rather than offer an unlock that fails.
			if (biometric && activeId && (await biometric.isEnabled(activeId).catch(() => false))) {
				await biometric.disable(activeId).catch(() => {});
				setBiometricEnabled(false);
			}
			await refreshSlotMetadata().catch(() => {});
		},
		[activeId, storage, biometric, refreshSlotMetadata],
	);

	/** A new vault key needs new second factors, which this version can't make, and the passwords of
	 * everybody who opens the vault: refused rather than leave it opening with one password alone, or
	 * for one person only. */
	const refuseNewKey = useCallback(async () => {
		const { blob } = await readDecodedBlob();
		if (isShared(blob)) throw refuse("several-people");
		if (secondFactorsOf(blob)) throw refuse("needs-update");
	}, [readDecodedBlob, refuse]);

	/**
	 * Rotate the vault's encryption key: everything is re-encrypted under a fresh one, and this
	 * device leaves its sync group. See docs/vault-key-rotation.md.
	 *
	 * Destructive on purpose, and the caller must have said so. What it costs:
	 *  - Every OTHER device stays in the sync group with the old key, and this one leaves it, so
	 *    nothing more passes either way, the lost device included. Each pairs again (pairAgain),
	 *    keeping what it changed.
	 *  - The recovery code is invalidated, because it wraps the old key and cannot be re-wrapped
	 *    without the code itself. A fresh one is returned; it is shown once.
	 *  - Security-key slots are dropped, for the same reason: re-wrapping needs a tap per key.
	 *    The master password is what remains, which is why it is required here.
	 *
	 * `password` is the current one: it is checked, and opens what is under the old key. `newPassword`
	 * replaces it in the same write; left out or empty, the current one stays.
	 *
	 * Attachments keep their sealed bytes; only each file's key is wrapped again, under the new key.
	 *
	 * ONE write. New slots and re-sealed entries go into the same blob: written separately, a
	 * failure between them leaves a vault whose slots open with the new key and whose entries only
	 * open with the old, and the second write would already have consumed the backup that could
	 * undo the first. Verified after writing, and rolled back plus locked if that fails, so the
	 * next unlock loads the old key from the restored file.
	 */
	const rotateSecretNow = useCallback(
		async (password: string, newPassword?: string): Promise<string> => {
			setError(null);
			if (await crypto.isLocked()) throw new Error(t`Unlock the vault before rotating.`);
			const nextPassword = newPassword || password;
			const checked = masterPasswordId((await readDecodedBlob()).blob);
			if (!(await verifyMasterPassword(password))) {
				throw new Error(t`That password is incorrect.`);
			}
			await refuseNewKey();
			const group = await storage.getMeta<{ groupKey?: string }>(syncKey("sync.group"));
			const leaving = group?.groupKey ? await groupFingerprint(group.groupKey) : null;
			// Out of the group before the key changes: a key load restarts sync, which must find no group
			// to send the new key's payload to.
			const held = leaving
				? await holdGroup(storage, syncKey, masterPasswordId((await readDecodedBlob()).blob))
				: null;
			if (held) await shell.stopSyncSpike();
			let code = "";
			let rekeyed: Rekeyed | null = null;
			let wrote = false;
			let restored = false;
			// All of it inside the write lock, so no save can land between the read and the verified
			// write, and the restore on failure can't undo anyone else's.
			await withVaultWriteLock(async () => {
				// Read before rotating: this is the last moment the old key can open anything.
				const { blob } = await readDecodedBlob();
				// Another window changed the master password since it was checked: that one stays.
				if (masterPasswordId(blob) !== checked) throw notSaved();
				const from = vaultStateRef.current;
				// What is on disk now, not just this view's copy: a save that landed since it loaded is
				// re-sealed too, instead of being left under a key that is about to be gone.
				const disk = await mutations.withDisk(snapshotEntries());
				const clock = await ensureClock();
				// Remembered, so a code from here lets that group's devices pair again in place.
				const settings = leaving
					? withFormerGroup(disk.settings, leaving, clock.send())
					: disk.settings;
				const backupsAsk = await readBackupSwitch(crypto, settings);
				let snapshot = settings === disk.settings ? disk : { ...disk, settings };
				// Sibling versions are sealed under DEKs the old key wraps, so open them while it exists.
				const conflictPlaintexts = await mutations.openConflicts(snapshot);
				const filesOpened = await filesThatOpen(snapshot.manifest);
				const backupCreds = await openBackupCreds();

				await crypto.rotateVek().catch(async (e) => {
					// Loaded over the old file, the new key would seal the next save's entries where no
					// slot opens them. A refusal can still come after it went in; any other failure (a
					// timeout) may yet put it in, which the lock refuses.
					const message = e instanceof Error ? e.message : String(e);
					const refused = [CRYPTO_SESSION_CHANGED, CRYPTO_PERSISTENCE_FAILED].some((code) =>
						message.startsWith(code),
					);
					if (refused && (await opensWithLoadedKey(blob))) throw e;
					await crypto.lock().catch(() => {});
					setIsLocked(true);
					throw new Error(t`Rotation failed and nothing was changed. Unlock and try again.`);
				});
				// From here the old key is gone. Everything below re-derives from plaintext held in
				// memory, and any failure has to end in a restore.
				try {
					const kept = await withKeysThatOpen(crypto, settings);
					snapshot = {
						...snapshot,
						settings: await rekeyTwoFactor(crypto, kept, backupsAsk, (replaced) => {
							clock.witness(replaced);
							return clock.send();
						}),
					};
					const manifest = await rewrapFileKeys(snapshot.manifest, filesOpened, blob, password);
					const { conflicts, ...sealed } = await mutations.sealAll(
						{ ...snapshot, manifest },
						conflictPlaintexts,
					);
					const credsSealed = await sealRekeyedCreds(backupCreds, crypto.encryptWithVek);
					code = makeRecoveryCode();
					// Every other slot, whatever its kind, wraps the key that no longer exists; keeping one
					// would offer an unlock that cannot work.
					const slots = [await wrapPasswordSlot(nextPassword), await wrapRecoverySlot(code)];
					const next = { ...blob, ...sealed, slots };
					// An unlock in another window loads the old key again, and what was made since is under
					// that one. The new key can't come back after it, so one look at the end is enough.
					if ((await opensWithLoadedKey(blob)) || !(await opensWithLoadedKey(next))) {
						throw new Error("another key was loaded before the new one was written");
					}
					// Set before: a write snapshots the vault first, so one that throws has a backup to undo.
					// One refused as over an older file wrote nothing.
					wrote = true;
					await storage.writeVaultBlob(encodeVaultBlob(next)).catch((e) => {
						if (e instanceof OlderVaultFileError) wrote = false;
						throw e;
					});
					await verifyRekeyedVault(nextPassword);
					await keepBackupCreds(credsSealed);
					rekeyed = { from, conflicts, manifest, settings: snapshot.settings };
				} catch (e) {
					console.error("[vault] rotation failed; restoring", e);
					// Only this rotation's own write is undone: before one, the backup is the last save's.
					if (wrote) restored = await slotGuard.undoWrite(blob).catch(() => false);
					// The loaded key is now the new one, which the restored file knows nothing about.
					// Locking makes the next unlock read the old key back out of the restored slots.
					await crypto.lock().catch(() => {});
					setIsLocked(true);
					if (wrote && !restored) {
						throw new Error(
							newPassword
								? t`The new key may already be in place. Unlock with your new master password, or the old one, then make a new emergency code.`
								: t`The new key may already be in place. Unlock, then make a new emergency code.`,
						);
					}
					throw new Error(t`Rotation failed and nothing was changed. Unlock and try again.`);
				}
			}, saveWait).catch(async (e) => {
				// Back into the group only with the vault it has the key of. A write that couldn't be
				// undone leaves it held, and the next unlock lets it go.
				if (held && (!wrote || restored)) {
					await returnGroup(storage, syncKey, held).catch(() => {});
					if (!(await crypto.isLocked())) void shell.syncNow?.().catch(() => {});
				}
				throw e;
			});
			if (held) await letGoOfGroup(storage, syncKey).catch(() => {});
			// Other windows of this vault still hold copies sealed under the old key: they reload.
			crypto.notifyExternalChange?.();
			// Committed: the file is written and verified. Refreshing the view comes after the
			// rollback boundary on purpose: failing to re-read entries is a display problem, and
			// undoing a good rotation over it would invalidate a recovery code the user was shown.
			if (rekeyed) await afterRekey(rekeyed);
			await loadEntries().catch(() => {});
			await settleBackupSlots(activeId, nextPassword);
			return code;
		},
		[
			crypto,
			t,
			verifyMasterPassword,
			refuseNewKey,
			storage,
			syncKey,
			shell,
			readDecodedBlob,
			snapshotEntries,
			mutations,
			ensureClock,
			filesThatOpen,
			rewrapFileKeys,
			wrapPasswordSlot,
			wrapRecoverySlot,
			openBackupCreds,
			keepBackupCreds,
			verifyRekeyedVault,
			afterRekey,
			loadEntries,
			slotGuard,
			opensWithLoadedKey,
			settleBackupSlots,
			activeId,
			saveWait,
			notSaved,
		],
	);
	const rotateSecret = useCallback(
		(password: string, newPassword?: string) =>
			withKeyChangeLock(() => rotateSecretNow(password, newPassword), saveWait),
		[rotateSecretNow, saveWait],
	);

	/** Generate (or reset) the recovery code. Requires the vault unlocked; returns the plaintext once. */
	const generateRecoveryCode = useCallback(async (): Promise<string> => {
		setError(null);
		const locked = t`Unlock the vault before generating an emergency code.`;
		if (await crypto.isLocked()) throw new Error(locked);
		const code = makeRecoveryCode();
		await withVaultWriteLock(async () => {
			// Inside the lock, where no other window can change the key it wraps.
			const slot = await wrapRecoverySlot(code);
			const { blob } = await readDecodedBlob();
			await requireFileKey(blob, locked);
			const next = upsertRecoverySlot(blob, slot);
			// The key may have been another one just while it was made.
			if (!(await slotOpens(crypto, next, slot, normalizeRecoveryCode(code)))) throw notSaved();
			await storage.writeVaultBlob(encodeVaultBlob(next));
		}, saveWait);
		await refreshSlotMetadata();
		return code;
	}, [
		crypto,
		readDecodedBlob,
		wrapRecoverySlot,
		storage,
		refreshSlotMetadata,
		t,
		saveWait,
		notSaved,
		requireFileKey,
	]);

	/** Unlock by trying the code against every recovery slot. */
	const unlockWithRecoveryCode = useCallback(
		async (code: string, vaultId?: string) => {
			setError(null);
			let slots: RecoverySlot[];
			try {
				const { blob } = await readDecodedBlob();
				slots = findRecoverySlots(blob);
			} catch (e) {
				console.error("[vault] failed to read vault blob:", e);
				throw new Error(t`Couldn't open this vault. The file may be missing or unreadable.`);
			}
			if (slots.length === 0) throw new Error(t`This vault has no emergency code.`);
			// See unlock(): record the active vault before the unwrap so sync-on-unlock targets it.
			const target = vaultId ?? activeId ?? null;
			await shell.setActiveVault?.(target);
			const normalized = normalizeRecoveryCode(code);
			let openedBy: RecoverySlot | undefined;
			for (const slot of slots) {
				const ok = await unwrapPassword({
					password: normalized,
					saltB64: bytesToBase64(slot.salt),
					slotIdB64: bytesToBase64(slot.slotId),
					verifierB64: bytesToBase64(slot.verifier),
					wrapIvB64: bytesToBase64(slot.wrapIv),
					wrappedVekB64: bytesToBase64(slot.wrappedVek),
					magicVersion: verifierPrefix(),
				});
				if (ok) {
					openedBy = slot;
					break;
				}
			}
			if (!openedBy) throw new Error(t`Incorrect emergency code`);
			await openUnlocked(target, openedBy, undefined, { slot: openedBy, secret: normalized });
			markCodeUnlock(target);
			setIsLocked(false);
			setUnlockedWithRecoveryCode(true);
			void shell.flushPendingCornerCapture().catch(() => {});
		},
		[readDecodedBlob, openUnlocked, shell, activeId, t, unwrapPassword],
	);

	// Re-probe the gate's availability + enabled state. Called on mount and whenever the
	// Settings screen opens, so enrolling Face ID / a fingerprint after launch is picked
	// up without a relaunch. Enable/disable update the flags directly too.
	const refreshBiometric = useCallback(async () => {
		if (!biometric) return;
		try {
			const [available, enabled, type, enrolled, sessionOnly] = await Promise.all([
				biometric.isAvailable(),
				// Biometric is keyed per vault; without a selected vault there's nothing to probe.
				activeId ? biometric.isEnabled(activeId) : Promise.resolve(false),
				biometric.biometryType?.() ?? Promise.resolve<BiometryType>("biometric"),
				biometric.biometryEnrolled?.() ?? biometric.isAvailable(),
				biometric.sessionOnly?.() ?? Promise.resolve(false),
			]);
			setBiometricAvailable(available);
			setBiometricEnabled(enabled);
			setBiometryType(type);
			setBiometryEnrolled(enrolled);
			setBiometricSessionOnly(sessionOnly);
		} catch (e) {
			console.error("[vault] biometric state probe failed:", e);
		}
	}, [biometric, activeId]);

	useEffect(() => {
		void refreshBiometric();
	}, [refreshBiometric]);

	/** Cache the in-memory VEK behind the device biometric gate. Requires the vault unlocked.
	 * `allowPasscode` picks the OS gate (iOS: device passcode accepted, or biometry only), and
	 * because it is baked into the item, calling this again is how the setting is changed. */
	const enableBiometric = useCallback(
		async (allowPasscode: boolean, auth?: VaultReauth) => {
			if (!biometric) throw new Error(t`Biometric unlock isn't available on this device.`);
			if (latestRef.current.isLocked)
				throw new Error(t`Unlock the vault before enabling biometric unlock.`);
			if (!activeId) throw new Error(t`No vault is selected.`);
			// Only biometry-only on a gate already armed narrows who gets in; anything else is a
			// new way in.
			if (allowPasscode || !(await biometric.isEnabled(activeId))) await reauthorize(auth);
			await enableBiometricUnlock(biometric, activeId, allowPasscode);
			// A session-only gate holds no key until the next idle lock.
			setBiometricEnabled(await biometric.isEnabled(activeId).catch(() => false));
		},
		[biometric, activeId, reauthorize, t],
	);

	/** Re-cache the VEK under the gate the settings now ask for, if the gate is set up at all.
	 * Called after a successful unlock: it costs one keychain write, never prompts, and is what
	 * migrates a device armed by a build that predates the passcode-fallback setting. */
	const rearmBiometric = useCallback(
		async (allowPasscode: boolean, sessionGate = false) => {
			if (!biometric || !activeId) return;
			await reconcileBiometricGate({ biometric, vaultId: activeId, allowPasscode, sessionGate });
		},
		[biometric, activeId],
	);

	/** Forget this vault's biometric-cached VEK. */
	const disableBiometric = useCallback(async () => {
		if (!biometric || !activeId) return;
		await biometric.disable(activeId);
		setBiometricEnabled(false);
	}, [biometric, activeId]);

	/** Biometric-prompt, unwrap the cached VEK, and unlock. A stale cache (the VEK no
	 * longer decrypts this vault, e.g. after a reset) disables itself and surfaces a
	 * fall-back-to-password error. */
	const unlockWithBiometric = useCallback(
		async (allowPasscode: boolean) => {
			if (!biometric) throw new Error(t`Biometric unlock isn't available on this device.`);
			if (!activeId) throw new Error(t`No vault is selected.`);
			setError(null);
			// See unlock(): record the active vault before the unwrap so sync-on-unlock targets it.
			await shell.setActiveVault?.(activeId);
			await biometricUnlockFlow({
				crypto,
				biometric,
				vaultId: activeId,
				allowPasscode,
				loadEntries,
				onStaleCache: () => setBiometricEnabled(false),
			});
			// A finger listened for (`unlocks`) can land once another vault's unlock screen shows.
			if (latestRef.current.activeId !== activeId) {
				await (crypto.closeVault?.() ?? crypto.lock()).catch(() => {});
				return;
			}
			await afterOpened(activeId);
			setIsLocked(false);
			void shell.flushPendingCornerCapture().catch(() => {});
		},
		[biometric, crypto, loadEntries, shell, activeId, t, afterOpened],
	);

	// Unlock, a password change, an invite, Let in and Remove rewrite the stored group, as do the sync
	// host and the mailbox in other contexts: one at a time, so none writes back a copy read before
	// another's change.
	const oneGroupWriteAtATime = useCallback(
		<T,>(run: () => Promise<T>): Promise<T> => withSyncGroupLock(run),
		[],
	);

	// Device enrollment lives in its own hook; it consumes the shared clock, blob
	// read, unlock, and entries-payload read from here.
	const {
		inviteDevice: invite,
		joinGroup,
		removeDevice,
		removeWaitingDevice,
		letInWaitingDevice,
		ensureOwnEntrySigned,
		retireStaleSelves,
		ensureGroupAdmission,
		changeGroupPassword,
		joinHandshake,
		adoptGroup,
	} = useSyncEnrollment({
		storage,
		syncKey,
		ensureClock,
		rotateDeviceId,
		readDecodedBlob,
		unlock,
		readEntriesPayload: mutations.readEntriesPayload,
		oneGroupWriteAtATime,
	});

	groupPasswordChange.current = changeGroupPassword;

	const inviteDevice = useCallback(
		(...args: Parameters<typeof invite>) =>
			invite(...args).catch((e: unknown) => {
				throw secondFactorMessage(e);
			}),
		[invite, secondFactorMessage],
	);

	// The other device hands the full code over once. Kept for a retry after a failure here, such
	// as a wrong password, until it pairs or its invite runs out: it carries the group key.
	const lastClaim = useRef<{
		short: string;
		code: string;
		timer: ReturnType<typeof setTimeout>;
	} | null>(null);
	const forgetClaim = useCallback(() => {
		clearTimeout(lastClaim.current?.timer);
		lastClaim.current = null;
	}, []);
	/** A typed or pasted code as a full pairing code: a short one is fetched from the other device. */
	const resolvePairingInput = useCallback(
		async (text: string): Promise<string> => {
			// The core says these in English, across the extension's message hop too.
			const inLanguage: Record<string, string> = {
				[SHORT_CODE_LENGTH]: t`A short code has 16 digits.`,
				[SHORT_CODE_TYPO]: t`That code has a typo. Check it against your other device.`,
				[SHORT_CODE_BAD_RELAY]: t`That relay address after @ isn't valid.`,
				[SHORT_CODE_MISMATCH]: t`That code didn't work. Check it and try again.`,
				[SHORT_CODE_UNREACHABLE]: t`Couldn't reach your other device. Check the code, including anything after @, and that Add a device is still open there.`,
			};
			const said = (e: unknown) => {
				const message = (e as Error).message;
				return message in inLanguage ? new Error(inLanguage[message]) : e;
			};
			let short: ShortCode | null;
			try {
				short = parseShortCode(text);
			} catch (e) {
				throw said(e);
			}
			if (!short) return text.trim();
			const key = formatShortCode(short);
			if (lastClaim.current?.short === key) return lastClaim.current.code;
			if (!shell.claimShortCode) {
				throw new Error(t`This device can't use short codes yet. Use the full code.`);
			}
			const code = await shell.claimShortCode(short).catch((e) => {
				// Any other failure is the host's, in English, and means the same to the user.
				const known = (e as Error).message in inLanguage;
				throw known ? said(e) : new Error(inLanguage[SHORT_CODE_UNREACHABLE]);
			});
			forgetClaim();
			// Its invite opened before this claim, so it is over by then.
			lastClaim.current = { short: key, code, timer: setTimeout(forgetClaim, INVITE_TTL_MS) };
			return code;
		},
		[shell, t, forgetClaim],
	);

	/** Pair this vault again with the group that replaced its own when another device rotated the
	 * key: it takes the group's key, and what changed here is re-sealed and merged in one verified
	 * write. The code has to name this vault's group. See docs/vault-key-rotation.md. */
	const pairAgainNow = useCallback(
		async (typed: string, password: string, opts?: { viaLink?: boolean }) => {
			setError(null);
			if (await crypto.isLocked()) throw new Error(t`Unlock the vault before pairing it again.`);
			const pairingCode = await resolvePairingInput(typed);
			const code = decodePairingCode(pairingCode);
			const group = await storage.getMeta<{ groupKey?: string }>(syncKey("sync.group"));
			if (group?.groupKey === code.groupKey) {
				throw new Error(t`This device is already in that sync group.`);
			}
			const ours = formerGroups(vaultStateRef.current.settings);
			if (group?.groupKey) ours.push(await groupFingerprint(group.groupKey));
			if (!sameVault(code.was, ours)) {
				throw new Error(
					t`That code is for a different vault. To add that vault here, add a vault and choose Join a device.`,
				);
			}
			if (!(await verifyMasterPassword(password))) {
				throw new Error(t`That password is incorrect.`);
			}
			await refuseNewKey();
			// Out of the old group while the key changes (see rotateSecret), keeping it to return to.
			const deviceId = await storage.getMeta(syncKey(DEVICE_ID_KEY));
			const held = await holdGroup(
				storage,
				syncKey,
				masterPasswordId((await readDecodedBlob()).blob),
			);
			await shell.stopSyncSpike();
			// Set inside the write lock, read after it.
			const run: {
				joined?: JoinedGroup;
				rekeyed?: Rekeyed;
				wrote?: boolean;
				restored?: boolean;
				locked?: boolean;
			} = {};
			try {
				await withVaultWriteLock(async () => {
					// Read under its own key: once the group's vault arrives, the host may hold the group's.
					const { blob: before } = await readDecodedBlob();
					try {
						const from = vaultStateRef.current;
						const snapshot = await mutations.withDisk(snapshotEntries());
						const conflictPlaintexts = await mutations.openConflicts(snapshot);
						const filesOpened = await filesThatOpen(snapshot.manifest);
						const backupCreds = await openBackupCreds();
						const joined = await joinHandshake(
							pairingCode,
							{ kind: "password", password },
							{ viaLink: opts?.viaLink, requirePasswordExchange: true },
						);
						run.joined = joined;
						const arrived = decodeVaultBlob(base64ToBytes(joined.vaultBlobB64));
						const slot = findPasswordSlot(arrived);
						const loaded =
							slot != null &&
							(await unwrapPassword({
								password,
								saltB64: bytesToBase64(slot.salt),
								slotIdB64: bytesToBase64(slot.slotId),
								verifierB64: bytesToBase64(slot.verifier),
								wrapIvB64: bytesToBase64(slot.wrapIv),
								wrappedVekB64: bytesToBase64(slot.wrappedVek),
								magicVersion: verifierPrefix(),
								replacesKey: true,
							}));
						if (!loaded) throw new Error("the group's vault didn't open with this password");
						const manifest = await rewrapFileKeys(snapshot.manifest, filesOpened, before, password);
						const rekeyed = await mutations.rekeyPayload(
							{ ...snapshot, manifest },
							conflictPlaintexts,
						);
						// Only the security keys that open the group's vault (docs/security-key-sync.md): one
						// added here since the rotation opens the key the group no longer uses. What says how
						// its backups open is sealed under that key too.
						const kept = await withKeysThatOpen(crypto, rekeyed.settings);
						const own = { ...rekeyed, settings: withoutTwoFactor(kept) };
						const theirs = decodeEntriesPayload(
							await crypto.decryptWithVek(
								bytesToBase64(arrived.entriesIv),
								bytesToBase64(arrived.entriesCiphertext),
							),
						);
						// A sync's merge: edits to one entry on both sides stay as versions to choose from.
						const merged = mergeEntriesPayload(own, theirs);
						const sealed = await crypto.encryptWithVek(encodeEntriesPayload(merged));
						const credsSealed = await sealRekeyedCreds(backupCreds, crypto.encryptWithVek);
						// As in rotateSecret: an unlock in another window loads this vault's old key again.
						if (!(await opensWithLoadedKey(arrived))) {
							throw new Error("another key was loaded before the group's was written");
						}
						// One refused as over an older file wrote nothing.
						run.wrote = true;
						await storage
							.writeVaultBlob(
								encodeVaultBlob({
									...arrived,
									entriesIv: base64ToBytes(sealed.iv),
									entriesCiphertext: base64ToBytes(sealed.ciphertext),
								}),
							)
							.catch((e) => {
								if (e instanceof OlderVaultFileError) run.wrote = false;
								throw e;
							});
						await verifyRekeyedVault(password);
						await keepBackupCreds(credsSealed);
						run.rekeyed = {
							from,
							conflicts: merged.conflicts ?? [],
							manifest: {
								files: merged.files,
								fileTombstones: merged.fileTombstones,
								fileCascades: merged.fileCascades,
							},
							settings: merged.settings,
						};
					} catch (e) {
						// Only this write is undone: before it, the backup is the last save's.
						if (run.wrote) {
							run.restored = await slotGuard.undoWrite(before).catch(() => false);
						}
						// The same device again, for the group it goes back to.
						if (!run.wrote || run.restored) {
							if (deviceId != null) {
								await storage.setMeta(syncKey(DEVICE_ID_KEY), deviceId).catch(() => {});
							}
							clockRef.current = null;
						}
						// The host may hold the group's key now: locking, before a save waiting its turn gets
						// it, makes the next unlock load this vault's.
						if (run.joined || !(await opensWithLoadedKey(before))) {
							await crypto.lock().catch(() => {});
							setIsLocked(true);
							run.locked = true;
						}
						throw e;
					}
				});
			} catch (e) {
				console.error("[vault] pairing again failed", e);
				// Back into the group it was in, only with the vault it has the key of.
				if (!run.wrote || run.restored) {
					await returnGroup(storage, syncKey, held).catch(() => {});
				}
				if (!run.locked) void shell.syncNow?.().catch(() => {});
				throw run.joined
					? new Error(t`Pairing again failed and nothing was changed. Unlock and try again.`)
					: e;
			}
			// Committed: take its place in the group.
			const { joined, rekeyed } = run;
			if (!joined || !rekeyed) return;
			crypto.notifyExternalChange?.();
			await afterRekey(rekeyed);
			await adoptGroup(joined, findPasswordSlot((await readDecodedBlob()).blob));
			await letGoOfGroup(storage, syncKey).catch(() => {});
			await loadEntries().catch(async (e) => {
				// The view still holds the vault as it was; an unlock reads it as it is now.
				console.error("[vault] reloading after pairing again failed; locking", e);
				await crypto.lock().catch(() => {});
				setIsLocked(true);
			});
			await settleBackupSlots(activeId, password);
			forgetClaim();
			await shell.syncNow?.().catch((e) => {
				console.warn(
					"[sync] starting sync after pairing again failed; the next unlock retries:",
					e,
				);
			});
		},
		[
			forgetClaim,
			crypto,
			t,
			storage,
			syncKey,
			verifyMasterPassword,
			refuseNewKey,
			shell,
			readDecodedBlob,
			mutations,
			snapshotEntries,
			filesThatOpen,
			joinHandshake,
			rewrapFileKeys,
			openBackupCreds,
			keepBackupCreds,
			verifyRekeyedVault,
			afterRekey,
			adoptGroup,
			loadEntries,
			resolvePairingInput,
			unwrapPassword,
			slotGuard,
			opensWithLoadedKey,
			settleBackupSlots,
			activeId,
		],
	);
	const pairAgain = useCallback(
		(...args: Parameters<typeof pairAgainNow>) =>
			withKeyChangeLock(() => pairAgainNow(...args), saveWait),
		[pairAgainNow, saveWait],
	);

	const confirmSyncPassword = useCallback(
		async (password: string): Promise<"wrong" | GroupAdmission> => {
			if (!(await verifyMasterPassword(password))) return "wrong";
			return ensureGroupAdmission(password);
		},
		[verifyMasterPassword, ensureGroupAdmission],
	);
	afterPasswordEntry.current = (password) => {
		void ensureGroupAdmission(password).catch((e) => {
			console.warn("[vault] deriving the group admission key failed; the next unlock retries:", e);
		});
	};

	// Phase-1 migration: a device enrolled before roster signing existed carries an unsigned entry
	// that nothing else ever re-signs, and the phase-2 flip would drop its updates. Back it off one
	// unlock at a time. Declared after the enrollment hook (its callback lives there) and after the
	// setActiveVault effect above, so the host already knows which vault to sign for.
	//
	// Once per vault per context. The extension can have a popup and an options page open at the
	// same time, and each mounts its own provider: without this, a re-render or a second context
	// signs and writes again for nothing. A failure drops the mark so the next unlock retries.
	const signedVaultsRef = useRef<Set<string>>(new Set());
	useEffect(() => {
		if (isLocked || !activeId) return;
		if (signedVaultsRef.current.has(activeId)) return;
		signedVaultsRef.current.add(activeId);
		void ensureOwnEntrySigned().catch((e) => {
			signedVaultsRef.current.delete(activeId);
			// Deliberately not surfaced: the user did not ask for this and cannot act on it. But a
			// host that refuses to sign leaves the device reading "Unsigned" in Settings -> Sync
			// forever, and silence there is undiagnosable from a bug report.
			console.warn("[vault] roster signature backfill failed; will retry on next unlock:", e);
		});
	}, [isLocked, activeId, ensureOwnEntrySigned]);

	// A desktop or phone keeps one key for every vault, so one that left a group and joined it again
	// sits in the roster twice, both rows "This device". Retire the old row once the vault is open,
	// and give the current one the name the old one had if it has none. Once per vault per context,
	// as above; a failure drops the mark so the next unlock retries.
	const tidiedVaultsRef = useRef<Set<string>>(new Set());
	const vaultOpen = !isLocked && loadedVault === vaultKey(activeId);
	useEffect(() => {
		if (!vaultOpen || !activeId) return;
		if (tidiedVaultsRef.current.has(activeId)) return;
		tidiedVaultsRef.current.add(activeId);
		void (async () => {
			const inUse = new Set<string>();
			for (const v of vaults) {
				if (v.id === activeId) continue;
				const id = await storage.getMeta<string>(syncKeyFor(DEVICE_ID_KEY, v.id));
				if (id) inUse.add(id);
			}
			const retired = await retireStaleSelves(inUse);
			if (retired.length === 0) return;
			const ownId = await storage.getMeta<string>(syncKey(DEVICE_ID_KEY));
			const settings = vaultStateRef.current.settings;
			const name = retired.map((d) => givenDeviceName(settings, d.id)).find(Boolean);
			if (ownId && name && !givenDeviceName(settings, ownId)) {
				await writeSetting(deviceNameKey(ownId), name);
			}
		})().catch((e) => {
			tidiedVaultsRef.current.delete(activeId);
			console.warn("[vault] retiring this device's old roster row failed; next unlock retries:", e);
		});
	}, [vaultOpen, activeId, vaults, storage, syncKey, retireStaleSelves, writeSetting]);

	// Setup-flow join: create a NEW vault from a pairing code, then run joinGroup in that vault's
	// context. The join's device identity + blob are active-vault-scoped, so the new vault must be
	// active before joinGroup runs; and the joinGroup captured here still holds the previous active
	// id (the per-vault VEK binding trap), so we defer to an effect that fires once the new vault is
	// active and joinGroup has rebound to it. See docs/multiple-vaults.md.
	const [pendingJoin, setPendingJoin] = useState<{
		code: string;
		method: JoinUnlock;
		targetId: string;
		viaLink?: boolean;
	} | null>(null);
	const [joinError, setJoinError] = useState<string | null>(null);
	const joinResolverRef = useRef<{ resolve: () => void; reject: (e: unknown) => void } | null>(
		null,
	);
	const joinRunningRef = useRef(false);
	// The in-flight startJoin promise, so a re-entrant call rides it instead of starting a second join.
	const joinInFlightRef = useRef<Promise<string> | null>(null);

	// Re-entry guard. The dedup below only matches a PERSISTED sync.group, which an in-flight join
	// hasn't written yet, so a second call would create a second registry record and overwrite
	// pendingJoin + joinResolverRef - stranding the first record forever, since the failure cleanup
	// can only ever fire for the newest attempt. Assigned before the first await, so a double tap
	// rides the in-flight join instead. See docs/multiple-vaults.md.
	const startJoin = useCallback(
		(
			typed: string,
			method: JoinUnlock,
			label?: string,
			opts?: { viaLink?: boolean; openIfHeld?: boolean },
		): Promise<string> => {
			if (joinInFlightRef.current) return joinInFlightRef.current;
			const run = (async () => {
				setJoinError(null);
				const pairingCode = await resolvePairingInput(typed);
				const code = decodePairingCode(pairingCode); // validate before creating anything
				if (pairingCodeExpired(code)) throw new Error(PAIRING_CODE_EXPIRED);
				// Dedup: a vault already syncs this group, so no duplicate. Peers ignore a removed device
				// and it still holds the group, so only the link flow, which can tell, may just open it.
				for (const v of vaults) {
					const g = await storage.getMeta<{ groupKey?: string }>(syncKeyFor("sync.group", v.id));
					if (g?.groupKey === code.groupKey) {
						if (!opts?.openIfHeld) {
							throw new Error(
								"This device is already in that sync group. If it was removed, disconnect it in that vault's Device sync, then pair again.",
							);
						}
						selectVault(v.id);
						return v.id;
					}
					// This vault under the key another device rotated to: a new vault would strand what
					// changed here.
					if (g?.groupKey && (code.was ?? []).includes(await groupFingerprint(g.groupKey))) {
						if (v.id === activeId && !(await crypto.isLocked())) {
							await pairAgain(pairingCode, method.password, { viaLink: opts?.viaLink });
							return v.id;
						}
						const name = displayLabel(v, vaults.indexOf(v));
						throw new Error(
							t`That code is for ${name}, whose key was changed on another device. Open ${name}, then choose Pair again in Settings > Sync > Devices, under Advanced.`,
						);
					}
				}
				// Named by the caller where it knows what this vault IS. An unlabelled vault appearing
				// mid-flow is how "connect a browser" read as the app swallowing the user's entries.
				const newId = await createRecord(label);
				await shell.setActiveVault?.(newId);
				return new Promise<string>((resolve, reject) => {
					joinResolverRef.current = { resolve: () => resolve(newId), reject };
					setPendingJoin({ code: pairingCode, method, targetId: newId, viaLink: opts?.viaLink });
				});
			})();
			joinInFlightRef.current = run;
			void run
				.then(forgetClaim, () => {})
				.finally(() => {
					joinInFlightRef.current = null;
				});
			return run;
		},
		[
			vaults,
			storage,
			createRecord,
			shell,
			selectVault,
			activeId,
			crypto,
			pairAgain,
			resolvePairingInput,
			forgetClaim,
			t,
		],
	);

	// Run the deferred join once the new vault is active (joinGroup is now scoped to it). One-shot.
	useEffect(() => {
		if (
			!pendingJoin ||
			activeId !== pendingJoin.targetId ||
			!registryReady ||
			joinRunningRef.current
		)
			return;
		joinRunningRef.current = true;
		const { code, method, viaLink } = pendingJoin;
		void (async () => {
			try {
				await joinGroup(code, method, { viaLink }); // writes + unlocks the new active vault
				setHasVault(true);
				setPendingJoin(null);
				joinResolverRef.current?.resolve();
			} catch (e) {
				await dropActiveRecord().catch(() => {}); // remove the orphan empty vault
				setPendingJoin(null);
				setJoinError((e as Error).message ?? String(e));
				joinResolverRef.current?.reject(e);
			} finally {
				joinRunningRef.current = false;
				joinResolverRef.current = null;
			}
		})();
	}, [pendingJoin, activeId, registryReady, joinGroup, dropActiveRecord]);

	// What the records of its security keys say, read again whenever a setting changes. A vault with
	// none asks nothing of the crypto.
	const [keyRecords, setKeyRecords] = useState(NO_KEY_RECORDS);
	// Off, keys stay on the device that added them: nothing is published or brought in.
	const keySync = useFlag("securityKeySync");
	useEffect(() => {
		if (!vaultOpen || !keySync) {
			setKeyRecords(NO_KEY_RECORDS);
			return;
		}
		let superseded = false;
		void readKeyRecords(crypto, syncedSettings).then((read) => {
			if (!superseded) setKeyRecords(read);
		});
		return () => {
			superseded = true;
		};
	}, [vaultOpen, keySync, crypto, syncedSettings]);

	// Keys added on another device arrive in the synced settings; this device's go out the same way.
	// Nearly every open has nothing to do, which unlockKeysPending says without reading the file.
	// The same slots, labels and records are tried once per open: a write that changed nothing on
	// disk would otherwise refresh into the same state and try again for ever.
	const unlockKeysTriedRef = useRef<string | null>(null);
	useEffect(() => {
		if (!vaultOpen || !keySync) {
			unlockKeysTriedRef.current = null;
			return;
		}
		if (!unlockKeysPending(webauthnSlots, webauthnKeyLabels, keyRecords)) return;
		const attempt = unlockKeysState(
			webauthnSlots,
			webauthnKeyLabels,
			syncedSettings,
			hasPasswordSlot,
		);
		if (attempt === unlockKeysTriedRef.current) return;
		unlockKeysTriedRef.current = attempt;
		void syncUnlockKeys();
	}, [
		vaultOpen,
		keySync,
		webauthnSlots,
		webauthnKeyLabels,
		keyRecords,
		syncedSettings,
		hasPasswordSlot,
		syncUnlockKeys,
	]);

	// This device's roster id, to tell its own keys from those added elsewhere in the key list.
	const [ownDeviceId, setOwnDeviceId] = useState<string | undefined>(undefined);
	useEffect(() => {
		if (!vaultOpen) return;
		let cancelled = false;
		void storage
			.getMeta<string>(syncKey(DEVICE_ID_KEY))
			.then((id) => {
				if (!cancelled) setOwnDeviceId(id ?? undefined);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [vaultOpen, storage, syncKey]);

	const hasWebauthnSlot = webauthnSlots.length > 0;
	const webauthnKeys = useMemo<WebauthnKeyMeta[]>(() => {
		const keys = markOldKeys(
			describeWebauthnKeys(webauthnSlots, webauthnKeyLabels, bytesToBase64),
			webauthnKeyLabels,
		);
		return keySync ? describeTravel(keys, keyRecords, webauthnKeyLabels, ownDeviceId) : keys;
	}, [keySync, webauthnSlots, webauthnKeyLabels, keyRecords, ownDeviceId]);

	const state = useMemo<VaultState>(
		() => ({
			hasVault,
			isLocked,
			lockedByUser,
			lockedAway,
			vaultOpen,
			opening,
			ready,
			joining: pendingJoin !== null,
			joinError,
			files,
			canAttachFiles,
			canOpenFiles,
			canSaveFiles,
			canPickFiles,
			entries: shownEntries,
			entryStamps,
			unlockKeys,
			conflicts,
			error,
			vaultError,
			olderVaultFile,
			restoredCopy,
			slotChanges,
			hasWebauthnSlot,
			hasPasswordSlot,
			secondFactors,
			hasRecoveryCode,
			unlockedWithRecoveryCode,
			webauthnKeys,
			biometricSupported: biometric !== undefined,
			biometricAvailable,
			biometricEnabled,
			biometryType,
			biometryEnrolled,
			biometricSessionOnly,
		}),
		[
			hasVault,
			isLocked,
			lockedByUser,
			lockedAway,
			vaultOpen,
			opening,
			ready,
			pendingJoin,
			joinError,
			files,
			canAttachFiles,
			canOpenFiles,
			canSaveFiles,
			canPickFiles,
			shownEntries,
			entryStamps,
			unlockKeys,
			conflicts,
			error,
			vaultError,
			olderVaultFile,
			restoredCopy,
			slotChanges,
			hasWebauthnSlot,
			hasPasswordSlot,
			secondFactors,
			hasRecoveryCode,
			unlockedWithRecoveryCode,
			webauthnKeys,
			biometric,
			biometricAvailable,
			biometricEnabled,
			biometryType,
			biometryEnrolled,
			biometricSessionOnly,
		],
	);

	/** Delete the active vault after re-auth. The single in-app path that erases a vault's blob:
	 * verification and deletion are inseparable here, so no caller can delete without re-authing. */
	/**
	 * Erase everything keyed to one vault: blob, files, keys and settings. Callers gate it:
	 * deleteVault on a re-auth, deleteEmptyVault on the vault holding nothing.
	 */
	const eraseVaultData = useCallback(
		(id: string) =>
			eraseVault(
				{
					storage,
					prefKeys: PER_VAULT_PREF_KEYS,
					files: fileAdapter,
					biometric,
					desktopLink,
					backupCreds,
					backupSlotKeys,
				},
				id,
			),
		[storage, biometric, backupCreds, backupSlotKeys, fileAdapter, desktopLink],
	);

	/** Ahead of a delete: the registry selects a vault left on its own, which may be open. */
	const openLastOneLeft = useCallback(
		async (deleted: string) => {
			const [last, ...more] = vaults.filter((v) => v.id !== deleted);
			setOpening(!!last && !more.length && (await isVaultOpen(platformCrypto, last.id)));
		},
		[vaults, platformCrypto],
	);

	const deleteVault = useCallback(
		async (auth: DeleteVaultAuth): Promise<boolean> => {
			const ok =
				"password" in auth
					? await verifyMasterPassword(auth.password)
					: await verifyWithWebauthnKey();
			if (!ok || !activeId) return false;
			// The others stay open where they can.
			await lockVault(activeId);
			await autofill.clearProviderData?.().catch(() => {});
			await eraseVaultData(activeId);
			// Clear the recorded active vault: it is sticky (the effect above only ever writes it),
			// so after a delete it still named the vault we just erased. Mobile's sync resolves its
			// target from that key, so leaving it set pointed a later session at a dead id — and,
			// with the old vaults[0] fallback, at some other vault's file entirely (issue #27).
			// Before the record goes: that selects the only vault left, which records itself.
			await shell.setActiveVault?.(null);
			await openLastOneLeft(activeId);
			await dropActiveRecord();
			return true;
		},
		[
			verifyMasterPassword,
			verifyWithWebauthnKey,
			activeId,
			lockVault,
			openLastOneLeft,
			dropActiveRecord,
			shell,
			autofill,
			eraseVaultData,
		],
	);

	/**
	 * Remove a vault linking left empty, once the desktop's vault has arrived. The one path that
	 * removes a vault other than the open one, so it checks emptiness itself rather than trusting
	 * the caller: `entryCount` is what the vault held when it was last open.
	 */
	const deleteEmptyVault = useCallback(
		async (
			id: string,
			entryCount: number,
			fileCount: number,
			unchangedFrom?: Uint8Array,
			settings?: SyncedSettings,
		): Promise<boolean> => {
			if (id === activeId) return false;
			const contents = await readVaultContents(storage, id, entryCount, fileCount, settings);
			if (!isVaultEmpty(contents)) return false;
			if (unchangedFrom && !sameBytes(await storage.readVaultBlob(id), unchangedFrom)) return false;
			await keptOpen(platformCrypto, id)?.closeVault();
			await eraseVaultData(id);
			await forgetEmptyRecord(id);
			return true;
		},
		[activeId, storage, platformCrypto, eraseVaultData, forgetEmptyRecord],
	);

	// No re-auth: nothing is open to protect, and the bytes are no more reachable this way than
	// through the OS's own "clear data". The unlock screen has the user type the vault's name.
	const deleteLockedVault = useCallback(
		async (id: string): Promise<boolean> => {
			const { activeId: active, isLocked: locked } = latestRef.current;
			if (id === active && !locked) return false;
			// Only a per-vault view can clear another vault's provider copy; the shared adapter would
			// clear whichever vault it serves.
			const provider =
				platformAutofill.withVault?.(id) ?? (id === active ? platformAutofill : undefined);
			await provider?.clearProviderData?.().catch(() => {});
			await keptOpen(platformCrypto, id)?.closeVault();
			await eraseVaultData(id);
			// The recorded active vault is sticky; see deleteVault.
			if (id === active) await shell.setActiveVault?.(null);
			if (active === undefined || active === id) await openLastOneLeft(id);
			await forgetRecord(id);
			return true;
		},
		[platformAutofill, platformCrypto, eraseVaultData, openLastOneLeft, forgetRecord, shell],
	);

	const readOpenVaultFromDisk = useCallback(async (): Promise<DiskVault> => {
		const store = createEntriesBlobStore({ crypto, storage, readDecodedBlob });
		const payload = await store.readEntriesPayload();
		const plaintexts = await crypto.decryptEntries(
			payload.entries.map(({ ciphertext, iv, wrappedDek, dekIv }) => ({
				ciphertext,
				iv,
				wrappedDek,
				dekIv,
			})),
		);
		const entries: Entry[] = [];
		payload.entries.forEach((enc, i) => {
			const plaintext = plaintexts[i];
			if (plaintext != null)
				entries.push({ id: enc.id, ...normalizeEntryData(JSON.parse(plaintext)) });
		});
		const state = vaultEntriesFromPayload(payload, entries);
		return {
			entries,
			files: liveFiles(payload),
			settings: payload.settings,
			conflicted: conflictsOf(state).size,
			unreadable: payload.entries.length - entries.length,
			stamps: state.stamps,
		};
	}, [crypto, storage, readDecodedBlob]);

	/** The unlocks a user starts, each holding the vault picked. Not a gate that listens for a finger
	 * as long as the unlock screen shows (fprintd), which would hold it for good. */
	const unlocks = useMemo<
		Pick<
			VaultActions,
			"unlock" | "unlockWithWebauthnKey" | "unlockWithRecoveryCode" | "unlockWithBiometric"
		>
	>(
		() => ({
			unlock: (...args) => holdVault(unlock(...args)),
			unlockWithWebauthnKey: (...args) => holdVault(unlockWithWebauthnKey(...args)),
			unlockWithRecoveryCode: (...args) => holdVault(unlockWithRecoveryCode(...args)),
			unlockWithBiometric: (...args) => {
				const unlocking = unlockWithBiometric(...args);
				return latestRef.current.biometricSessionOnly ? unlocking : holdVault(unlocking);
			},
		}),
		[holdVault, unlock, unlockWithWebauthnKey, unlockWithRecoveryCode, unlockWithBiometric],
	);

	// Every action is referentially stable (state reads route through latestRef), so this
	// memo builds once: the actions value never changes and useVaultActions never re-renders.
	const actions = useMemo<VaultActions>(
		() => ({
			...unlocks,
			lock,
			lockVault,
			openOlderVaultFile,
			dismissRestoredCopy,
			dismissSlotChanges,
			switchVault,
			showVault,
			createVault,
			deleteVault,
			deleteLockedVault,
			deleteEmptyVault,
			readOpenVaultFromDisk,
			exportVault,
			exportKdbx,
			exportToApp,
			exportSelection,
			attachFile,
			detachFile,
			renameFile,
			describeFile,
			openFile,
			saveFile,
			hasFile,
			fileStatus,
			pickFile,
			addEntry,
			importEntries,
			openBrambleFile: openBramble,
			openVersion,
			updateEntry,
			deleteEntry,
			deleteEntries,
			deleteEntriesIfUnchanged,
			setEntriesArchived,
			setEntriesTags,
			setEntriesAcceptedRisks,
			touchEntry,
			setEntriesBreach,
			setEntriesStrength,
			setEntriesIcon,
			readConflictVersions,
			resolveConflict,
			readEntries,
			refreshAutofillIndex,
			readSetting,
			writeSetting,
			verifyMasterPassword,
			reauthorize,
			confirmSyncPassword,
			verifyRecoveryCode,
			verifyWithWebauthnKey,
			changeMasterPassword,
			setMasterPassword,
			disableMasterPassword,
			registerWebauthnKey,
			revokeWebauthnKey,
			generateRecoveryCode,
			rotateSecret,
			pairAgain,
			enableBiometric,
			disableBiometric,
			rearmBiometric,
			refreshBiometric,
			inviteDevice,
			joinGroup,
			startJoin,
			removeDevice,
			removeWaitingDevice,
			letInWaitingDevice,
		}),
		[
			unlocks,
			lock,
			lockVault,
			openOlderVaultFile,
			dismissRestoredCopy,
			dismissSlotChanges,
			switchVault,
			showVault,
			createVault,
			deleteVault,
			deleteLockedVault,
			deleteEmptyVault,
			readOpenVaultFromDisk,
			exportVault,
			exportKdbx,
			exportToApp,
			exportSelection,
			attachFile,
			detachFile,
			renameFile,
			describeFile,
			openFile,
			saveFile,
			hasFile,
			fileStatus,
			pickFile,
			addEntry,
			importEntries,
			openBramble,
			openVersion,
			updateEntry,
			deleteEntry,
			deleteEntries,
			deleteEntriesIfUnchanged,
			setEntriesArchived,
			setEntriesTags,
			setEntriesAcceptedRisks,
			touchEntry,
			setEntriesBreach,
			setEntriesStrength,
			setEntriesIcon,
			readConflictVersions,
			resolveConflict,
			readEntries,
			refreshAutofillIndex,
			readSetting,
			writeSetting,
			verifyMasterPassword,
			reauthorize,
			confirmSyncPassword,
			verifyRecoveryCode,
			verifyWithWebauthnKey,
			changeMasterPassword,
			setMasterPassword,
			disableMasterPassword,
			registerWebauthnKey,
			revokeWebauthnKey,
			generateRecoveryCode,
			rotateSecret,
			pairAgain,
			enableBiometric,
			disableBiometric,
			rearmBiometric,
			refreshBiometric,
			inviteDevice,
			joinGroup,
			startJoin,
			removeDevice,
			removeWaitingDevice,
			letInWaitingDevice,
		],
	);

	// The device-local hint that this vault has an alias provider, which is the only thing that can
	// answer that while the vault is LOCKED (the configuration itself is a synced setting, so it
	// lives inside the encrypted payload).
	//
	// Maintained here rather than in the settings screen, because a vault can acquire a provider
	// by SYNC and must record that too. The screen only mounts when someone visits it, so a
	// browser that received the provider from another device never wrote the hint and never
	// offered the unlock row. Written only while unlocked, since locking resets every synced pref
	// to its default and a locked vault cannot know the answer.
	useEffect(() => {
		if (!activeId) return;
		const next = aliasHintValue(syncedSettings, isLocked, PREF_ALIAS_PROVIDER);
		if (next === null) return;
		void storage.setMeta(aliasConfiguredHintKeyFor(activeId), next).catch(() => {});
	}, [storage, activeId, isLocked, syncedSettings]);

	// What usePrefs routes a "synced"-scoped pref through. Writing goes via the same mutation
	// every entry change uses, so there is one writer onto the blob and the settings map cannot
	// be lost to a race with an entry edit. See docs/synced-settings.md.
	const syncedAccess = useMemo<SyncedSettingsAccess>(
		() => ({
			settings: syncedSettings,
			// Not just unlocked: linking from Settings opens another vault under an unlocked screen,
			// and until it has loaded, the settings in hand are still the last vault's.
			ready: !isLocked && loadedVault === vaultKey(activeId),
			set: writeSetting,
		}),
		[syncedSettings, isLocked, loadedVault, activeId, writeSetting],
	);

	return (
		<VaultActionsContext.Provider value={actions}>
			<VaultStateContext.Provider value={state}>
				<SyncedSettingsContext.Provider value={syncedAccess}>
					{children}
				</SyncedSettingsContext.Provider>
			</VaultStateContext.Provider>
		</VaultActionsContext.Provider>
	);
}

/** Access the reactive vault state (entries, lock status, slot + biometric flags). */
export function useVaultState(): VaultState {
	const ctx = useContext(VaultStateContext);
	if (!ctx) throw new Error("useVaultState called outside VaultProvider");
	return ctx;
}

/**
 * Access the vault actions. Stable for the provider's lifetime, so a component that reads
 * only actions (not state) via this hook won't re-render when vault state changes.
 */
export function useVaultActions(): VaultActions {
	const ctx = useContext(VaultActionsContext);
	if (!ctx) throw new Error("useVaultActions called outside VaultProvider");
	return ctx;
}

/**
 * Access the full vault API (state + actions). Prefer useVaultState / useVaultActions when
 * a component needs only one half. Must be called inside a VaultProvider.
 */
export function useVault(): UseVault {
	return { ...useVaultState(), ...useVaultActions() };
}

export type { EncryptedEntry, OpenedVersion };
