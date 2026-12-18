// Builds each conformance test file into one classic script that src-rust/tests/conformance.rs
// runs inside the binary's own engine, with the real Rust primitives:
//  - core's sync and merge tests, which keep QuickJS merging exactly as every other app does;
//  - the web layer's tests, which under vitest run against Node's primitives instead.
// See docs/cli.md, "Testing".

import { readdirSync, rmSync } from "node:fs";
import { basename, resolve } from "node:path";
import { build } from "vite";
import { linguiMacroPlugin } from "../../../scripts/vite-lingui.mjs";
import { noImages } from "../vite.config.ts";

const here = resolve(import.meta.dirname, "..");
const core = resolve(here, "../../packages/core/src");
const out = resolve(here, "dist/conformance");

/** Core's tests of what every device must compute identically. Each must exist. */
export const CORE_SYNC_TESTS = [
	"causal",
	"combine",
	"combine.golden",
	"combine.property",
	"entries-payload",
	"hlc",
	"merge",
	"settings-merge",
	"two-device",
	"two-device.files",
	"vault-merge",
	"vault-merge.property",
];

const web = resolve(here, "src/web");
const files = [
	...CORE_SYNC_TESTS.map((name) => resolve(core, "sync", `${name}.test.ts`)),
	// websocket.test.ts needs a relay that Node starts; tests/network.rs runs the WebSocket inside
	// the engine against one instead.
	...readdirSync(web)
		.filter((f) => f.endsWith(".test.ts") && f !== "websocket.test.ts")
		.map((f) => resolve(web, f)),
];

rmSync(out, { recursive: true, force: true });
for (const file of files) {
	const name = (file.startsWith(core) ? "core-" : "cli-") + basename(file, ".test.ts");
	await build({
		configFile: false,
		logLevel: "warn",
		plugins: [linguiMacroPlugin(), noImages()],
		resolve: {
			alias: [
				{ find: "@core", replacement: core },
				{ find: /^vitest$/, replacement: resolve(here, "conformance/vitest-shim.ts") },
				{
					find: /^.*\/testing\/node-host$/,
					replacement: resolve(here, "conformance/real-host.ts"),
				},
			],
		},
		define: { "process.env.NODE_ENV": JSON.stringify("test") },
		build: {
			outDir: out,
			emptyOutDir: false,
			target: "es2022",
			minify: false,
			lib: { entry: file, formats: ["iife"], name: "conformance", fileName: () => `${name}.js` },
		},
	});
}
console.log(`built ${files.length} conformance bundles into ${out}`);
