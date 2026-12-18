import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import { linguiMacroPlugin } from "../../scripts/vite-lingui.mjs";

// The TypeScript half of `bramble`, with core, as one classic script the Rust binary embeds and
// runs in QuickJS (src-rust/build.rs). See docs/cli.md, "The runtime".

/** Images core imports for the UI (entry icons) mean nothing in a terminal; they bundle as "". */
export function noImages(): Plugin {
	return {
		name: "bramble-cli-no-images",
		enforce: "pre",
		load(id) {
			if (/\.(webp|png|svg|jpe?g)(\?.*)?$/.test(id)) return "export default '';";
		},
	};
}

export const alias = { "@core": resolve(import.meta.dirname, "../../packages/core/src") };

/** Core's .tsx, as everywhere, and the CLI's own .ts: its messages are Lingui `msg` descriptors. */
export const lingui = linguiMacroPlugin({
	include: /(\.tsx|[\\/]clients[\\/]cli[\\/]src[\\/].*\.ts)$/,
});

export default defineConfig({
	plugins: [lingui, noImages()],
	resolve: { alias },
	define: { "process.env.NODE_ENV": JSON.stringify("production") },
	build: {
		outDir: "dist",
		emptyOutDir: false,
		// QuickJS-NG runs ES2023 as it is; nothing needs lowering.
		target: "es2022",
		// Kept readable: stack traces from a user's terminal should point at real names.
		minify: false,
		lib: {
			entry: resolve(import.meta.dirname, "src/main.ts"),
			formats: ["iife"],
			name: "brambleCli",
			fileName: () => "bramble-cli.js",
		},
	},
});
