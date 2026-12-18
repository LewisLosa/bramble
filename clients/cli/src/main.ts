// The TypeScript half of `bramble`, run by QuickJS inside the Rust binary. The web layer comes
// first, so it exists before any core module's top-level code runs. See docs/cli.md.

import "./web/globals";
import { selftest } from "./selftest";

interface Request {
	command: string;
}

/** The Rust half calls this with a JSON request and prints the JSON it resolves to. */
async function handle(requestJson: string): Promise<string> {
	const request = JSON.parse(requestJson) as Request;
	switch (request.command) {
		case "selftest":
			return JSON.stringify(await selftest());
		default:
			throw new Error(`unknown request ${request.command}`);
	}
}

(globalThis as { __brambleHandle?: typeof handle }).__brambleHandle = handle;
