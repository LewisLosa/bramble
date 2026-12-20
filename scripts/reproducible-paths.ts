// Paths the compiler would bake into a binary, mapped to fixed placeholders, so its bytes do not
// depend on where the repository or the cargo registry is (docs/reproducible-builds.md). Rust by
// scripts/rustflags-reproducible.sh, as the WASM and Android builds do; C by -ffile-prefix-map,
// for the dependencies that compile some. The desktop and the command-line app both build this way.

import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

export function reproduciblePaths(root: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const rust = execFileSync("bash", [join(root, "scripts/rustflags-reproducible.sh")], {
		cwd: root,
		encoding: "utf8",
		env,
	}).trim();
	const cargoHome = env.CARGO_HOME ?? join(homedir(), ".cargo");
	const c = `-ffile-prefix-map=${root}=/bramble -ffile-prefix-map=${cargoHome}=/cargo`;
	const join2 = (a: string | undefined, b: string) => (a ? `${a} ${b}` : b);
	return {
		...env,
		RUSTFLAGS: join2(env.RUSTFLAGS, rust),
		CFLAGS: join2(env.CFLAGS, c),
		CXXFLAGS: join2(env.CXXFLAGS, c),
	};
}
