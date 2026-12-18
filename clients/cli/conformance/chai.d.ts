// chai ships no types of its own; the shim needs only these two.
declare module "chai" {
	export function use(plugin: unknown): void;
	export const expect: unknown;
}
