package app.bramble.mobile

import android.util.Base64
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import org.json.JSONObject
import uniffi.vault_crypto.CryptoException
import uniffi.vault_crypto.PasswordSlotBlob

// Local Capacitor plugin bridging the shared Rust crypto core (uniffi, in jniLibs +
// the generated uniffi.vault_crypto glue) to the webview. The Android peer of iOS
// NativeCrypto.swift: same JS surface (registered as "NativeCrypto"), so the shared
// native-crypto.ts adapter drives either platform unchanged. The uniffi free functions
// are reached package-qualified as `uniffi.vault_crypto.<fn>` (this plugin's methods
// share their names but differ by signature). Byte args (magicVersion, KDBX files)
// cross the bridge as base64. Capacitor runs @PluginMethod off the main thread, so the
// Argon2id-bearing calls (wrap/unwrap/verify password, openKdbx4) don't risk an ANR.
// See docs/mobile-port.md.
@CapacitorPlugin(name = "NativeCrypto")
class NativeCryptoPlugin : Plugin() {

    // --- helpers ---

    // Run a crypto call, rejecting the JS promise on failure. CryptoException.Crypto
    // stringifies its message as "msg=<code>", so surface the bare `.msg` (e.g.
    // "KDBX_WRONG_CREDENTIAL") the TS layer switches on, matching the iOS plugin. Any
    // other throwable (e.g. a JNA/FFI error) is surfaced rather than crashing the bridge.
    private inline fun PluginCall.runCrypto(block: () -> Unit) {
        try {
            block()
        } catch (e: CryptoException.Crypto) {
            reject(e.msg)
        } catch (e: Throwable) {
            reject(e.message ?: e.toString())
        }
    }

    private fun str(call: PluginCall, key: String): String? {
        val v = call.getString(key)
        if (v == null) call.reject("Missing $key")
        return v
    }

    // magicVersion / file bytes cross the bridge as base64 (JSON has no byte arrays).
    private fun bytes(call: PluginCall, key: String): ByteArray? {
        val s = call.getString(key)
        if (s == null) {
            call.reject("Missing or invalid $key")
            return null
        }
        return try {
            Base64.decode(s, Base64.NO_WRAP)
        } catch (e: IllegalArgumentException) {
            call.reject("Missing or invalid $key")
            null
        }
    }

    private fun blobJs(b: PasswordSlotBlob): JSObject =
        JSObject().put("verifier", b.verifier).put("wrapIv", b.wrapIv).put("wrappedVek", b.wrappedVek)

    // Noise session ids are u32 handles minted in Rust; they round-trip as JS numbers.
    private fun u32(call: PluginCall, key: String): UInt? {
        val v = call.getInt(key)
        if (v == null) call.reject("Missing $key")
        return v?.toUInt()
    }

    // --- VEK lifecycle (isLocked/lock are non-throwing in the core) ---

    @PluginMethod
    fun isLocked(call: PluginCall) {
        call.resolve(JSObject().put("value", uniffi.vault_crypto.isLocked()))
    }

    @PluginMethod
    fun lock(call: PluginCall) {
        uniffi.vault_crypto.lock()
        call.resolve()
    }

    @PluginMethod
    fun generateVek(call: PluginCall) = call.runCrypto {
        uniffi.vault_crypto.generateVek()
        call.resolve()
    }

    @PluginMethod
    fun unlockWithVek(call: PluginCall) {
        val vek = str(call, "vekB64") ?: return
        call.runCrypto {
            uniffi.vault_crypto.unlockWithVek(vek)
            call.resolve()
        }
    }

    @PluginMethod
    fun exportVek(call: PluginCall) = call.runCrypto {
        call.resolve(JSObject().put("value", uniffi.vault_crypto.exportVek()))
    }

    @PluginMethod
    fun rotateVek(call: PluginCall) = call.runCrypto {
        uniffi.vault_crypto.rotateVek()
        call.resolve()
    }

    @PluginMethod
    fun generateSalt(call: PluginCall) = call.runCrypto {
        call.resolve(JSObject().put("value", uniffi.vault_crypto.generateSalt()))
    }

