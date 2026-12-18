// The repo's own Node relay (services/nostr-relay/node), on a port of its own, for tests that need
// a real WebSocket server: the web layer's WebSocket, and two sync hosts meeting.

import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

const RELAY = fileURLToPath(
	new URL("../../../../services/nostr-relay/node/relay.mjs", import.meta.url),
);

async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.unref();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
	});
}

export interface TestRelay {
	url: string;
	stop(): Promise<void>;
}

export async function startRelay(): Promise<TestRelay> {
	const port = await freePort();
	const child: ChildProcess = spawn(process.execPath, [RELAY], {
		env: { ...process.env, PORT: String(port) },
		stdio: ["ignore", "pipe", "pipe"],
	});
	const url = `ws://127.0.0.1:${port}`;
	const deadline = Date.now() + 10_000;
	for (;;) {
		try {
			const res = await fetch(`http://127.0.0.1:${port}/stats`);
			if (res.ok) break;
		} catch {}
		if (Date.now() > deadline || child.exitCode !== null) {
			child.kill();
			throw new Error(`the test relay didn't start on ${port}`);
		}
		await new Promise((r) => setTimeout(r, 50));
	}
	return {
		url,
		stop: () =>
			new Promise((resolve) => {
				if (child.exitCode !== null) return resolve();
				child.once("exit", () => resolve());
				child.kill();
			}),
	};
}
