// `console`, written to the Rust half's log: standard error for a command, the agent's log file
// once there is one.

import { host } from "../host";

function format(value: unknown, seen = new WeakSet<object>()): string {
	if (typeof value === "string") return value;
	if (value instanceof Error)
		return value.stack ? `${value.message}\n${value.stack}` : String(value);
	if (typeof value !== "object" || value === null) return String(value);
	if (seen.has(value)) return "[Circular]";
	seen.add(value);
	try {
		return JSON.stringify(value, (_k, v) => {
			if (typeof v === "bigint") return `${v}n`;
			if (v instanceof Uint8Array) return `Uint8Array(${v.length})`;
			return v;
		});
	} catch {
		return Object.prototype.toString.call(value);
	}
}

function writer(level: string) {
	return (...args: unknown[]): void => host().log(level, args.map((a) => format(a)).join(" "));
}

export const cliConsole = {
	log: writer("info"),
	info: writer("info"),
	warn: writer("warn"),
	error: writer("error"),
	debug: writer("debug"),
	trace: writer("debug"),
};
