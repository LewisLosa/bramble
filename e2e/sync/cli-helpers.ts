import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The command-line app (docs/cli.md), driven as a script drives it: each command a process of its
// own with --json, talking to the agent that keeps the vault open between them.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** CI's release build (`BRAMBLE_CLI_BIN`), else a local `cargo build` in clients/cli/src-rust. */
export const CLI =
	process.env.BRAMBLE_CLI_BIN ?? path.join(ROOT, "clients/cli/src-rust/target/debug/bramble");

export interface CliRun {
	code: number;
	json: Record<string, unknown>;
	/** What the agent said along the way (`say`), which the client prints on standard error. */
	stderr: string;
}

export type Cli = ReturnType<typeof cliRunner>;

/** The CLI with --json and the master password, in the environment given. */
export function cliRunner(env: NodeJS.ProcessEnv, password: string) {
	const argv = (args: string[]) => [...args, "--json", "--master-password", password];
	const parsed = (stdout: string) => JSON.parse(stdout.trim() || "{}") as Record<string, unknown>;
	const running = new Set<ChildProcess>();
	const run = (args: string[], input = ""): CliRun => {
		const out = spawnSync(CLI, argv(args), { env, input, encoding: "utf8", timeout: 60_000 });
		return { code: out.status ?? -1, json: parsed(out.stdout), stderr: out.stderr };
	};
	/** `run` without holding up this process: for a command that waits on another one here.
	 * `heard` gets everything said so far, each time more arrives. */
	const runAside = (args: string[], heard?: (stderr: string) => void): Promise<CliRun> =>
		new Promise((resolve, reject) => {
			const child = spawn(CLI, argv(args), { env, stdio: ["ignore", "pipe", "pipe"] });
			running.add(child);
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (chunk) => {
				stdout += chunk.toString("utf8");
			});
			child.stderr.on("data", (chunk) => {
				stderr += chunk.toString("utf8");
				heard?.(stderr);
			});
			child.on("error", reject);
			child.on("exit", (code) => {
				running.delete(child);
				resolve({ code: code ?? -1, json: parsed(stdout), stderr });
			});
		});
	return {
		env,
		run,
		runAside,
		/** End the commands still running, as closing their terminals would: one waiting on another
		 * device otherwise keeps the agent until its code expires. */
		stopRunning() {
			for (const child of running) child.kill();
		},
		ok(args: string[], input = ""): Record<string, unknown> {
			const r = run(args, input);
			if (r.code !== 0 || r.json.success !== true) {
				throw new Error(`bramble ${args.join(" ")}: ${JSON.stringify(r.json)}`);
			}
			return r.json;
		},
	};
}

/** The data folder's agent socket. */
export const agentSocket = (dataDir: string) => path.join(dataDir, "cli/agent.sock");

/** The symbols' digits in what the CLI printed ("Or the digits: 4821 0937 5562", in any language). */
export function sasDigits(said: string): string | undefined {
	return said.match(/\d{4} \d{4} \d{4}/)?.[0];
}

/**
 * `pair --invite`, spoken to the agent as a terminal does, since inviting needs one. `join` is
 * called with the code the CLI shows; `compare` answers "Do these match the other device?", given
 * what the CLI said just before it (the symbols and their digits).
 */
export async function inviteOverAgent<T>(
	cli: Cli,
	dataDir: string,
	{ relay, password }: { relay: string; password: string },
	join: (code: string) => Promise<T>,
	compare: (said: string) => Promise<boolean> = async () => true,
): Promise<{ added: unknown; joined: T }> {
	cli.ok(["status"]); // the agent, up
	const sock = createConnection(agentSocket(dataDir));
	sock.write(
		`${JSON.stringify({
			type: "request",
			command: "pair",
			args: { invite: true, relay },
			interactive: true,
			password,
		})}\n`,
	);
	let buffer = "";
	let said = "";
	let joining: Promise<T> | null = null;
	const done = await new Promise<Record<string, unknown>>((resolve, reject) => {
		sock.on("error", reject);
		sock.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			for (let at = buffer.indexOf("\n"); at !== -1; at = buffer.indexOf("\n")) {
				const message = JSON.parse(buffer.slice(0, at)) as Record<string, string>;
				buffer = buffer.slice(at + 1);
				if (message.type === "say") {
					said = message.line ?? "";
					const code = said
						.split("\n")
						.map((l) => l.trim())
						.find((l) => /^\d{4}-\d{4}-\d{4}-\d{4}/.test(l));
					if (code && !joining) {
						joining = join(code);
						joining.catch(reject);
					}
				} else if (message.type === "ask") {
					compare(said).then(
						(same) =>
							sock.write(`${JSON.stringify({ type: "answer", answer: same ? "y" : "n" })}\n`),
						reject,
					);
				} else if (message.type === "done" || message.type === "error") {
					resolve(message);
				}
			}
		});
	});
	sock.end();
	if (done.type !== "done") throw new Error(`the invite failed: ${JSON.stringify(done)}`);
	if (!joining) throw new Error("the invite showed no code");
	return { added: (done.data as { added?: unknown } | undefined)?.added, joined: await joining };
}
