// Enough of vitest to run test files inside the `bramble` binary (scripts/build-conformance.ts
// aliases "vitest" here). Assertions are vitest's own (`@vitest/expect` on chai), so `toEqual` and
// friends mean exactly what they mean under vitest; only the runner is small.

// First, as in src/main.ts: the tests run in the environment the binary gives core.
import "../src/web/globals";
import { JestAsymmetricMatchers, JestChaiExpect, JestExtend } from "@vitest/expect";
import * as chai from "chai";

chai.use(JestExtend);
chai.use(JestChaiExpect);
chai.use(JestAsymmetricMatchers);

export const expect = chai.expect as unknown as typeof import("vitest").expect;

type Fn = () => unknown;
interface Test {
	name: string;
	run: Fn;
	hooks: Fn[];
}

const tests: Test[] = [];
const path: string[] = [];
const scopes: { beforeAll: Fn[]; beforeEach: Fn[] }[] = [{ beforeAll: [], beforeEach: [] }];
let skipped = 0;

function title(template: string, value: unknown, index: number): string {
	const args = Array.isArray(value) ? value : [value];
	let i = 0;
	return template
		.replace(/%[sdifjo#%]/g, (m) => {
			if (m === "%%") return "%";
			if (m === "%#") return String(index);
			const v = args[i++];
			return m === "%j" || m === "%o" ? JSON.stringify(v) : String(v);
		})
		.replace(/\$(\w+)/g, (_, key: string) =>
			value && typeof value === "object"
				? String((value as Record<string, unknown>)[key])
				: `$${key}`,
		);
}

/** A beforeAll runs once however many tests in its scope ask for it. */
function once(f: Fn): Fn {
	let done: Promise<unknown> | undefined;
	return () => (done ??= Promise.resolve(f()));
}

function body(a: unknown, b: unknown): Fn {
	return (typeof a === "function" ? a : b) as Fn;
}

function register(name: string, a: unknown, b?: unknown): void {
	const hooks = scopes.flatMap((s) => [...s.beforeAll, ...s.beforeEach]);
	tests.push({ name: [...path, name].join(" > "), run: body(a, b), hooks });
}

function group(name: string, f: Fn): void {
	path.push(name);
	scopes.push({ beforeAll: [], beforeEach: [] });
	f();
	scopes.pop();
	path.pop();
}

function each(define: (name: string, f: Fn) => void) {
	return (cases: unknown[]) => (name: string, f: (...args: unknown[]) => unknown) => {
		for (const [i, c] of cases.entries()) {
			define(title(name, c, i), () => (Array.isArray(c) ? f(...c) : f(c)));
		}
	};
}

const skip = (): void => {
	skipped++;
};

export const it = Object.assign((name: string, a: unknown, b?: unknown) => register(name, a, b), {
	each: each((n, f) => register(n, f)),
	skip,
	todo: skip,
	only: (name: string, a: unknown, b?: unknown) => register(name, a, b),
});
export const test = it;
export const describe = Object.assign(group, {
	each: each(group),
	skip,
	only: group,
});

export function beforeAll(f: Fn): void {
	scopes[scopes.length - 1]?.beforeAll.push(once(f));
}
export function beforeEach(f: Fn): void {
	scopes[scopes.length - 1]?.beforeEach.push(f);
}
export function afterAll(): void {}
export function afterEach(): void {}
export const vi = {};

async function runConformance(): Promise<string> {
	const failures: { name: string; message: string }[] = [];
	for (const t of tests) {
		try {
			for (const hook of t.hooks) await hook();
			await t.run();
		} catch (e) {
			failures.push({ name: t.name, message: String((e as Error)?.message ?? e).slice(0, 400) });
		}
	}
	return JSON.stringify({ total: tests.length, skipped, failures });
}

(globalThis as { __runConformance?: typeof runConformance }).__runConformance = runConformance;
