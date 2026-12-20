// The Debian image Linux releases build in (clients/desktop/docker/linux-build.Dockerfile): the
// desktop app's packages (build-linux.ts) and the command-line app's (build-cli.ts), whose image
// only adds rpmbuild on top. One base, so one Debian snapshot to bump and one glibc floor for both.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname } from "node:path";

/** Debian's names for the two architectures, which are also Docker's. */
export const LINUX_ARCHES = ["amd64", "arm64"] as const;
export type LinuxArch = (typeof LINUX_ARCHES)[number];

const IMAGE = "bramble-linux-build";
const DOCKERFILE = "clients/desktop/docker/linux-build.Dockerfile";

/**
 * Build the image for one architecture (from Docker's cache when nothing changed), and return its
 * tag and a hash of its layers.
 *
 * Tagged per architecture so the two do not overwrite each other, and --platform on both the
 * build and the run: off the host's own architecture this is emulated, which is slow but is the
 * difference between a release that covers Linux and one that covers a third of it.
 *
 * The layers, not the image's id: `docker build` stamps a fresh id on every run even when every
 * layer was cached, so keying a build cache on the id would wipe it each time and recompile the
 * world. Layer digests are the filesystem the build actually runs on, and only move when it does.
 */
export function linuxBuildImage(root: string, arch: LinuxArch): { tag: string; layers: string } {
	return image(root, arch, `${IMAGE}:${arch}`, DOCKERFILE, []);
}

/** The command-line app's: the one above, plus rpmbuild (clients/cli/docker/linux-build.Dockerfile). */
export function cliLinuxBuildImage(root: string, arch: LinuxArch): { tag: string; layers: string } {
	const base = linuxBuildImage(root, arch);
	return image(
		root,
		arch,
		`bramble-cli-linux-build:${arch}`,
		"clients/cli/docker/linux-build.Dockerfile",
		["--build-arg", `BASE=${base.tag}`],
	);
}

function image(root: string, arch: LinuxArch, tag: string, dockerfile: string, args: string[]) {
	execFileSync(
		"docker",
		[
			"build",
			"--platform",
			`linux/${arch}`,
			"-f",
			dockerfile,
			...args,
			"-t",
			tag,
			dirname(dockerfile),
		],
		{ stdio: "inherit", cwd: root },
	);
	const layers = execFileSync(
		"docker",
		["image", "inspect", "--format", "{{json .RootFS.Layers}}", tag],
		{ encoding: "utf8" },
	).trim();
	return { tag, layers: createHash("sha256").update(layers).digest("hex") };
}
