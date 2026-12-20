// node --test scripts/cli-packages.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import { debControl, gzip, packageNames, type TarEntry, ustar } from "./cli-packages.ts";

const EPOCH = 1_797_000_000;
const ENTRIES: TarEntry[] = [
	{ path: "bramble-cli-1.2.3", mode: 0o755 },
	{ path: "bramble-cli-1.2.3/bramble", data: Buffer.from("#!/bin/sh\necho hi\n"), mode: 0o755 },
	{ path: "bramble-cli-1.2.3/LICENSE", data: Buffer.alloc(1300, "x"), mode: 0o644 },
];

describe("ustar", () => {
	it("is read back by the system's tar, names, modes, owners and times as written", () => {
		const dir = mkdtempSync(join(tmpdir(), "cli-packages-test-"));
		try {
			const file = join(dir, "t.tar.gz");
			writeFileSync(file, gzip(ustar(ENTRIES, EPOCH)));
			const listing = execFileSync("tar", ["-tvzf", file, "--numeric-owner"], {
				encoding: "utf8",
				env: { ...process.env, TZ: "UTC" },
			});
			const lines = listing.trim().split("\n");
			assert.equal(lines.length, 3);
			// GNU tar lists "0/0  size date", bsdtar "links 0 0  size date": owner root either way.
			const line = (mode: string, size: number, name: string) =>
				new RegExp(
					`^${mode}\\s+(?:\\d+\\s+)?0[/\\s]+0\\s+${size}\\s.*14:40 bramble-cli-1\\.2\\.3/${name}$`,
				);
			assert.match(lines[0] ?? "", line("drwxr-xr-x", 0, ""));
			assert.match(lines[1] ?? "", line("-rwxr-xr-x", 18, "bramble"));
			assert.match(lines[2] ?? "", line("-rw-r--r--", 1300, "LICENSE"));
			const out = join(dir, "x");
			execFileSync("mkdir", [out]);
			execFileSync("tar", ["-xzf", file, "-C", out]);
			const text = execFileSync("cat", [join(out, "bramble-cli-1.2.3/bramble")], {
				encoding: "utf8",
			});
			assert.equal(text, "#!/bin/sh\necho hi\n");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("is the same bytes every time, padded to whole records", () => {
		const a = ustar(ENTRIES, EPOCH);
		assert.deepEqual(a, ustar(ENTRIES, EPOCH));
		assert.equal(a.length % 10240, 0);
		assert.notDeepEqual(a, ustar(ENTRIES, EPOCH + 1));
	});

	it("refuses a name too long for the header rather than cutting it", () => {
		assert.throws(() => ustar([{ path: "x".repeat(101), data: Buffer.alloc(0), mode: 0o644 }], 0));
	});
});

describe("gzip", () => {
	it("carries no time and says Unix, whatever host made it", () => {
		const out = gzip(Buffer.from("hello"));
		assert.deepEqual([...out.subarray(4, 8)], [0, 0, 0, 0]);
		assert.equal(out[9], 3);
		assert.equal(gunzipSync(out).toString(), "hello");
	});
});

describe("debControl", () => {
	it("names the package bramble-cli, with the glibc floor the build holds it to", () => {
		const control = debControl("1.2.3", "arm64");
		assert.match(control, /^Package: bramble-cli$/m);
		assert.match(control, /^Version: 1\.2\.3$/m);
		assert.match(control, /^Architecture: arm64$/m);
		assert.match(control, /^Depends: libc6 \(>= 2\.34\)/m);
		assert.match(control, /^Installed-Size: \d+$/m);
	});
});

describe("packageNames", () => {
	it("names each platform's files as Debian, RPM and the tarballs expect", () => {
		assert.deepEqual(packageNames("1.2.3", "linux", "amd64"), {
			tarball: "bramble-cli_1.2.3_linux_amd64.tar.gz",
			deb: "bramble-cli_1.2.3_amd64.deb",
			rpm: "bramble-cli-1.2.3-1.x86_64.rpm",
		});
		assert.equal(packageNames("1.2.3", "linux", "arm64").rpm, "bramble-cli-1.2.3-1.aarch64.rpm");
		assert.deepEqual(packageNames("1.2.3", "macos", "universal"), {
			tarball: "bramble-cli_1.2.3_macos_universal.tar.gz",
		});
	});
});
