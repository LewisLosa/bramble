// pair, sync, devices: this device in a vault's sync group. See docs/cli.md, "Pairing" and "Sync".

import type { SyncEvent } from "@core/adapters/shell";
import { SYNC_LAST_SYNCED_KEY } from "@core/sync";
import { givenDeviceName } from "@core/sync/device-names";
import { activeDevices } from "@core/sync/roster";
import { SAS_EMOJI } from "@core/sync/sas-emoji";
import { parseShortCode } from "@core/sync/short-code";
import { syncKeyFor } from "@core/sync/sync-keys";
import { isRelayUrl, relayOrDefault } from "@core/sync/transport/relay-url";
import { z } from "@core/zod";
import { WrongPasswordError } from "../session/session";
import { addVaultRecord } from "../session/vaults";
import type { CliSync } from "../sync/host";
import { type Context, masterPassword, openVault, type Result } from "./context";
import { askFor } from "./pick";

/** How often a wait on the network checks the terminal that started it is still there. */
const HEARTBEAT_MS = 2_000;

function syncOf(ctx: Context): CliSync {
	if (!ctx.sync) throw new Error("Sync isn't available here.");
	return ctx.sync;
}

/** In the desktop app's folder the app syncs, with keys in the OS credential store. */
async function notInDesktopFolder(ctx: Context): Promise<void> {
	if ((await ctx.where?.())?.sharedWithDesktop) {
		throw new Error(
			"These are the desktop app's vaults, and the app does their syncing: pair and sync this device there.",
		);
	}
}

/** The bus's events from now on, one at a time. */
function eventsFrom(sync: CliSync) {
	const queued: SyncEvent[] = [];
	let wake: (() => void) | null = null;
	const stop = sync.bus.onSyncEvent((event) => {
		queued.push(event);
		wake?.();
	});
	return {
		/** The next event, or null after `ms` with none. */
		async next(ms: number): Promise<SyncEvent | null> {
			if (queued.length === 0) {
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, ms);
					wake = () => {
						clearTimeout(timer);
						resolve();
					};
				});
				wake = null;
			}
			return queued.shift() ?? null;
		},
		/** Takes out a queued event of this kind, saying whether there was one. */
		took(kind: SyncEvent["kind"]): boolean {
			const at = queued.findIndex((e) => e.kind === kind);
			if (at >= 0) queued.splice(at, 1);
			return at >= 0;
		},
		stop,
	};
}

/** The next event, checking every few seconds that the terminal is still there. */
async function nextEvent(ctx: Context, events: ReturnType<typeof eventsFrom>): Promise<SyncEvent> {
	for (;;) {
		const event = await events.next(HEARTBEAT_MS);
		if (event) return event;
		if (!(await ctx.ui.alive())) throw new Error("Stopped: the terminal closed.");
	}
}

/** `work`, ended by `onGone` when the terminal that started it closes. */
async function whileThere<T>(ctx: Context, work: Promise<T>, onGone: () => void): Promise<T> {
	let done = false;
	void (async () => {
		while (!done) {
			await new Promise((r) => setTimeout(r, HEARTBEAT_MS));
			if (!done && !(await ctx.ui.alive())) return onGone();
		}
	})();
	try {
		return await work;
	} finally {
		done = true;
	}
}

/** The symbols both screens show, and the same bits as digits for a screen without the symbols. */
function sasLines(digits: string, emoji: number[]): string[] {
	return [`  ${emoji.map((i) => SAS_EMOJI[i] ?? "?").join("  ")}`, `  Or the digits: ${digits}`];
}

export const pairArgs = z.object({
	code: z.string().optional(),
	invite: z.boolean().optional(),
	relay: z.string().optional(),
	deviceName: z.string().optional(),
	name: z.string().optional(),
});

export async function pair(ctx: Context, args: z.infer<typeof pairArgs>): Promise<Result> {
	await notInDesktopFolder(ctx);
	return args.invite ? invite(ctx, args) : join(ctx, args);
}

function relayFrom(given: string): string {
	const relay = given.includes("://") ? given : `wss://${given}`;
	if (!isRelayUrl(relay)) throw new Error(`"${given}" isn't a relay address.`);
	return relay;
}