    @PluginMethod
    fun generateSlotId(call: PluginCall) = call.runCrypto {
        call.resolve(JSObject().put("value", uniffi.vault_crypto.generateSlotId()))
    }

    // --- password slots ---

    @PluginMethod
    fun wrapVekPassword(call: PluginCall) {
        val pw = str(call, "password") ?: return
        val salt = str(call, "saltB64") ?: return
        val slot = str(call, "slotIdB64") ?: return
        val mv = bytes(call, "magicVersionB64") ?: return
        call.runCrypto { call.resolve(blobJs(uniffi.vault_crypto.wrapVekPassword(pw, salt, slot, mv))) }
    }

    @PluginMethod
    fun unwrapVekPassword(call: PluginCall) {
        val pw = str(call, "password") ?: return
        val salt = str(call, "saltB64") ?: return
        val slot = str(call, "slotIdB64") ?: return
        val verifier = str(call, "verifierB64") ?: return
        val wrapIv = str(call, "wrapIvB64") ?: return
        val wrapped = str(call, "wrappedVekB64") ?: return
        val mv = bytes(call, "magicVersionB64") ?: return
        call.runCrypto {
            // Counted with the providers' tries.
            val tried = UnlockAttempts.attempt(context) {
                uniffi.vault_crypto.unwrapVekPassword(pw, salt, slot, verifier, wrapIv, wrapped, mv)
            }
            when (tried) {
                is UnlockAttempts.Try.Wait ->
                    call.reject("Too many tries", "UNLOCK_WAIT", JSObject().put("waitMs", tried.ms))
                is UnlockAttempts.Try.Done -> call.resolve(JSObject().put("value", tried.ok))
            }
        }
    }

    @PluginMethod
    fun verifyPasswordSlot(call: PluginCall) {
        val pw = str(call, "password") ?: return
        val salt = str(call, "saltB64") ?: return
        val slot = str(call, "slotIdB64") ?: return
        val verifier = str(call, "verifierB64") ?: return
        val mv = bytes(call, "magicVersionB64") ?: return
        call.runCrypto {
            val ok = uniffi.vault_crypto.verifyPasswordSlot(pw, salt, slot, verifier, mv)
            call.resolve(JSObject().put("value", ok))
        }
    }

    // --- webauthn slots ---

    @PluginMethod
    fun wrapVekWebauthn(call: PluginCall) {
        val secret = str(call, "hmacSecretB64") ?: return
        val slot = str(call, "slotIdB64") ?: return
        val mv = bytes(call, "magicVersionB64") ?: return
        call.runCrypto { call.resolve(blobJs(uniffi.vault_crypto.wrapVekWebauthn(secret, slot, mv))) }
    }

    @PluginMethod
    fun unwrapVekWebauthn(call: PluginCall) {
        val secret = str(call, "hmacSecretB64") ?: return
        val slot = str(call, "slotIdB64") ?: return
        val verifier = str(call, "verifierB64") ?: return
        val wrapIv = str(call, "wrapIvB64") ?: return
        val wrapped = str(call, "wrappedVekB64") ?: return
        val mv = bytes(call, "magicVersionB64") ?: return
        call.runCrypto {
            val ok = uniffi.vault_crypto.unwrapVekWebauthn(secret, slot, verifier, wrapIv, wrapped, mv)
            call.resolve(JSObject().put("value", ok))
        }
    }

    @PluginMethod
    fun verifyWebauthnSlot(call: PluginCall) {
        val secret = str(call, "hmacSecretB64") ?: return
        val slot = str(call, "slotIdB64") ?: return
        val verifier = str(call, "verifierB64") ?: return
        val mv = bytes(call, "magicVersionB64") ?: return
        call.runCrypto {
            val ok = uniffi.vault_crypto.verifyWebauthnSlot(secret, slot, verifier, mv)
            call.resolve(JSObject().put("value", ok))
        }
    }

    // --- entry encryption ---

