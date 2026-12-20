#!/usr/bin/env node
// The command-line app's release packages, made from a binary scripts/build-cli.ts built: a
// tarball for every platform, and on Linux a .deb and an .rpm named bramble-cli. The same binary gives the
// same packages to the byte on any host (docs/reproducible-builds.md): every time in them is
// SOURCE_DATE_EPOCH, the commit's time, root owns every file, and nothing follows a directory's
// order on disk.
//
//   node scripts/cli-packages.ts <bramble> --os linux --arch amd64|arm64 --out <dir>
//   node scripts/cli-packages.ts <bramble> --os macos --arch universal --out <dir>
//
// It runs the binary for its shell completions, so it runs where the binary does: the Linux
// container for Linux, a Mac for macOS (after signing, so the tarball carries the signed binary).

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { packDeb } from "./deb-reproducible.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface TarEntry {
	path: string;
	/** Absent for a directory. */
	data?: Buffer;
	mode: number;
}

const octal = (n: number, width: number) => `${n.toString(8).padStart(width - 1, "0")}\0`;

/** One POSIX ustar archive, entries in the order given, every time `epoch`, root owning all. */
export function ustar(entries: TarEntry[], epoch: number): Buffer {
	const blocks: Buffer[] = [];
	for (const e of entries) {
		const name = e.data ? e.path : `${e.path.replace(/\/$/, "")}/`;
		if (Buffer.byteLength(name) > 100) throw new Error(`${name}: longer than a tar name holds`);
		const header = Buffer.alloc(512);
		header.write(name, 0);
		header.write(octal(e.mode, 8), 100);
		header.write(octal(0, 8), 108);
		header.write(octal(0, 8), 116);
		header.write(octal(e.data?.length ?? 0, 12), 124);
		header.write(octal(epoch, 12), 136);
		header.write("        ", 148);
		header.write(e.data ? "0" : "5", 156);
		header.write("ustar\0", 257);
		header.write("00", 263);
		header.write("root", 265);
		header.write("root", 297);
		const sum = header.reduce((a, b) => a + b, 0);
		header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
		blocks.push(header);
		if (e.data) {
			blocks.push(e.data);
			const pad = (512 - (e.data.length % 512)) % 512;
			if (pad) blocks.push(Buffer.alloc(pad));
		}
	}
	blocks.push(Buffer.alloc(1024));
	const body = Buffer.concat(blocks);
	// To a whole 10 KiB record, as tar itself writes.
	const pad = (10240 - (body.length % 10240)) % 10240;
	return Buffer.concat([body, Buffer.alloc(pad)]);
}

/** gzip with no name and no time in its header, and the same operating system byte from any
 * host: zlib writes the one it was built for, which differs between macOS and Linux. */
export function gzip(data: Buffer): Buffer {
	const out = gzipSync(data, { level: 9 });
	out[9] = 3; // Unix
	return out;
}

/** The binary's completion scripts, from the binary itself, so they never drift from its commands. */
function completions(bin: string): { bash: Buffer; zsh: Buffer; fish: Buffer } {
	const of = (shell: string) =>
		execFileSync(bin, ["completions", shell], { stdio: ["ignore", "pipe", "ignore"] });
	return { bash: of("bash"), zsh: of("zsh"), fish: of("fish") };
}

/** The version releases carry, from the crate (release.ts bumps it there). */
export function cliVersion(): string {
	const toml = readFileSync(join(ROOT, "clients/cli/src-rust/Cargo.toml"), "utf8");
	const version = toml.match(/^version = "([^"]+)"/m)?.[1];
	if (!version) throw new Error("no version in clients/cli/src-rust/Cargo.toml");
	return version;
}

/** RPM's names for the two architectures. */
const RPM_ARCH: Record<string, string> = { amd64: "x86_64", arm64: "aarch64" };

/** The release's file names for one platform; verify-release.ts looks for the same ones. */
export function packageNames(version: string, os: string, arch: string) {
	return {
		tarball: `bramble-cli_${version}_${os}_${arch}.tar.gz`,
		...(os === "linux" && {
			deb: `bramble-cli_${version}_${arch}.deb`,
			rpm: `bramble-cli-${version}-1.${RPM_ARCH[arch]}.rpm`,
		}),
	};
}