/** This device joins a vault another device has, by the code that device shows. */
async function join(ctx: Context, args: z.infer<typeof pairArgs>): Promise<Result> {
	const sync = syncOf(ctx);
	const typed =
		args.code?.trim() ||
		(await askFor(ctx, "Code from your other device:", "Name the code: `bramble pair <code>`."));
	const short = parseShortCode(
		args.relay && !typed.includes("@") ? `${typed} @ ${args.relay}` : typed,
	);
	let code = typed;
	if (short) {
		await ctx.ui.say("Connecting to your other device...");
		code = await whileThere(ctx, sync.enrollment.claimShortCode(short), () => {});
	}
	const password = await masterPassword(ctx, "Master password of the vault you're joining:");

	const id = await addVaultRecord(ctx.storage, args.name?.trim() ?? "");
	const vault = await ctx.session.summary(id);
	const enrollment = sync.enrollmentFor(vault, { deviceName: args.deviceName });
	const shown = sync.bus.onSyncEvent((event) => {
		if (event.kind !== "sas" || !event.sas || !event.sasEmoji) return;
		void ctx.ui
			.say(
				[
					"Check that your other device shows these, then approve there:",
					"",
					...sasLines(event.sas, event.sasEmoji),
					"",
					"Waiting for approval...",
				].join("\n"),
			)
			.catch(() => {});
	});
	try {
		await whileThere(ctx, enrollment.joinGroup(code, { kind: "password", password }), () =>
			sync.bus.emit({ kind: "join-error", message: "Stopped: the terminal closed." }),
		);
	} catch (e) {
		// The vault made to join into holds nothing yet.
		await ctx.session.remove(vault).catch(() => {});
		throw e;
	} finally {
		shown();
	}
	const joined = await ctx.session.summary(id);
	return {
		data: { vault: joined },
		text: `Paired. ${joined.name} is on this device, unlocked, and syncing while it stays unlocked.`,
	};
}

/** Another device joins the open vault: this one shows the code, then the symbols to compare. */
async function invite(ctx: Context, args: z.infer<typeof pairArgs>): Promise<Result> {
	const sync = syncOf(ctx);
	// No flag skips the comparison: it is what stops a relay in the middle.
	if (!ctx.ui.interactive) {
		throw new Error(
			"Adding a device needs a terminal, to compare the symbols both devices show. Run `bramble pair --invite` in one.",
		);
	}
	const vault = await openVault(ctx);
	const password = await masterPassword(ctx, `Master password for ${vault.name}, to add a device:`);
	if (!(await ctx.session.checkPassword(password))) throw new WrongPasswordError();
	const relay = args.relay
		? relayFrom(args.relay)
		: relayOrDefault(await ctx.storage.getMeta<string>("sync.relay"));

	const enrollment = sync.enrollmentFor(vault);
	const events = eventsFrom(sync);
	try {
		const { code, shortCode } = await enrollment.inviteDevice(relay, undefined, password);
		// Its room opens before the invite returns, so a short code that couldn't is already queued.
		const short = shortCode && !events.took("short-code-ended") ? shortCode : null;
		await ctx.ui.say(
			[
				shortCode && !short
					? "The relay couldn't take a short code. On your other device, choose to join a vault you have, and enter:"
					: "On your other device, choose to join a vault you have, and enter:",
				"",
				`  ${short ?? code}`,
				"",
				"Waiting for the device...",
			].join("\n"),
		);
		let label = "the device";
		for (;;) {
			const event = await nextEvent(ctx, events);
			if (event.kind === "enroll-approval" && event.sas && event.sasEmoji) {
				label = event.label || label;
				await ctx.ui.say(
					[
						"",
						`${label} is asking to join. It shows:`,
						"",
						...sasLines(event.sas, event.sasEmoji),
						"",
					].join("\n"),
				);
				const same = await ctx.ui.confirm("Do these match the other device? [y/N]", "");
				await sync.enrollment.approveEnrollment(same);
				if (!same) throw new Error(`Not added: ${label} showed different symbols.`);
				await ctx.ui.say(`Sending ${vault.name}...`);
			} else if (event.kind === "enrolled") {
				return { data: { vault, added: label }, text: `Added ${label} to ${vault.name}.` };
			} else if (event.kind === "short-code-wrong-try" && event.triesLeft) {
				const left = event.triesLeft;
				await ctx.ui.say(`A wrong code was tried; ${left} ${left === 1 ? "try" : "tries"} left.`);
			} else if (event.kind === "short-code-withdrawn") {
				throw new Error(
					"Too many wrong codes were tried, so this one stopped working. Run `bramble pair --invite` for a new one.",
				);
			} else if (event.kind === "enroll-expired") {
				throw new Error("The code expired before a device used it.");
			} else if (event.kind === "enroll-failed") {
				throw new Error(event.message || "Adding the device failed.");
			}
		}
	} finally {
		events.stop();
		await sync.enrollment.stopEnrollInvite();
	}
}