    @PluginMethod
    fun encryptEntry(call: PluginCall) {
        val json = str(call, "plaintextJson") ?: return
        call.runCrypto {
            val p = uniffi.vault_crypto.encryptEntry(json)
            call.resolve(
                JSObject()
                    .put("ciphertext", p.ciphertext)
                    .put("iv", p.iv)
                    .put("wrappedDek", p.wrappedDek)
                    .put("dekIv", p.dekIv)
            )
        }
    }

    @PluginMethod
    fun decryptEntry(call: PluginCall) {
        val ct = str(call, "ciphertext") ?: return
        val iv = str(call, "iv") ?: return
        val wd = str(call, "wrappedDek") ?: return
        val di = str(call, "dekIv") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.decryptEntry(ct, iv, wd, di)))
        }
    }

    // Decrypt the whole vault in one bridge call: loop over the entries natively
    // (each uniffi call is in-process) instead of crossing the JS<->native boundary
    // per entry. runCrypto (off the main thread) rejects if any entry fails.
    private fun encryptedPayloads(entries: JSArray) =
        (0 until entries.length()).map { i ->
            val e = entries.getJSONObject(i)
            uniffi.vault_crypto.EncryptedPayload(
                e.getString("ciphertext"),
                e.getString("iv"),
                e.getString("wrappedDek"),
                e.getString("dekIv"),
            )
        }

    @PluginMethod
    fun decryptEntries(call: PluginCall) {
        val entries = call.getArray("entries")
        if (entries == null) {
            call.reject("Missing entries")
            return
        }
        call.runCrypto {
            val payloads = encryptedPayloads(entries)
            val values = JSArray()
            // A failed entry is null, never a rejection of the whole vault.
            for (v in uniffi.vault_crypto.decryptEntries(payloads)) values.put(v ?: JSONObject.NULL)
            call.resolve(JSObject().put("values", values))
        }
    }

    // Seal the whole vault in one bridge call, as decryptEntries opens it: a save re-encrypts
    // every entry, and one call each took seconds for 2,000 entries.
    @PluginMethod
    fun encryptEntries(call: PluginCall) {
        val plaintexts = call.getArray("plaintextJsons")
        if (plaintexts == null) {
            call.reject("Missing plaintextJsons")
            return
        }
        call.runCrypto {
            val jsons = (0 until plaintexts.length()).map { plaintexts.getString(it) }
            val values = JSArray()
            for (p in uniffi.vault_crypto.encryptEntries(jsons)) {
                values.put(
                    JSObject()
                        .put("ciphertext", p.ciphertext)
                        .put("iv", p.iv)
                        .put("wrappedDek", p.wrappedDek)
                        .put("dekIv", p.dekIv)
                )
            }
            call.resolve(JSObject().put("values", values))
        }
    }

    @PluginMethod
    fun encryptWithVek(call: PluginCall) {
        val pt = str(call, "plaintext") ?: return
        call.runCrypto {
            val p = uniffi.vault_crypto.encryptWithVek(pt)
            call.resolve(JSObject().put("iv", p.iv).put("ciphertext", p.ciphertext))
        }
    }

    // --- portable vault (.bramble export/import) ---
    // Sealed under a key the core generates per file, so neither call reads or writes the
    // session VEK; both work on a locked vault.

    @PluginMethod
    fun sealPortableVault(call: PluginCall) {
        val json = str(call, "entriesJson") ?: return
        val pw = str(call, "password") ?: return
        val mv = bytes(call, "magicVersionB64") ?: return
        call.runCrypto {
            val v = uniffi.vault_crypto.sealPortableVault(json, pw, mv)
            call.resolve(
                JSObject()
                    .put("slotId", v.slotId)
                    .put("salt", v.salt)
                    .put("verifier", v.verifier)
                    .put("wrapIv", v.wrapIv)
                    .put("wrappedVek", v.wrappedVek)
                    .put("entriesIv", v.entriesIv)
                    .put("entriesCiphertext", v.entriesCiphertext)
            )
        }
    }

    @PluginMethod
    fun openPortableVault(call: PluginCall) {
        val pw = str(call, "password") ?: return
        val mv = bytes(call, "magicVersionB64") ?: return
        val file = portableVault(call) ?: return
        call.runCrypto {
            // null is a wrong password, a normal answer rather than an error.
            val json = uniffi.vault_crypto.openPortableVault(pw, file, mv)
            call.resolve(JSObject().put("value", json))
        }
    }

    // A full backup, to merge into the open vault. Unlike the two above it uses the session VEK:
    // the backup's file keys come back wrapped under it.
    @PluginMethod
    fun openVaultBackup(call: PluginCall) {
        val pw = str(call, "password") ?: return
        val mv = bytes(call, "magicVersionB64") ?: return
        val file = portableVault(call) ?: return
        val entries = call.getArray("entries") ?: JSArray()
        val files = call.getArray("files") ?: JSArray()
        call.runCrypto {
            val keys = (0 until files.length()).map { i ->
                val k = files.getJSONObject(i)
                uniffi.vault_crypto.WrappedFileKey(k.getString("wrappedFek"), k.getString("fekIv"))
            }
            // null is a wrong password, a normal answer rather than an error.
            val opened =
                uniffi.vault_crypto.openVaultBackup(pw, file, mv, encryptedPayloads(entries), keys)
            if (opened == null) {
                call.resolve(JSObject().put("value", JSONObject.NULL))
                return@runCrypto
            }
            val plain = JSArray()
            for (v in opened.entries) plain.put(v ?: JSONObject.NULL)
            val moved = JSArray()
            for (k in opened.files) {
                moved.put(
                    if (k == null) JSONObject.NULL
                    else JSObject().put("wrappedFek", k.wrappedFek).put("fekIv", k.fekIv),
                )
            }
            call.resolve(
                JSObject().put("value", JSObject().put("entries", plain).put("files", moved)),
            )
        }
    }

    // getString is nullable: a field missing from the bridged object would otherwise reach Rust
    // as an empty string and fail as a decode error rather than a clear one.
    private fun portableVault(call: PluginCall): uniffi.vault_crypto.PortableVault? {
        val f = call.getObject("file")
        if (f == null) {
            call.reject("Missing file")
            return null
        }
        return try {
            fun field(key: String) = requireNotNull(f.getString(key)) { key }
            uniffi.vault_crypto.PortableVault(
                slotId = field("slotId"),
                salt = field("salt"),
                verifier = field("verifier"),
                wrapIv = field("wrapIv"),
                wrappedVek = field("wrappedVek"),
                entriesIv = field("entriesIv"),
                entriesCiphertext = field("entriesCiphertext"),
            )
        } catch (e: IllegalArgumentException) {
            call.reject("portable vault file is malformed")
            null
        }
    }

    @PluginMethod
    fun decryptWithVek(call: PluginCall) {
        val iv = str(call, "ivB64") ?: return
        val ct = str(call, "ciphertextB64") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.decryptWithVek(iv, ct)))
        }
    }

    // --- mailbox (docs/mailbox-service.md, "Keys and identity"): the VEK stays in the core ---

    @PluginMethod
    fun mailboxId(call: PluginCall) {
        val g = str(call, "groupKeyB64") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.mailboxId(g)))
        }
    }

    @PluginMethod
    fun mailboxSeal(call: PluginCall) {
        val g = str(call, "groupKeyB64") ?: return
        val aad = str(call, "aad") ?: return
        val pt = str(call, "plaintext") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.mailboxSeal(g, aad, pt)))
        }
    }

    @PluginMethod
    fun mailboxOpen(call: PluginCall) {
        val g = str(call, "groupKeyB64") ?: return
        val aad = str(call, "aad") ?: return
        val sealed = str(call, "sealedB64") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.mailboxOpen(g, aad, sealed)))
        }
    }

    // --- passkey import ---

    @PluginMethod
    fun passkeyImportPkcs8(call: PluginCall) {
        val pkcs8 = str(call, "pkcs8B64") ?: return
        call.runCrypto {
            val imported = uniffi.vault_crypto.passkeyImportPkcs8(pkcs8)
            // `alg` is not optional: the entry schema requires it, and a passkey missing it is
            // dropped along with its whole login on import.
            call.resolve(
                JSObject()
                    .put("privateKey", imported.privateKey)
                    .put("publicKeyCose", imported.publicKeyCose)
                    .put("alg", imported.alg)
            )
        }
    }

    // --- KDBX4 import ---

    // Attachments are written into `dir`, one file each, and only their paths come back: a
    // database's files can be far larger than is sensible to send over the bridge. Its key
    // derivation uses the file's own settings, up to a minute, and plugin calls share one thread,
    // so it runs on its own.
    private val kdbxThread = java.util.concurrent.Executors.newSingleThreadExecutor()

    @PluginMethod
    fun openKdbx4(call: PluginCall) {
        val file = bytes(call, "fileB64") ?: return
        val pw = str(call, "password") ?: return
        val dir = str(call, "dir") ?: return
        val keyfile = call.getString("keyfileB64")?.let { Base64.decode(it, Base64.NO_WRAP) }
        kdbxThread.execute {
            call.runCrypto {
                val opened = uniffi.vault_crypto.openKdbx4(file, pw, keyfile, dir)
                val arr = JSArray()
                for (e in opened.entries) {
                    val strings = JSArray()
                    for (s in e.strings) {
                        strings.put(
                            JSObject().put("key", s.key).put("value", s.value).put("protected", s.`protected`)
                        )
                    }
                    val binaries = JSArray()
                    for (b in e.binaries) {
                        binaries.put(JSObject().put("name", b.name).put("index", b.index.toLong()))
                    }
                    arr.put(JSObject().put("strings", strings).put("binaries", binaries))
                }
                val attachments = JSArray()
                for (a in opened.attachments) {
                    attachments.put(JSObject().put("path", a.path).put("size", a.size.toLong()))
                }
                call.resolve(JSObject().put("entries", arr).put("attachments", attachments))
            }
        }
    }

    // --- KDBX4 export ---

    // Each attachment is opened here from its blob path and the database written to `outPath`;
    // only its size comes back.
    @PluginMethod
    fun saveKdbx4(call: PluginCall) {
        val entries = str(call, "entriesJson") ?: return
        val pw = str(call, "password") ?: return
        val files = str(call, "filesJson") ?: return
        val out = str(call, "outPath") ?: return
        call.runCrypto {
            val size = uniffi.vault_crypto.saveKdbx4(entries, pw, files, out)
            call.resolve(JSObject().put("value", size.toLong()))
        }
    }

    // --- sync transport: Noise handshake (KK + XXpsk3) ---

    @PluginMethod
    fun handshakeGenerateKeypair(call: PluginCall) = call.runCrypto {
        val k = uniffi.vault_crypto.handshakeGenerateKeypair()
        call.resolve(JSObject().put("privateKey", k.privateKey).put("publicKey", k.publicKey))
    }

    @PluginMethod
    fun handshakeStartInitiator(call: PluginCall) {
        val priv = str(call, "localPrivB64") ?: return
        val remote = str(call, "remotePubB64") ?: return
        call.runCrypto {
            val s = uniffi.vault_crypto.handshakeStartInitiator(priv, remote, call.getString("pskB64"))
            call.resolve(JSObject().put("sessionId", s.sessionId.toLong()).put("message", s.message))
        }
    }

    @PluginMethod
    fun handshakeStartResponder(call: PluginCall) {
        val priv = str(call, "localPrivB64") ?: return
        val remote = str(call, "remotePubB64") ?: return
        call.runCrypto {
            val id = uniffi.vault_crypto.handshakeStartResponder(priv, remote, call.getString("pskB64"))
            call.resolve(JSObject().put("value", id.toLong()))
        }
    }

    @PluginMethod
    fun handshakeEnrollInitiator(call: PluginCall) {
        val priv = str(call, "localPrivB64") ?: return
        val psk = str(call, "pskB64") ?: return
        call.runCrypto {
            val s = uniffi.vault_crypto.handshakeEnrollInitiator(priv, psk)
            call.resolve(JSObject().put("sessionId", s.sessionId.toLong()).put("message", s.message))
        }
    }

    @PluginMethod
    fun handshakeEnrollResponder(call: PluginCall) {
        val priv = str(call, "localPrivB64") ?: return
        val psk = str(call, "pskB64") ?: return
        call.runCrypto {
            val id = uniffi.vault_crypto.handshakeEnrollResponder(priv, psk)
            call.resolve(JSObject().put("value", id.toLong()))
        }
    }

    @PluginMethod
    fun handshakeRead(call: PluginCall) {
        val sid = u32(call, "sessionId") ?: return
        val msg = str(call, "messageB64") ?: return
        call.runCrypto {
            val r = uniffi.vault_crypto.handshakeRead(sid, msg)
            val out = JSObject().put("done", r.done)
            if (r.message != null) out.put("message", r.message) // absent -> JS undefined
            call.resolve(out)
        }
    }

    @PluginMethod
    fun handshakeEncrypt(call: PluginCall) {
        val sid = u32(call, "sessionId") ?: return
        val pt = str(call, "plaintext") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.handshakeEncrypt(sid, pt)))
        }
    }

    @PluginMethod
    fun handshakeDecrypt(call: PluginCall) {
        val sid = u32(call, "sessionId") ?: return
        val ct = str(call, "ciphertextB64") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.handshakeDecrypt(sid, ct)))
        }
    }

    @PluginMethod
    fun handshakeRemoteStatic(call: PluginCall) {
        val sid = u32(call, "sessionId") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.handshakeRemoteStatic(sid)))
        }
    }

    @PluginMethod
    fun handshakeClose(call: PluginCall) {
        val sid = u32(call, "sessionId") ?: return
        uniffi.vault_crypto.handshakeClose(sid)
        call.resolve()
    }

    // --- sync transport: Nostr (BIP340) ---

    @PluginMethod
    fun nostrGenerateKey(call: PluginCall) = call.runCrypto {
        val k = uniffi.vault_crypto.nostrGenerateKey()
        call.resolve(JSObject().put("secretKey", k.secretKey).put("publicKey", k.publicKey))
    }

    @PluginMethod
    fun nostrPublicKey(call: PluginCall) {
        val secret = str(call, "secretB64") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.nostrPublicKey(secret)))
        }
    }

    @PluginMethod
    fun nostrSign(call: PluginCall) {
        val secret = str(call, "secretB64") ?: return
        val hash = str(call, "hashB64") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.nostrSign(secret, hash)))
        }
    }

    @PluginMethod
    fun nostrVerify(call: PluginCall) {
        val pub = str(call, "publicB64") ?: return
        val hash = str(call, "hashB64") ?: return
        val sig = str(call, "sigB64") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.nostrVerify(pub, hash, sig)))
        }
    }

    // --- roster-entry signing (Ed25519) + password-authority admission (Item A) ---

    @PluginMethod
    fun rosterSigGenerateKey(call: PluginCall) = call.runCrypto {
        val k = uniffi.vault_crypto.rosterSigGenerateKey()
        call.resolve(JSObject().put("secretKey", k.secretKey).put("publicKey", k.publicKey))
    }

    @PluginMethod
    fun rosterSigPublicKey(call: PluginCall) {
        val secret = str(call, "secretB64") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.rosterSigPublicKey(secret)))
        }
    }

    @PluginMethod
    fun rosterSign(call: PluginCall) {
        val secret = str(call, "secretB64") ?: return
        val message = str(call, "message") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.rosterSign(secret, message)))
        }
    }

    @PluginMethod
    fun rosterVerify(call: PluginCall) {
        val pub = str(call, "publicB64") ?: return
        val message = str(call, "message") ?: return
        val sig = str(call, "sigB64") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.rosterVerify(pub, message, sig)))
        }
    }

    @PluginMethod
    fun rosterAdmissionPublicKey(call: PluginCall) {
        val password = str(call, "password") ?: return
        val salt = str(call, "saltB64") ?: return
        call.runCrypto {
            call.resolve(
                JSObject().put("value", uniffi.vault_crypto.rosterAdmissionPublicKey(password, salt))
            )
        }
    }

    @PluginMethod
    fun rosterAdmissionSign(call: PluginCall) {
        val password = str(call, "password") ?: return
        val salt = str(call, "saltB64") ?: return
        val message = str(call, "message") ?: return
        call.runCrypto {
            call.resolve(
                JSObject().put(
                    "value",
                    uniffi.vault_crypto.rosterAdmissionSign(password, salt, message)
                )
            )
        }
    }

    // --- pairing: the password exchange (CPace), keyed by the enrollment session ---

    @PluginMethod
    fun pairingPakeStart(call: PluginCall) {
        val sid = u32(call, "sessionId") ?: return
        val password = str(call, "password") ?: return
        val salt = str(call, "saltB64") ?: return
        val own = str(call, "ownStaticB64") ?: return
        val initiator = call.getBoolean("initiator") ?: run {
            call.reject("initiator is required")
            return
        }
        call.runCrypto {
            call.resolve(
                JSObject().put(
                    "value",
                    uniffi.vault_crypto.pairingPakeStart(sid, password, salt, own, initiator)
                )
            )
        }
    }

    @PluginMethod
    fun pairingPakeFinish(call: PluginCall) {
        val sid = u32(call, "sessionId") ?: return
        val peer = str(call, "peerMessageB64") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.pairingPakeFinish(sid, peer)))
        }
    }

    @PluginMethod
    fun pairingPakeVerify(call: PluginCall) {
        val sid = u32(call, "sessionId") ?: return
        val tag = str(call, "peerTagB64") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.pairingPakeVerify(sid, tag)))
        }
    }

    // --- the short code's ML-KEM seal, keyed by the courier's session ---

    @PluginMethod
    fun shortCodeKemKeypair(call: PluginCall) {
        val sid = u32(call, "sessionId") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.shortCodeKemKeypair(sid)))
        }
    }

    @PluginMethod
    fun shortCodeKemSeal(call: PluginCall) {
        val sid = u32(call, "sessionId") ?: return
        val ek = str(call, "ekB64") ?: return
        val plaintext = str(call, "plaintext") ?: return
        call.runCrypto {
            val s = uniffi.vault_crypto.shortCodeKemSeal(sid, ek, plaintext)
            call.resolve(JSObject().put("value", JSObject().put("kem", s.kem).put("sealed", s.sealed)))
        }
    }

    @PluginMethod
    fun shortCodeKemOpen(call: PluginCall) {
        val sid = u32(call, "sessionId") ?: return
        val kem = str(call, "kemB64") ?: return
        val sealed = str(call, "sealedB64") ?: return
        call.runCrypto {
            call.resolve(JSObject().put("value", uniffi.vault_crypto.shortCodeKemOpen(sid, kem, sealed)))
        }
    }

    // --- file attachments (see docs/file-attachments.md) ---
    //
    // Path-based on purpose: a 100 MB attachment must never cross this bridge. The webview
    // hands over source and destination PATHS and gets back a few hundred bytes of manifest,
    // so the plaintext is read, sealed and written entirely on this side.

    @PluginMethod
    fun sealFile(call: PluginCall) {
        val src = str(call, "srcPath") ?: return
        val dst = str(call, "dstPath") ?: return
        val metaJson = str(call, "metaJson") ?: return
        call.runCrypto {
            val b = uniffi.vault_crypto.sealFile(src, dst, metaJson)
            call.resolve(
                JSObject()
                    .put("hash", b.hash)
                    // ULong -> JS number: a blob is bounded by the chunk counter (1 PiB) and by
                    // any device that could hold one, so this stays inside 2^53 comfortably.
                    .put("size", b.size.toLong())
                    .put("noncePrefix", b.noncePrefix)
                    .put("wrappedFek", b.wrappedFek)
                    .put("fekIv", b.fekIv)
                    .put("metaBlob", b.metaBlob)
                    .put("metaIv", b.metaIv)
            )
        }
    }

    // Strips a picked file's metadata into dstPath, written only when something was removed. Paths
    // in, one word out. See docs/attachment-metadata-scrubbing.md. A large document takes seconds,
    // and plugin calls share one thread, so it runs on its own.
    private val scrubThread = java.util.concurrent.Executors.newSingleThreadExecutor()

    @PluginMethod
    fun scrubFile(call: PluginCall) {
        val src = str(call, "srcPath") ?: return
        val dst = str(call, "dstPath") ?: return
        scrubThread.execute {
            call.runCrypto {
                call.resolve(JSObject().put("outcome", uniffi.vault_crypto.scrubFile(src, dst)))
            }
        }
    }

    @PluginMethod
    fun openFileMeta(call: PluginCall) {
        val wrappedFek = str(call, "wrappedFekB64") ?: return
        val fekIv = str(call, "fekIvB64") ?: return
        val metaBlob = str(call, "metaBlobB64") ?: return
        val metaIv = str(call, "metaIvB64") ?: return
        call.runCrypto {
            call.resolve(
                JSObject().put(
                    "value",
                    uniffi.vault_crypto.openFileMeta(wrappedFek, fekIv, metaBlob, metaIv)
                )
            )
        }
    }

    @PluginMethod
    fun resealFileMeta(call: PluginCall) {
        val wrappedFek = str(call, "wrappedFekB64") ?: return
        val fekIv = str(call, "fekIvB64") ?: return
        val metaJson = str(call, "metaJson") ?: return
        call.runCrypto {
            val m = uniffi.vault_crypto.resealFileMeta(wrappedFek, fekIv, metaJson)
            call.resolve(JSObject().put("iv", m.iv).put("ciphertext", m.ciphertext))
        }
    }

    /**
     * A byte range of a file, base64. Capacitor's Filesystem only reads whole files, which is
     * quadratic for anything read in pieces: a backup laid out from an attachment's parts, or a
     * peer being sent one. The caller bounds the length to one part.
     */
    @PluginMethod
    fun readFileRange(call: PluginCall) {
        val path = str(call, "path") ?: return
        // A long, not an int: an offset into a large file can pass 2 GiB.
        val offset = call.data.optLong("offset", -1L)
        val length = call.getInt("length") ?: -1
        if (offset < 0 || length < 0) {
            call.reject("Missing or invalid range")
            return
        }
        call.runCrypto {
            RandomAccessFile(path, "r").use { file ->
                val available = (file.length() - offset).coerceAtLeast(0L)
                val bytes = ByteArray(minOf(length.toLong(), available).toInt())
                file.seek(offset)
                file.readFully(bytes)
                call.resolve(JSObject().put("value", Base64.encodeToString(bytes, Base64.NO_WRAP)))
            }
        }
    }

    /** Put a finished file in another's place in one step: a reader gets the old one or the new one. */
    @PluginMethod
    fun replaceFile(call: PluginCall) {
        val from = File(str(call, "from") ?: return)
        val to = File(str(call, "to") ?: return)
        call.runCrypto {
            // On disk first, or a power cut could leave the name on an empty file.
            RandomAccessFile(from, "rw").use { it.fd.sync() }
            if (!from.renameTo(to)) throw IOException("couldn't replace ${to.name}")
            call.resolve()
        }
    }

    @PluginMethod
    fun openFileToPath(call: PluginCall) {
        val wrappedFek = str(call, "wrappedFekB64") ?: return
        val fekIv = str(call, "fekIvB64") ?: return
        val noncePrefix = str(call, "noncePrefixB64") ?: return
        val src = str(call, "srcPath") ?: return
        val dst = str(call, "dstPath") ?: return
        call.runCrypto {
            val written =
                uniffi.vault_crypto.openFileToPath(wrappedFek, fekIv, noncePrefix, src, dst)
            call.resolve(JSObject().put("value", written.toLong()))
        }
    }

    @PluginMethod
    fun openFileChunk(call: PluginCall) {
        val wrappedFek = str(call, "wrappedFekB64") ?: return
        val fekIv = str(call, "fekIvB64") ?: return
        val noncePrefix = str(call, "noncePrefixB64") ?: return
        val src = str(call, "srcPath") ?: return
        val index = call.getInt("index")
        if (index == null || index < 0) {
            call.reject("Missing or invalid index")
            return
        }
        call.runCrypto {
            call.resolve(
                JSObject().put(
                    "value",
                    uniffi.vault_crypto.openFileChunk(
                        wrappedFek, fekIv, noncePrefix, src, index.toULong()
                    )
                )
            )
        }
    }
}