/** The tarball: a folder named for the release, with the binary, the licence and completions. */
export function tarball(bin: string, version: string, os: string, arch: string, epoch: number) {
	const top = `bramble-cli-${version}`;
	const shells = completions(bin);
	const entries: TarEntry[] = [
		{ path: top, mode: 0o755 },
		{ path: `${top}/LICENSE`, data: readFileSync(join(ROOT, "LICENSE")), mode: 0o644 },
		{ path: `${top}/bramble`, data: readFileSync(bin), mode: 0o755 },
		{ path: `${top}/completions`, mode: 0o755 },
		{ path: `${top}/completions/_bramble`, data: shells.zsh, mode: 0o644 },
		{ path: `${top}/completions/bramble.bash`, data: shells.bash, mode: 0o644 },
		{ path: `${top}/completions/bramble.fish`, data: shells.fish, mode: 0o644 },
	];
	return { name: packageNames(version, os, arch).tarball, data: gzip(ustar(entries, epoch)) };
}

const DEB_COPYRIGHT = `Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/
Upstream-Name: bramble-cli
Upstream-Contact: Bramble <support@bramble.sh>
Source: https://github.com/bramble-sh/bramble

Files: *
Copyright: Webvana Inc.
License: GPL-3.0-only
 On Debian systems, the full text of the GNU General Public License version 3 can be found in
 /usr/share/common-licenses/GPL-3.
`;

/** The .deb's control file. Installed-Size is a placeholder that packDeb fills in. */
export function debControl(version: string, arch: string): string {
	return [
		"Package: bramble-cli",
		`Version: ${version}`,
		`Architecture: ${arch}`,
		"Maintainer: Bramble <support@bramble.sh>",
		"Installed-Size: 0",
		"Depends: libc6 (>= 2.34), libgcc-s1",
		"Section: utils",
		"Priority: optional",
		"Homepage: https://bramble.sh",
		"Description: Bramble password manager, on the command line",
		" Your Bramble vaults in a terminal and in scripts: read a password or a 2FA code,",
		" add and edit entries, import and export, and sync with your other devices.",
		"",
	].join("\n");
}

/** The .deb: the binary in /usr/bin, completions where Debian's shells look for them. */
export function deb(bin: string, version: string, arch: string, epoch: number) {
	const scratch = mkdtempSync(join(tmpdir(), "bramble-cli-deb-"));
	try {
		const root = join(scratch, "root");
		const shells = completions(bin);
		const files: [string, Buffer, number][] = [
			["usr/bin/bramble", readFileSync(bin), 0o755],
			["usr/share/bash-completion/completions/bramble", shells.bash, 0o644],
			["usr/share/zsh/vendor-completions/_bramble", shells.zsh, 0o644],
			["usr/share/fish/vendor_completions.d/bramble.fish", shells.fish, 0o644],
			["usr/share/doc/bramble-cli/copyright", Buffer.from(DEB_COPYRIGHT), 0o644],
		];
		for (const [path, data, mode] of files) {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), data, { mode });
		}
		mkdirSync(join(root, "DEBIAN"), { mode: 0o755 });
		writeFileSync(join(root, "DEBIAN/control"), debControl(version, arch));
		writeFileSync(
			join(root, "DEBIAN/md5sums"),
			files
				.map(([path, data]) => `${createHash("md5").update(data).digest("hex")}  ${path}\n`)
				.join(""),
		);
		const name = `${packageNames(version, "linux", arch).deb}`;
		packDeb(root, join(scratch, name), epoch);
		return { name, data: readFileSync(join(scratch, name)) };
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/** The .rpm's spec: the files placed as Fedora and openSUSE place them. Requires come from the
 * binary itself (rpmbuild reads its ELF), so they name the glibc symbols it asks for. */