export const syncArgs = z.object({ now: z.boolean().optional() });

/** Where the open vault's sync stands, or (`--now`) sync again with every device. */
export async function syncNow(ctx: Context, args: z.infer<typeof syncArgs>): Promise<Result> {
	await notInDesktopFolder(ctx);
	const sync = syncOf(ctx);
	const vault = await openVault(ctx);
	const group = await sync.roster.storedGroup(vault.id);
	if (!group) {
		return {
			data: { vault, inGroup: false },
			text: `${vault.name} doesn't sync with any device yet. Add one with \`bramble pair --invite\`.`,
		};
	}
	const mine = await sync.keys.publicKey("device", vault.id);
	const others = activeDevices(group.roster).filter((d) => d.publicKey !== mine).length;
	let synced = false;
	if (args.now) {
		const events = eventsFrom(sync);
		try {
			await sync.roster.restartRosterSync();
			const until = Date.now() + 10_000;
			while (!synced && Date.now() < until) {
				const event = await events.next(Math.min(HEARTBEAT_MS, until - Date.now()));
				synced = event?.kind === "synced";
			}
		} finally {
			events.stop();
		}
	}
	const at = await ctx.storage.getMeta<number>(syncKeyFor(SYNC_LAST_SYNCED_KEY, vault.id));
	const devices = `${others} other device${others === 1 ? "" : "s"}`;
	const last = at ? ` Last synced ${new Date(at).toLocaleString()}.` : "";
	const lead = args.now
		? synced
			? `${vault.name} is up to date with your devices.`
			: `Looking for your devices; ${vault.name} keeps syncing while it's unlocked.`
		: `${vault.name} syncs with ${devices} while it's unlocked.`;
	return {
		data: { vault, inGroup: true, devices: others, lastSyncedAt: at ?? null, synced },
		text: `${lead}${last}`,
	};
}

/** The devices in the open vault's group. */
export async function devices(ctx: Context): Promise<Result> {
	await notInDesktopFolder(ctx);
	const sync = syncOf(ctx);
	const vault = await openVault(ctx);
	const group = await sync.roster.storedGroup(vault.id);
	if (!group) {
		return {
			data: { vault, devices: [] },
			text: `${vault.name} doesn't sync with any device yet. Add one with \`bramble pair --invite\`.`,
		};
	}
	const mine = await sync.keys.publicKey("device", vault.id);
	const settings = ctx.session.settings();
	const rows = activeDevices(group.roster)
		.map((d) => ({
			id: d.id,
			name: givenDeviceName(settings, d.id) || d.label || "A device",
			thisDevice: d.publicKey === mine,
			addedAt: d.addedAt,
			signed: Boolean(d.sigKey),
		}))
		.sort((a, b) => Number(b.thisDevice) - Number(a.thisDevice) || b.addedAt - a.addedAt);
	const width = Math.max(...rows.map((r) => r.name.length));
	const lines = rows.map((r) =>
		[
			r.thisDevice ? "* " : "  ",
			r.name.padEnd(width),
			`  added ${new Date(r.addedAt).toISOString().slice(0, 10)}`,
			r.thisDevice ? "  this device" : "",
			r.signed ? "" : "  unsigned",
		].join(""),
	);
	return { data: { vault, devices: rows }, text: lines.join("\n") };
}
