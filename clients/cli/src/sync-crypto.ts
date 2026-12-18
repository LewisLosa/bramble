// The crypto surface core's sync calls, routed to the agent (src-rust/src/commands/sync_crypto.rs).
// Core's sync layer was written against the WASM module's snake_case names and positional
// arguments, so this keeps them, as the desktop's does (clients/desktop/src/sync-crypto.ts): the
// vault-key calls translate to the crypto adapter, the rest are one command each, by the same
// names and arguments as the desktop's.

import { cliCrypto } from "./adapters/crypto";
import { invoke } from "./host";

interface Keypair {
	privateKey: string;
	publicKey: string;
}

interface StartResult {
	sessionId: number;
	message: string;
}

interface ReadResult {
	message?: string;
	done: boolean;
}

/** The vault-key slice, in the WASM module's positional shape, over the crypto adapter. */
const cryptoSlice = {
	export_vek: () => cliCrypto.exportVek(),
	unlock_with_vek: (vekB64: string) => cliCrypto.unlockWithVek(vekB64),
	generate_salt: () => cliCrypto.generateSalt(),
	generate_slot_id: () => cliCrypto.generateSlotId(),
	wrap_vek_password: (
		password: string,
		saltB64: string,
		slotIdB64: string,
		magicVersion: Uint8Array,
	) => cliCrypto.wrapVekPassword({ password, saltB64, slotIdB64, magicVersion }),
	encrypt_with_vek: (plaintext: string) => cliCrypto.encryptWithVek(plaintext),
	verify_password_slot: (
		password: string,
		saltB64: string,
		slotIdB64: string,
		verifierB64: string,
		magicVersion: Uint8Array,
	) =>
		cliCrypto.verifyPasswordSlot({
			password,
			saltB64,
			slotIdB64,
			verifierB64,
			magicVersion,
		}),
};

export const cliSyncCrypto = {
	...cryptoSlice,

	// --- Noise: XXpsk3 to enroll a new device, KK once both statics are known ---
	handshake_generate_keypair: (): Promise<Keypair> => invoke("sync_handshake_generate_keypair"),
	handshake_start_initiator: (
		privB64: string,
		remotePubB64: string,
		pskB64?: string,
	): Promise<StartResult> =>
		invoke("sync_handshake_start_initiator", {
			localPrivB64: privB64,
			remotePubB64,
			...(pskB64 === undefined ? {} : { pskB64 }),
		}),
	handshake_start_responder: (
		privB64: string,
		remotePubB64: string,
		pskB64?: string,
	): Promise<number> =>
		invoke("sync_handshake_start_responder", {
			localPrivB64: privB64,
			remotePubB64,
			...(pskB64 === undefined ? {} : { pskB64 }),
		}),
	handshake_enroll_initiator: (privB64: string, pskB64: string): Promise<StartResult> =>
		invoke("sync_handshake_enroll_initiator", { localPrivB64: privB64, pskB64 }),
	handshake_enroll_responder: (privB64: string, pskB64: string): Promise<number> =>
		invoke("sync_handshake_enroll_responder", { localPrivB64: privB64, pskB64 }),
	handshake_read: (sessionId: number, messageB64: string): Promise<ReadResult> =>
		invoke("sync_handshake_read", { sessionId, messageB64 }),
	handshake_encrypt: (sessionId: number, plaintext: string): Promise<string> =>
		invoke("sync_handshake_encrypt", { sessionId, plaintext }),
	handshake_decrypt: (sessionId: number, ciphertextB64: string): Promise<string> =>
		invoke("sync_handshake_decrypt", { sessionId, ciphertextB64 }),
	handshake_remote_static: (sessionId: number): Promise<string> =>
		invoke("sync_handshake_remote_static", { sessionId }),
	handshake_close: (sessionId: number): Promise<void> =>
		invoke("sync_handshake_close", { sessionId }),

	// --- Nostr event signing, for the relay used as signaling ---
	nostr_generate_key: (): Promise<{ secretKey: string; publicKey: string }> =>
		invoke("sync_nostr_generate_key"),
	nostr_public_key: (secretB64: string): Promise<string> =>
		invoke("sync_nostr_public_key", { secretB64 }),
	nostr_sign: (secretB64: string, messageHex: string): Promise<string> =>
		invoke("sync_nostr_sign", { secretB64, messageHex }),
	nostr_verify: (
		publicKeyHex: string,
		messageHex: string,
		signatureHex: string,
	): Promise<boolean> => invoke("sync_nostr_verify", { publicKeyHex, messageHex, signatureHex }),

	// --- Ed25519 roster signing, and the password-derived admission key ---
	roster_sig_generate_key: (): Promise<{ secretKey: string; publicKey: string }> =>
		invoke("sync_roster_sig_generate_key"),
	roster_sig_public_key: (secretB64: string): Promise<string> =>
		invoke("sync_roster_sig_public_key", { secretB64 }),
	roster_sign: (secretB64: string, message: string): Promise<string> =>
		invoke("sync_roster_sign", { secretB64, message }),
	roster_verify: (publicKeyB64: string, message: string, signatureB64: string): Promise<boolean> =>
		invoke("sync_roster_verify", { publicKeyB64, message, signatureB64 }),
	roster_admission_public_key: (password: string, saltB64: string): Promise<string> =>
		invoke("sync_roster_admission_public_key", { password, saltB64 }),
	roster_admission_sign: (password: string, saltB64: string, message: string): Promise<string> =>
		invoke("sync_roster_admission_sign", { password, saltB64, message }),
	pairing_pake_start: (
		sessionId: number,
		password: string,
		saltB64: string,
		ownStaticB64: string,
		initiator: boolean,
	): Promise<string> =>
		invoke("sync_pairing_pake_start", { sessionId, password, saltB64, ownStaticB64, initiator }),
	pairing_pake_finish: (sessionId: number, peerMessageB64: string): Promise<string> =>
		invoke("sync_pairing_pake_finish", { sessionId, peerMessageB64 }),
	pairing_pake_verify: (sessionId: number, peerTagB64: string): Promise<boolean> =>
		invoke("sync_pairing_pake_verify", { sessionId, peerTagB64 }),
	short_code_kem_keypair: (sessionId: number): Promise<string> =>
		invoke("sync_short_code_kem_keypair", { sessionId }),
	short_code_kem_seal: (
		sessionId: number,
		ekB64: string,
		plaintext: string,
	): Promise<{ kem: string; sealed: string }> =>
		invoke("sync_short_code_kem_seal", { sessionId, ekB64, plaintext }),
	short_code_kem_open: (sessionId: number, kemB64: string, sealedB64: string): Promise<string> =>
		invoke("sync_short_code_kem_open", { sessionId, kemB64, sealedB64 }),
};

export type CliSyncCrypto = typeof cliSyncCrypto;
