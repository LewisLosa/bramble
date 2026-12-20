// node --test scripts/cli-version.test.ts

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { CLI_CARGO, CLI_LOCK, readCliVersion, withCliVersion } from "./cli-version.ts";

const TOML = `[package]
name = "bramble-cli"
version = "0.1.0"
edition = "2021"

[dependencies]
serde = { version = "1", features = ["derive"] }
`;
const LOCK = `[[package]]
name = "bitflags"
version = "2.9.0"

[[package]]
name = "bramble-cli"
version = "0.1.0"
dependencies = [
 "serde",
]
`;

describe("cli version", () => {
	it("reads the crate's own version, not a dependency's", () => {
		assert.equal(readCliVersion(TOML), "0.1.0");
	});

	it("bumps the crate and its lock entry and nothing else", () => {
		const { toml, lock } = withCliVersion(TOML, LOCK, "0.2.0");
		assert.equal(toml, TOML.replace('version = "0.1.0"', 'version = "0.2.0"'));
		assert.equal(
			lock,
			LOCK.replace('bramble-cli"\nversion = "0.1.0"', 'bramble-cli"\nversion = "0.2.0"'),
		);
		assert.match(toml, /serde = \{ version = "1"/);
		assert.match(lock, /name = "bitflags"\nversion = "2\.9\.0"/);
	});

	it("refuses files with no place for it", () => {
		assert.throws(() => withCliVersion("[dependencies]\n", LOCK, "1.0.0"));
		assert.throws(() => withCliVersion(TOML, '[[package]]\nname = "other"\n', "1.0.0"));
	});

	it("finds both in the real files", () => {
		const toml = readFileSync(CLI_CARGO, "utf8");
		const version = readCliVersion(toml);
		assert.ok(version);
		const bumped = withCliVersion(toml, readFileSync(CLI_LOCK, "utf8"), "9.9.9");
		assert.equal(readCliVersion(bumped.toml), "9.9.9");
		assert.match(bumped.lock, /name = "bramble-cli"\nversion = "9\.9\.9"/);
	});
});
