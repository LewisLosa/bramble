import type { Plugin } from "vite";

/** Babel-based Lingui macro transform for vite builds and vitest. */
export function linguiMacroPlugin(options?: { include?: RegExp }): Plugin;
