// node --test scripts/deployment-targets.test.ts
//
// The Rust core linked into the iOS app and the macOS AutoFill extension is built for the oldest OS
// each supports (build-crypto-ffi.sh). This keeps those versions equal to the ones the apps declare.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

function one(values: string[], what: string): string {
	const distinct = [...new Set(values)];
	assert.equal(distinct.length, 1, `${what}: expected one value, found ${distinct.join(", ")}`);
	return distinct[0];
}

const script = read("scripts/build-crypto-ffi.sh");
const scriptValue = (name: string) =>
	one(
		[...script.matchAll(new RegExp(`^${name}="([\\d.]+)"$`, "gm"))].map((m) => m[1]),
		name,
	);

describe("build-crypto-ffi.sh deployment targets", () => {
	it("builds for the iOS version the app declares", () => {
		const project = read("clients/mobile/ios/App/App.xcodeproj/project.pbxproj");
		const declared = one(
			[...project.matchAll(/IPHONEOS_DEPLOYMENT_TARGET = ([\d.]+);/g)].map((m) => m[1]),
			"App.xcodeproj",
		);
		assert.equal(scriptValue("ios_min"), declared);
		const spm = read("clients/mobile/ios/App/CapApp-SPM/Package.swift").match(/\.iOS\(\.v(\d+)\)/);
		assert.equal(scriptValue("ios_min"), `${spm?.[1]}.0`);
	});

	it("builds for the macOS version the AutoFill extension declares", () => {
		const appex = read("clients/desktop/scripts/build-appex.mjs").match(/DEPLOYMENT = "([\d.]+)"/);
		assert.equal(scriptValue("macos_min"), appex?.[1]);
		const plist = read("clients/desktop/macos/BrambleAutoFill/Info.plist").match(
			/<key>LSMinimumSystemVersion<\/key>\s*<string>([\d.]+)<\/string>/,
		);
		assert.equal(scriptValue("macos_min"), plist?.[1]);
	});

	it("passes them to every Apple cargo build", () => {
		const builds = script.split("\n").filter((line) => /cargo build .*--target "\$t"/.test(line));
		assert.equal(builds.length, 2);
		const env = script.match(/IPHONEOS_DEPLOYMENT_TARGET="\$ios_min" \\\n\s+cargo build/g);
		assert.equal(env?.length, 1);
		assert.match(script, /MACOSX_DEPLOYMENT_TARGET="\$macos_min" \\\n\s+cargo build/);
	});
});
