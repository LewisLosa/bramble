#!/usr/bin/env node
// Build the command-line app (docs/cli.md) for release, reproducibly: the same commit gives the
// same binary to the byte, whoever builds it (docs/reproducible-builds.md, "Command-line app").
//
// Usage:
//   node scripts/build-cli.ts --linux            both architectures, in the Debian container
//   node scripts/build-cli.ts --linux --arm64    one (or --amd64), for iterating
//   node scripts/build-cli.ts --macos            one universal binary, on a Mac
//
// Binaries land in dist-cli/<os>-<arch>/bramble, and on Linux its packages beside it
// (cli-packages.ts). Nothing here signs: signing comes after, on what this hands over, so no build
// script or proc macro ever runs near a key.
//
// Why fixed paths: the crate reaches packages/core-rust and packages/vault-store outside its own
// workspace, and Cargo hashes such a dependency by its absolute path, which reaches symbol names
// and code layout even with every path remapped. So Linux builds in the container at /work/repo,
// and macOS at CANONICAL_MACOS_CLI. On top of that the compiler's own paths are remapped
// (reproducible-paths.ts), so where the cargo registry sits doesn't show either.

import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CANONICAL_MACOS_CLI } from "./canonical-path.ts";
import { dockerProblem } from "./docker-available.ts";
import { cliLinuxBuildImage, LINUX_ARCHES, type LinuxArch } from "./linux-build-image.ts";
import { reproduciblePaths } from "./reproducible-paths.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CRATE = "clients/cli/src-rust";
const OUT = join(ROOT, "dist-cli");

/** The newest glibc the Linux binary may ask for, as the desktop's packages: Ubuntu 22.04, Debian
 * 12, RHEL 9. See clients/cli/src-rust/glibc-floor.h. */
const GLIBC_FLOOR = "2.34";

/** The oldest macOS the binary runs on: every Apple silicon Mac, and Intel Macs from 2013 on. Set
 * rather than left to rustc's defaults, which differ by slice and move between Rust versions. */
const MACOS_DEPLOYMENT_TARGET = "11.0";
const APPLE_TARGETS = ["aarch64-apple-darwin", "x86_64-apple-darwin"];

const argv = process.argv.slice(2);
const fail = (message: string): never => {
	console.error(message);
	process.exit(1);
};

