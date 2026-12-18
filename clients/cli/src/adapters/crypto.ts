// CryptoAdapter backed by the Rust half (src-rust/src/commands/crypto.rs), as the desktop's is by
// its shell: the vault key lives in Rust and never enters this context, except while pairing.
// Mirrors clients/desktop/src/adapters/crypto.ts.

import type {
	CryptoAdapter,
	EncryptedPayload,
	OpenedVaultBackup,
	PasskeyImportResult,
	PasswordSlotBlob,
	UnwrapPasswordSlotInput,
	VekEncrypted,
	VerifyPasswordSlotInput,
	WrapPasswordSlotInput,
} from "@core/adapters/crypto";
import type { PortableVaultBlob } from "@core/wasm";
import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { invoke } from "../host";
import { CliError } from "../i18n";

/** What the command-line app leaves out (docs/cli.md, "Non-goals"). Throws, so nothing pretends. */
function notHere(what: MessageDescriptor): never {
	throw new CliError(what);
}

const NO_SECURITY_KEYS = msg`Security keys aren't available in the command-line app.`;
const NO_PASSKEYS = msg`Passkeys aren't available in the command-line app.`;

const lockListeners = new Set<() => void>();
const changeListeners = new Set<() => void>();

export const cliCrypto: CryptoAdapter & { exportVek(): Promise<string> } = {
	generateVek: async () => {
		await invoke<null>("crypto_generate_vek");
	},
	unlockWithVek: async (vekB64) => {
		await invoke<null>("crypto_unlock_with_vek", { vekB64 });
	},
	exportVek: () => invoke<string>("crypto_export_vek"),
	rotateVek: () => notHere(msg`Changing the vault key isn't available in the command-line app.`),
	lock: async () => {
		await invoke<null>("crypto_lock");
		for (const cb of lockListeners) cb();
	},
	isLocked: () => invoke<boolean>("crypto_is_locked"),

	onExternalLock(cb) {
		lockListeners.add(cb);
		return () => lockListeners.delete(cb);
	},
	onExternalChange(cb) {
		changeListeners.add(cb);
		return () => changeListeners.delete(cb);
	},
	notifyExternalChange() {
		for (const cb of changeListeners) cb();
	},

	generateSalt: () => invoke<string>("crypto_generate_salt"),
	generateSlotId: () => invoke<string>("crypto_generate_slot_id"),

	wrapVekPassword: (input: WrapPasswordSlotInput) =>
		invoke<PasswordSlotBlob>("crypto_wrap_vek_password", {
			password: input.password,
			saltB64: input.saltB64,
			slotIdB64: input.slotIdB64,
			magicVersion: Array.from(input.magicVersion),
		}),
	// A wrong password is false, not an error.
	unwrapVekPassword: (input: UnwrapPasswordSlotInput) =>
		invoke<boolean>("crypto_unwrap_vek_password", {
			password: input.password,
			saltB64: input.saltB64,
			slotIdB64: input.slotIdB64,
			verifierB64: input.verifierB64,
			wrapIvB64: input.wrapIvB64,
			wrappedVekB64: input.wrappedVekB64,
			magicVersion: Array.from(input.magicVersion),
		}),
	verifyPasswordSlot: (input: VerifyPasswordSlotInput) =>
		invoke<boolean>("crypto_verify_password_slot", {
			password: input.password,
			saltB64: input.saltB64,
			slotIdB64: input.slotIdB64,
			verifierB64: input.verifierB64,
			magicVersion: Array.from(input.magicVersion),
		}),

	wrapVekWebauthn: () => notHere(NO_SECURITY_KEYS),
	unwrapVekWebauthn: () => notHere(NO_SECURITY_KEYS),
	verifyWebauthnSlot: () => notHere(NO_SECURITY_KEYS),

	encryptEntry: (plaintextJson) =>
		invoke<EncryptedPayload>("crypto_encrypt_entry", { plaintextJson }),
	decryptEntry: (payload) => invoke<string>("crypto_decrypt_entry", { payload }),
	// One call for the whole vault, not one per entry.
	decryptEntries: (payloads) => invoke<(string | null)[]>("crypto_decrypt_entries", { payloads }),
	encryptWithVek: (plaintext) => invoke<VekEncrypted>("crypto_encrypt_with_vek", { plaintext }),
	decryptWithVek: (iv, ciphertext) => invoke<string>("crypto_decrypt_with_vek", { iv, ciphertext }),
	mailboxId: (groupKeyB64) => invoke<string>("crypto_mailbox_id", { groupKeyB64 }),
	mailboxSeal: (groupKeyB64, aad, plaintext) =>
		invoke<string>("crypto_mailbox_seal", { groupKeyB64, aad, plaintext }),
	mailboxOpen: (groupKeyB64, aad, sealedB64) =>
		invoke<string>("crypto_mailbox_open", { groupKeyB64, aad, sealedB64 }),

	sealPortableVault: (input) =>
		invoke<PortableVaultBlob>("crypto_seal_portable_vault", {
			entriesJson: input.entriesJson,
			password: input.password,
			magicVersion: Array.from(input.magicVersion),
		}),
	openPortableVault: (input) =>
		invoke<string | null>("crypto_open_portable_vault", {
			password: input.password,
			file: input.file,
			magicVersion: Array.from(input.magicVersion),
		}),

	passkeyMakeCredential: () => notHere(NO_PASSKEYS),
	passkeyGetAssertion: () => notHere(NO_PASSKEYS),
	passkeyPrfEval: () => notHere(NO_PASSKEYS),
	// A full backup merged into the open vault (`import` from a .bramble). Null for a wrong password.
	openVaultBackup: (input) =>
		invoke<OpenedVaultBackup | null>("crypto_open_vault_backup", {
			password: input.password,
			file: input.file,
			magicVersion: Array.from(input.magicVersion),
			entries: input.entries,
			files: input.files,
		}),
	// Another manager's passkey, so an import keeps it.
	passkeyImportPkcs8: (pkcs8B64) =>
		invoke<PasskeyImportResult>("crypto_passkey_import_pkcs8", { pkcs8B64 }),
	// `import` opens a KeePass file in Rust from its path (fs_open_kdbx), never as bytes here.
	openKdbx: () =>
		notHere(msg`Opening a KeePass file this way isn't available in the command-line app.`),
};
