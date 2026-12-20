#!/usr/bin/env node

// SHA256SUMS over a release's files and its detached signature, SHA256SUMS.asc, with the APT
// repository's key, checked against the keyring Bramble ships (clients/desktop/apt/
// bramble-keyring.asc) before anything is published. Anyone holding that key can then check every
// file without trusting GitHub. The command-line app's release signs its sums this way, in the
// apt-release environment (cli-release.yml).
//
//   BRAMBLE_APT_GPG_KEY=<fingerprint> APT_GPG_PRIVATE_KEY=… APT_GPG_PASSPHRASE=… \
//     node scripts/sign-sums.ts <dir>
//
// BRAMBLE_APT_KEYRING names another keyring to check against, for a test with a throwaway key.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { importEnvGpgKey } from "./gpg-env-key.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SUMS = "SHA256SUMS";

/** The sums file for these files: `<sha256>  <name>`, one per line, sorted by name. */
export function sumsOf(files: [string, Buffer][]): string {
	return [...files]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([name, data]) => `${createHash("sha256").update(data).digest("hex")}  ${name}\n`)
		.join("");
}

/** Whether gpg's status output shows a good signature by `key` (its fingerprint, or a subkey's). */
export function signedBy(status: string, key: string): boolean {
	const want = key.replace(/\s/g, "").toUpperCase();
	return status
		.split("\n")
		.filter((l) => l.startsWith("[GNUPG:] VALIDSIG "))
		.some((l) => {
			const fields = l.split(" ");
			return [fields[2], fields.at(-1)].some((f) => f?.toUpperCase() === want);
		});
}

function main(dir: string): void {
	const fail = (message: string): never => {
		console.error(message);
		process.exit(1);
	};
	const gpgKey = process.env.BRAMBLE_APT_GPG_KEY ?? fail("BRAMBLE_APT_GPG_KEY is not set.");
	const keyring =
		process.env.BRAMBLE_APT_KEYRING ?? join(ROOT, "clients/desktop/apt/bramble-keyring.asc");
	const names = readdirSync(dir)
		.filter((f) => f !== SUMS && f !== `${SUMS}.asc` && statSync(join(dir, f)).isFile())
		.sort();
	if (names.length === 0) fail(`nothing to sum in ${dir}`);
	writeFileSync(
		join(dir, SUMS),
		sumsOf(names.map((n) => [n, readFileSync(join(dir, n))] as [string, Buffer])),
	);

	const passphraseFile = importEnvGpgKey(gpgKey) ?? fail("APT_GPG_PRIVATE_KEY is not set.");
	execFileSync(
		"gpg",
		[
			"--batch",
			"--yes",
			"--passphrase-file",
			passphraseFile,
			"--local-user",
			gpgKey,
			"--armor",
			"--detach-sign",
			"--output",
			join(dir, `${SUMS}.asc`),
			join(dir, SUMS),
		],
		{ stdio: "inherit" },
	);

	// Checked with nothing but the shipped keyring, in a gpg home of its own, as a user would.
	const home = mkdtempSync(join(tmpdir(), "bramble-sums-check-"));
	try {
		execFileSync("gpg", ["--homedir", home, "--batch", "--import", keyring], { stdio: "ignore" });
		const check = spawnSync(
			"gpg",
			["--homedir", home, "--batch", "--status-fd", "1", "--verify", `${SUMS}.asc`, SUMS],
			{ cwd: dir, encoding: "utf8" },
		);
		if (check.status !== 0 || !signedBy(check.stdout, gpgKey))
			fail(`${SUMS}.asc does not verify against ${keyring}:\n${check.stdout}${check.stderr}`);
	} finally {
		execFileSync("gpgconf", ["--homedir", home, "--kill", "gpg-agent"], { stdio: "ignore" });
		rmSync(home, { recursive: true, force: true });
	}
	console.log(`${SUMS} over ${names.length} files, signed and checked against ${keyring}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main(resolve(process.argv[2] ?? "."));
}