const run = (bin: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
	execFileSync(bin, args, {
		stdio: "inherit",
		cwd: opts.cwd ?? ROOT,
		env: opts.env ?? process.env,
	});

/** The commit's time, which the packages' timestamps are pinned to. The container has no .git. */
function sourceDateEpoch(): string {
	return (
		process.env.SOURCE_DATE_EPOCH ??
		execFileSync("git", ["log", "-1", "--format=%ct"], { cwd: ROOT, encoding: "utf8" }).trim()
	);
}

/** Per architecture: cargo's target dir and pnpm's store are not portable between them. Apart
 * from the desktop's volumes, so the two apps' builds never share a target dir. */
const volumeFor = (arch: LinuxArch) => `bramble-cli-workspace-${arch}`;

// One shell, run with `bash -c` and not `-lc`: Debian's /etc/profile rewrites PATH for non-root
// users, and the container runs as the invoking user, so a login shell would lose /opt/cargo/bin.
const LINUX_SCRIPT = [
	"set -euo pipefail",
	"mkdir -p /work/repo",
	// A target/ from another image was compiled against another glibc, and cargo can't tell.
	'if [ "$(cat /work/.base-image 2>/dev/null)" != "$BRAMBLE_BASE_IMAGE" ]; then' +
		` echo 'base image changed: rebuilding from scratch'; rm -rf /work/repo/${CRATE}/target; fi`,
	'printf %s "$BRAMBLE_BASE_IMAGE" > /work/.base-image',
	// Copied in, never built in place: the container's install would replace the host's
	// node_modules with Linux binaries. --delete, so a file removed on the host isn't built anyway.
	"rsync -a --delete" +
		" --exclude .git --exclude .claude --exclude node_modules --exclude target --exclude dist" +
		" --exclude 'dist-*' /src/ /work/repo/",
	"cd /work/repo",
	"corepack pnpm install --frozen-lockfile --filter '@vault/platform-cli...'",
	"corepack pnpm --filter @vault/platform-cli run build",
	`cd ${CRATE}`,
	'export RUSTFLAGS="$(bash /work/repo/scripts/rustflags-reproducible.sh)"',
	'export CFLAGS="-ffile-prefix-map=/work/repo=/bramble -ffile-prefix-map=$CARGO_HOME=/cargo' +
		` -include /work/repo/${CRATE}/glibc-floor.h"`,
	'export CXXFLAGS="$CFLAGS"',
	"cargo build --release --locked",
	// The newest glibc any symbol asks for, held to the floor, so no dependency raises it unseen.
	"needs=$(objdump -T target/release/bramble | grep -o 'GLIBC_[0-9.]*' | sort -uV | tail -1)",
	`if [ "$(printf '%s\\n' "$needs" GLIBC_${GLIBC_FLOOR} | sort -V | tail -1)" != GLIBC_${GLIBC_FLOOR} ]; then` +
		` echo "bramble needs $needs, above the floor of GLIBC_${GLIBC_FLOOR}: see ${CRATE}/glibc-floor.h"; exit 1; fi`,
	"cp target/release/bramble /out/bramble",
	'node /work/repo/scripts/cli-packages.ts /out/bramble --os linux --arch "$BRAMBLE_ARCH" --out /out',
].join("\n");

function buildLinux(arch: LinuxArch): void {
	const out = join(OUT, `linux-${arch}`);
	rmSync(out, { recursive: true, force: true });
	mkdirSync(out, { recursive: true });
	console.log(`\nthe build image for linux/${arch}…`);
	const image = cliLinuxBuildImage(ROOT, arch);
	console.log(`building bramble for linux/${arch}…`);
	run(
		"docker",
		[
			"run",
			"--rm",
			"--platform",
			`linux/${arch}`,
			"--user",
			`${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
			"-v",
			`${ROOT}:/src:ro`,
			"-v",
			`${volumeFor(arch)}:/work`,
			"-v",
			`${out}:/out`,
			"-e",
			"BRAMBLE_BASE_IMAGE",
			"-e",
			"SOURCE_DATE_EPOCH",
			"-e",
			"BRAMBLE_ARCH",
			image.tag,
			"bash",
			"-c",
			LINUX_SCRIPT,
		],
		{
			env: {
				...process.env,
				BRAMBLE_BASE_IMAGE: image.layers,
				BRAMBLE_ARCH: arch,
				SOURCE_DATE_EPOCH: sourceDateEpoch(),
			},
		},
	);
}

/** Both Apple slices, joined into one binary. Run at CANONICAL_MACOS_CLI. */
function buildMacosHere(): void {
	const installed = execFileSync("rustup", ["target", "list", "--installed"], {
		cwd: join(ROOT, CRATE),
		encoding: "utf8",
	});
	const missing = APPLE_TARGETS.filter((t) => !installed.split("\n").includes(t));
	if (missing.length) run("rustup", ["target", "add", ...missing], { cwd: join(ROOT, CRATE) });
	run("pnpm", ["--filter", "@vault/platform-cli", "run", "build"]);
	const env = {
		...reproduciblePaths(ROOT, process.env),
		MACOSX_DEPLOYMENT_TARGET: MACOS_DEPLOYMENT_TARGET,
	};
	for (const target of APPLE_TARGETS) {
		run("cargo", ["build", "--release", "--locked", "--target", target], {
			cwd: join(ROOT, CRATE),
			env,
		});
	}
	const out = join(OUT, "macos-universal");
	rmSync(out, { recursive: true, force: true });
	mkdirSync(out, { recursive: true });
	run("lipo", [
		"-create",
		"-output",
		join(out, "bramble"),
		...APPLE_TARGETS.map((t) => join(ROOT, CRATE, "target", t, "release/bramble")),
	]);
}

function buildMacos(): void {
	if (process.platform !== "darwin") fail("--macos builds on a Mac.");
	if (ROOT === CANONICAL_MACOS_CLI) {
		buildMacosHere();
		return;
	}
	// Sources and node_modules only: nothing secret is needed to compile, and none should sit in
	// /tmp. The target dir there is left alone (rsync keeps excluded files), so rebuilds are quick.
	run("rsync", [
		"-a",
		"--delete",
		...[".git", ".claude", "dist-*", ".env*", "*.age", "*.p8", "*.p12", "*.provisionprofile"]
			.concat(["target", "fastlane"])
			.flatMap((p) => ["--exclude", p]),
		`${ROOT}/`,
		`${CANONICAL_MACOS_CLI}/`,
	]);
	console.log(`compiling at ${CANONICAL_MACOS_CLI}, so the binary doesn't depend on this checkout`);
	run(process.execPath, [join(CANONICAL_MACOS_CLI, "scripts/build-cli.ts"), "--macos"], {
		cwd: CANONICAL_MACOS_CLI,
	});
	const out = join(OUT, "macos-universal");
	rmSync(out, { recursive: true, force: true });
	mkdirSync(out, { recursive: true });
	cpSync(join(CANONICAL_MACOS_CLI, "dist-cli/macos-universal/bramble"), join(out, "bramble"));
	chmodSync(join(out, "bramble"), 0o755);
}

if (argv.includes("--macos")) buildMacos();
if (argv.includes("--linux")) {
	const issue = dockerProblem();
	if (issue) fail(issue);
	const asked = LINUX_ARCHES.filter((a) => argv.includes(`--${a}`));
	for (const arch of asked.length ? asked : LINUX_ARCHES) buildLinux(arch);
}
if (!argv.includes("--macos") && !argv.includes("--linux")) {
	fail("Usage: node scripts/build-cli.ts --linux [--amd64|--arm64] | --macos");
}
for (const dir of ["macos-universal", ...LINUX_ARCHES.map((a) => `linux-${a}`)]) {
	const bin = join(OUT, dir, "bramble");
	if (existsSync(bin)) console.log(`  ${bin}`);
}