export function rpmSpec(version: string): string {
	return `Name: bramble-cli
Version: ${version}
Release: 1
Summary: Bramble password manager, on the command line
License: GPL-3.0-only
URL: https://bramble.sh

%description
Your Bramble vaults in a terminal and in scripts: read a password or a 2FA code, add and edit
entries, import and export, and sync with your other devices.

%install
install -Dm0755 %{_sourcedir}/bramble %{buildroot}/usr/bin/bramble
install -Dm0644 %{_sourcedir}/bramble.bash %{buildroot}/usr/share/bash-completion/completions/bramble
install -Dm0644 %{_sourcedir}/_bramble %{buildroot}/usr/share/zsh/site-functions/_bramble
install -Dm0644 %{_sourcedir}/bramble.fish %{buildroot}/usr/share/fish/vendor_completions.d/bramble.fish
install -Dm0644 %{_sourcedir}/LICENSE %{buildroot}/usr/share/licenses/bramble-cli/LICENSE

%files
/usr/bin/bramble
/usr/share/bash-completion/completions/bramble
/usr/share/zsh/site-functions/_bramble
/usr/share/fish/vendor_completions.d/bramble.fish
%license /usr/share/licenses/bramble-cli/LICENSE
`;
}

/**
 * The .rpm, unsigned (CI signs it with the repository's key, as the desktop's). rpmbuild takes
 * every time from SOURCE_DATE_EPOCH and the host's name from here, and changes nothing it packs:
 * no stripping, no debug package, no build-id links.
 */
export function rpm(bin: string, version: string, arch: string, epoch: number) {
	const target = RPM_ARCH[arch];
	if (!target) throw new Error(`no RPM architecture for ${arch}`);
	const top = mkdtempSync(join(tmpdir(), "bramble-cli-rpm-"));
	try {
		const shells = completions(bin);
		const sources = join(top, "SOURCES");
		mkdirSync(sources, { recursive: true });
		writeFileSync(join(sources, "bramble"), readFileSync(bin), { mode: 0o755 });
		writeFileSync(join(sources, "bramble.bash"), shells.bash);
		writeFileSync(join(sources, "_bramble"), shells.zsh);
		writeFileSync(join(sources, "bramble.fish"), shells.fish);
		writeFileSync(join(sources, "LICENSE"), readFileSync(join(ROOT, "LICENSE")));
		const spec = join(top, "bramble-cli.spec");
		writeFileSync(spec, rpmSpec(version));
		const define = (name: string, value: string) => ["--define", `${name} ${value}`];
		execFileSync(
			"rpmbuild",
			[
				"-bb",
				"--target",
				target,
				...define("_topdir", top),
				...define("_buildhost", "reproducible"),
				...define("use_source_date_epoch_as_buildtime", "1"),
				...define("clamp_mtime_to_source_date_epoch", "1"),
				...define("_binary_payload", "w9.gzdio"),
				...define("__os_install_post", "%{nil}"),
				...define("debug_package", "%{nil}"),
				...define("_build_id_links", "none"),
				spec,
			],
			{
				env: { ...process.env, SOURCE_DATE_EPOCH: String(epoch) },
				stdio: ["ignore", "ignore", "inherit"],
			},
		);
		const name = `${packageNames(version, "linux", arch).rpm}`;
		return { name, data: readFileSync(join(top, "RPMS", target, name)) };
	} finally {
		rmSync(top, { recursive: true, force: true });
	}
}

function main(argv: string[]): void {
	const flag = (name: string) => {
		const at = argv.indexOf(`--${name}`);
		const value = at === -1 ? undefined : argv[at + 1];
		if (!value) throw new Error(`--${name} is missing`);
		return value;
	};
	const bin = resolve(argv[0] ?? "");
	const os = flag("os");
	const arch = flag("arch");
	const out = resolve(flag("out"));
	const epoch = Number(process.env.SOURCE_DATE_EPOCH);
	if (!Number.isInteger(epoch)) throw new Error("SOURCE_DATE_EPOCH, the commit's time, is missing");
	const version = cliVersion();
	mkdirSync(out, { recursive: true });
	const made = [tarball(bin, version, os, arch, epoch)];
	if (os === "linux") made.push(deb(bin, version, arch, epoch), rpm(bin, version, arch, epoch));
	for (const { name, data } of made) {
		writeFileSync(join(out, name), data);
		console.log(`  ${join(out, name)}`);
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main(process.argv.slice(2));
}
