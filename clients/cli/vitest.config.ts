import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config";

// Merged so tests get the same `@core` alias and Lingui transform as the bundle. The timeout covers
// the first test in a file pulling the module graph through vite, which CI runs several times slower.
export default mergeConfig(
	viteConfig,
	defineConfig({
		test: {
			include: ["src/**/*.test.ts"],
			testTimeout: 20_000,
			hookTimeout: 20_000,
		},
	}),
);
