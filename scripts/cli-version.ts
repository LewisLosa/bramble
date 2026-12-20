// The command-line app's version, which its release bumps: the crate's own in Cargo.toml, and the
// crate's entry in its Cargo.lock, which cargo --locked refuses to build without.

export const CLI_CARGO = "clients/cli/src-rust/Cargo.toml";
export const CLI_LOCK = "clients/cli/src-rust/Cargo.lock";

const PACKAGE_VERSION = /^(\[package\][^[]*?^version = ")([^"]+)(")/m;
const LOCK_VERSION = /^(name = "bramble-cli"\nversion = ")([^"]+)(")/m;

/** The version in the crate's [package] table. */
export function readCliVersion(toml: string): string | undefined {
	return PACKAGE_VERSION.exec(toml)?.[2];
}

/** Both files at `version`, every other byte as it was. Throws if either has no place for it. */
export function withCliVersion(
	toml: string,
	lock: string,
	version: string,
): { toml: string; lock: string } {
	if (!PACKAGE_VERSION.test(toml)) throw new Error(`no [package] version in ${CLI_CARGO}`);
	if (!LOCK_VERSION.test(lock)) throw new Error(`no bramble-cli entry in ${CLI_LOCK}`);
	return {
		toml: toml.replace(PACKAGE_VERSION, `$1${version}$3`),
		lock: lock.replace(LOCK_VERSION, `$1${version}$3`),
	};
}
