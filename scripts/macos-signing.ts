// Developer ID signing on macOS, shared by the desktop app's build (build-macos.ts) and the
// command-line app's release (release.ts, `cli`): the certificate into a throwaway keychain, and
// codesign with the hardened runtime and a secure timestamp.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * In CI the identity arrives as APPLE_CERTIFICATE. Tauri imports it only once bundling starts, so
 * the desktop's nested code signed before that needs it in a throwaway keychain, searched first;
 * the command-line app, which Tauri never sees, is signed from it the same way.
 */
export function importCiCertificate(tmp: string, undo: (() => void)[]): void {
	const cert = process.env.APPLE_CERTIFICATE;
	if (cert) {
		const security = (...args: string[]) =>
			execFileSync("security", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		const keychain = join(tmp, "presign.keychain-db");
		const password = randomBytes(24).toString("hex");
		const p12 = join(tmp, "certificate.p12");
		writeFileSync(p12, Buffer.from(cert, "base64"), { mode: 0o600 });
		const searched = security("list-keychains", "-d", "user")
			.split("\n")
			.map((line) => line.trim().replace(/^"|"$/g, ""))
			.filter(Boolean);
		security("create-keychain", "-p", password, keychain);
		undo.push(() => {
			security("list-keychains", "-d", "user", "-s", ...searched);
			security("delete-keychain", keychain);
		});
		security("set-keychain-settings", "-lut", "3600", keychain);
		security("unlock-keychain", "-p", password, keychain);
		security(
			"import",
			p12,
			"-k",
			keychain,
			"-P",
			process.env.APPLE_CERTIFICATE_PASSWORD ?? "",
			"-T",
			"/usr/bin/codesign",
		);
		security(
			"set-key-partition-list",
			"-S",
			"apple-tool:,apple:,codesign:",
			"-s",
			"-k",
			password,
			keychain,
		);
		security("list-keychains", "-d", "user", "-s", keychain, ...searched);
	}
}

/** Code Tauri does not sign: Developer ID, hardened runtime, secure timestamp. */
export function presign(path: string, identity: string, entitlements?: string): void {
	execFileSync(
		"codesign",
		[
			"--force",
			"--options",
			"runtime",
			"--timestamp",
			...(entitlements ? ["--entitlements", entitlements] : []),
			"--sign",
			identity,
			path,
		],
		{ stdio: "inherit" },
	);
}
