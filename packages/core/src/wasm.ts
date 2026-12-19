// The JS-facing surface of the Rust WASM crypto module (vault crypto only; the
// sync handshake/nostr exports live in the sync transport's *Wasm interfaces).
// Declared once here so each platform's wasm-loader imports it rather than keeping
// its own copy in sync with the Rust source. Result shapes reuse the adapter types
// so there's a single definition of each.

import type {
	EncryptedPayload,
	OpenedVaultBackup,
	PasskeyAssertion,
	PasskeyImportResult,
	PasskeyPrfOutput,
	PasskeyRegistration,
	PasswordSlotBlob,
	VekEncrypted,
	WrappedFileKey,
} from "./adapters/crypto";

// Each call returns its value either synchronously (the in-process WASM module) or
// as a promise (the native uniffi plugin, which crosses the Capacitor bridge). The
// CryptoAdapter awaits every call, so one surface serves both transports.
type Awaitable<T> = T | Promise<T>;

export interface VaultCrypto {
	is_locked(): Awaitable<boolean>;
	lock(): Awaitable<void>;

	/** The WASM module returns the new key (the extension's background caches it); native returns nothing. */
	generate_vek(): Awaitable<unknown>;
	unlock_with_vek(vekB64: string): Awaitable<void>;
	export_vek(): Awaitable<string>;
	rotate_vek(): Awaitable<unknown>;

	generate_salt(): Awaitable<string>;
	generate_slot_id(): Awaitable<string>;

	wrap_vek_password(
		password: string,
		saltB64: string,
		slotIdB64: string,
		magicVersion: Uint8Array,
	): Awaitable<PasswordSlotBlob>;
	unwrap_vek_password(
		password: string,
		saltB64: string,
		slotIdB64: string,
		verifierB64: string,
		wrapIvB64: string,
		wrappedVekB64: string,
		magicVersion: Uint8Array,
	): Awaitable<boolean>;
	verify_password_slot(
		password: string,
		saltB64: string,
		slotIdB64: string,
		verifierB64: string,
		magicVersion: Uint8Array,
	): Awaitable<boolean>;

	wrap_vek_webauthn(
		hmacSecretB64: string,
		slotIdB64: string,
		magicVersion: Uint8Array,
	): Awaitable<PasswordSlotBlob>;
	unwrap_vek_webauthn(
		hmacSecretB64: string,
		slotIdB64: string,
		verifierB64: string,
		wrapIvB64: string,
		wrappedVekB64: string,
		magicVersion: Uint8Array,
	): Awaitable<boolean>;
	verify_webauthn_slot(
		hmacSecretB64: string,
		slotIdB64: string,
		verifierB64: string,
		magicVersion: Uint8Array,
	): Awaitable<boolean>;

	encrypt_entry(plaintextJson: string): Awaitable<EncryptedPayload>;
	decrypt_entry(
		ciphertext: string,
		iv: string,
		wrappedDek: string,
		dekIv: string,
	): Awaitable<string>;
	// Optional batch decrypt: native transports (mobile) loop over the entries
	// in-process and return them all in one bridge call. Absent on the wasm module,
	// where buildCryptoAdapter falls back to a per-entry loop.
	decrypt_entries?(entries: EncryptedPayload[]): Awaitable<(string | null)[]>;
	// Optional batch encrypt, the same way round: one bridge call seals a whole vault's entries.
	encrypt_entries?(plaintextJsons: string[]): Awaitable<EncryptedPayload[]>;
	encrypt_with_vek(plaintext: string): Awaitable<VekEncrypted>;
	decrypt_with_vek(iv: string, ciphertext: string): Awaitable<string>;
	/** The group's mailbox id, from the VEK salted by the group key (core-rust mailbox.rs). */
	mailbox_id(groupKeyB64: string): Awaitable<string>;
	/** Seal for the group's mailbox, binding `aad`; base64 out. */
	mailbox_seal(groupKeyB64: string, aad: string, plaintext: string): Awaitable<string>;
	mailbox_open(groupKeyB64: string, aad: string, sealedB64: string): Awaitable<string>;

	passkey_make_credential(rpId: string, userVerified: boolean): Awaitable<PasskeyRegistration>;
	passkey_import_pkcs8(pkcs8B64: string): Awaitable<PasskeyImportResult>;
	passkey_get_assertion(
		rpId: string,
		privateKeyB64: string,
		alg: number,
		clientDataHashB64: string,
		userVerified: boolean,
	): Awaitable<PasskeyAssertion>;
	passkey_prf_eval(
		secretB64: string,
		firstB64: string,
		secondB64?: string,
	): Awaitable<PasskeyPrfOutput>;

	/**
	 * Open a KeePass database: its entries, and its attachments, which the entries name by
	 * index. WASM returns each as bytes; a native core writes each to a file and returns where,
	 * with a `release` that deletes them.
	 */
	open_kdbx4(
		file: Uint8Array,
		password: string,
		keyfile?: Uint8Array,
	): Awaitable<{
		entries: {
			strings: { key: string; value: string; protected: boolean }[];
			binaries: { name: string; index: number }[];
		}[];
		attachments: (Uint8Array | { path: string; size: number })[];
		release?: () => Promise<void>;
	}>;

	/**
	 * The sealed pieces of a portable vault, all base64. Returned rather than a finished
	 * file so the VLT1 container keeps a single implementation, in `vault-format.ts`.
	 */
	seal_portable_vault?(
		entriesJson: string,
		password: string,
		magicVersion: Uint8Array,
	): Awaitable<PortableVaultBlob>;
	/** Entries JSON, or undefined when the password is wrong. Touches no session state. */
	open_portable_vault?(
		password: string,
		file: PortableVaultBlob,
		magicVersion: Uint8Array,
	): Awaitable<string | undefined>;
	/** A full backup opened to merge into the open vault, or null when the password is wrong.
	 * Uses the session VEK only to rewrap file keys. */
	open_vault_backup?(
		password: string,
		file: PortableVaultBlob,
		magicVersion: Uint8Array,
		entries: EncryptedPayload[],
		files: WrappedFileKey[],
	): Awaitable<OpenedVaultBackup | null | undefined>;
}

/**
 * A portable vault's sealed pieces: a password slot plus the entries ciphertext, keyed by a
 * fresh key that exists only for that file. See `seal_portable_vault` in core-rust.
 */
export interface PortableVaultBlob {
	slotId: string;
	salt: string;
	verifier: string;
	wrapIv: string;
	wrappedVek: string;
	entriesIv: string;
	entriesCiphertext: string;
}
