// pair, sync, devices: this device in a vault's sync group. See docs/cli.md, "Pairing" and "Sync".

import type { SyncEvent } from "@core/adapters/shell";
import { SAS_EMOJI_NAMES } from "@core/app/components/sas-emoji-names";
import { SYNC_LAST_SYNCED_KEY } from "@core/sync";
import { givenDeviceName } from "@core/sync/device-names";
import { readMailboxSettings } from "@core/sync/mailbox";
import { activeDevices } from "@core/sync/roster";
import { SAS_EMOJI } from "@core/sync/sas-emoji";
import { parseShortCode } from "@core/sync/short-code";
import { syncKeyFor } from "@core/sync/sync-keys";
import { isRelayUrl, relayOrDefault } from "@core/sync/transport/relay-url";
import { z } from "@core/zod";
import type { I18n, MessageDescriptor } from "@lingui/core";
import { msg, plural } from "@lingui/core/macro";
import { columns, padEnd } from "../columns";
import { CliError } from "../i18n";
import { WrongPasswordError } from "../session/session";
import { addVaultRecord } from "../session/vaults";
import type { CliSync } from "../sync/host";
import { type Context, masterPassword, openVault, type Result } from "./context";
import { mailboxRecord, statusLine } from "./mailbox";
import { askFor } from "./pick";

/** How often a wait on the network checks the terminal that started it is still there. */
const HEARTBEAT_MS = 2_000;

export function syncOf(ctx: Context): CliSync {
	if (!ctx.sync) throw new CliError(msg`Sync isn't available here.`);
	return ctx.sync;
}

/** In the desktop app's folder the two apps are one device, and the app syncs first. */
const BLOCKED: Record<"update-desktop" | "desktop-syncing", MessageDescriptor> = {
	"update-desktop": msg`These are the desktop app's vaults, and this version of the app syncs them on its own. Update it to sync them from here too.`,
	"desktop-syncing": msg`The desktop app has these vaults unlocked, so it does the syncing. Lock it there to sync from here.`,
};

async function syncingHere(sync: CliSync): Promise<void> {
	const blocked = await sync.blockedBy();
	if (blocked) throw new CliError(BLOCKED[blocked]);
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
		if (!(await ctx.ui.alive())) throw new CliError(msg`Stopped: the terminal closed.`);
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

/**
 * The symbols both screens show, with the names the other device gives them, and the same bits as
 * digits for a screen without the symbols.
 */
function sasLines(i18n: I18n, digits: string, emoji: number[]): string[] {
	const symbols = emoji.map((i) => {
		const char = SAS_EMOJI[i] ?? "?";
		const name = SAS_EMOJI_NAMES[char];
		return name ? `${char} ${i18n._(name)}` : char;
	});
	return [`  ${symbols.join("   ")}`, `  ${i18n._(msg`Or the digits: ${digits}`)}`];
}

export const pairArgs = z.object({
	code: z.string().optional(),
	invite: z.boolean().optional(),
	relay: z.string().optional(),
	deviceName: z.string().optional(),
	name: z.string().optional(),
});

export async function pair(ctx: Context, args: z.infer<typeof pairArgs>): Promise<Result> {
	await syncingHere(syncOf(ctx));
	return args.invite ? invite(ctx, args) : join(ctx, args);
}

function relayFrom(given: string): string {
	const relay = given.includes("://") ? given : `wss://${given}`;
	const address = given;
	if (!isRelayUrl(relay)) throw new CliError(msg`"${address}" isn't a relay address.`);
	return relay;
}

/** This device joins a vault another device has, by the code that device shows. */
async function join(ctx: Context, args: z.infer<typeof pairArgs>): Promise<Result> {
	const sync = syncOf(ctx);
	const typed =
		args.code?.trim() ||
		(await askFor(
			ctx,
			msg`Code from your other device:`,
			msg`Name the code: \`bramble pair <code>\`.`,
		));
	const short = parseShortCode(
		args.relay && !typed.includes("@") ? `${typed} @ ${args.relay}` : typed,
	);
	let code = typed;
	if (short) {
		await ctx.ui.say(ctx.i18n._(msg`Connecting to your other device...`));
		code = await whileThere(ctx, sync.enrollment.claimShortCode(short), () => {});
	}
	const password = await masterPassword(
		ctx,
		ctx.i18n._(msg`Master password of the vault you're joining:`),
	);

	const id = await addVaultRecord(ctx.storage, args.name?.trim() ?? "");
	const vault = await ctx.session.summary(id);
	const enrollment = sync.enrollmentFor(vault, { deviceName: args.deviceName });
	const shown = sync.bus.onSyncEvent((event) => {
		if (event.kind !== "sas" || !event.sas || !event.sasEmoji) return;
		void ctx.ui
			.say(
				[
					ctx.i18n._(
						msg({
							message: "Check that your other device shows these, then approve there:",
							comment:
								"Followed by a line of symbols (emoji with their names) and the same as digits, which the user compares with the other device's screen",
						}),
					),
					"",
					...sasLines(ctx.i18n, event.sas, event.sasEmoji),
					"",
					ctx.i18n._(msg`Waiting for approval...`),
				].join("\n"),
			)
			.catch(() => {});
	});
	try {
		await whileThere(ctx, enrollment.joinGroup(code, { kind: "password", password }), () =>
			sync.bus.emit({
				kind: "join-error",
				message: ctx.i18n._(msg`Stopped: the terminal closed.`),
			}),
		);
	} catch (e) {
		// The vault made to join into holds nothing yet.
		await ctx.session.remove(vault).catch(() => {});
		throw e;
	} finally {
		shown();
	}
	const joined = await ctx.session.summary(id);
	const vaultName = joined.name;
	return {
		data: { vault: joined },
		text: ctx.i18n._(
			msg`Paired. ${vaultName} is on this device, unlocked, and syncing while it stays unlocked.`,
		),
	};
}

/** Another device joins the open vault: this one shows the code, then the symbols to compare. */
async function invite(ctx: Context, args: z.infer<typeof pairArgs>): Promise<Result> {
	const sync = syncOf(ctx);
	// No flag skips the comparison: it is what stops a relay in the middle.
	if (!ctx.ui.interactive) {
		throw new CliError(
			msg`Adding a device needs a terminal, to compare the symbols both devices show. Run \`bramble pair --invite\` in one.`,
		);
	}
	const t = (m: MessageDescriptor) => ctx.i18n._(m);
	const vault = await openVault(ctx);
	const vaultName = vault.name;
	const password = await masterPassword(
		ctx,
		t(msg`Master password for ${vaultName}, to add a device:`),
	);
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
					? t(
							msg`The relay couldn't take a short code. On your other device, choose to join a vault you have, and enter:`,
						)
					: t(msg`On your other device, choose to join a vault you have, and enter:`),
				"",
				`  ${short ?? code}`,
				"",
				t(msg`Waiting for the device...`),
			].join("\n"),
		);
		let deviceName = t(
			msg({ message: "the device", comment: "A device asking to join, which gave no name" }),
		);
		for (;;) {
			const event = await nextEvent(ctx, events);
			if (event.kind === "enroll-approval" && event.sas && event.sasEmoji) {
				deviceName = event.label || deviceName;
				await ctx.ui.say(
					[
						"",
						t(
							msg({
								message: `${deviceName} is asking to join. It shows:`,
								comment:
									"Followed by a line of symbols (emoji with their names) and the same as digits, which the user compares with the other device's screen",
							}),
						),
						"",
						...sasLines(ctx.i18n, event.sas, event.sasEmoji),
						"",
					].join("\n"),
				);
				const same = await ctx.ui.confirm(
					t(
						msg({
							message: "Do these match the other device?",
							comment: "Asks whether the symbols shown just above match the other device's",
						}),
					),
					"",
				);
				await sync.enrollment.approveEnrollment(same);
				if (!same) throw new CliError(msg`Not added: ${deviceName} showed different symbols.`);
				await ctx.ui.say(t(msg`Sending ${vaultName}...`));
			} else if (event.kind === "enrolled") {
				return {
					data: { vault, added: deviceName },
					text: t(msg`Added ${deviceName} to ${vaultName}.`),
				};
			} else if (event.kind === "short-code-wrong-try" && event.triesLeft) {
				const left = event.triesLeft;
				await ctx.ui.say(
					t(
						msg`${plural(left, {
							one: "A wrong code was tried; # try left.",
							other: "A wrong code was tried; # tries left.",
						})}`,
					),
				);
			} else if (event.kind === "short-code-withdrawn") {
				throw new CliError(
					msg`Too many wrong codes were tried, so this one stopped working. Run \`bramble pair --invite\` for a new one.`,
				);
			} else if (event.kind === "enroll-expired") {
				throw new CliError(msg`The code expired before a device used it.`);
			} else if (event.kind === "enroll-failed") {
				// Core's own words, in English as the apps show them.
				if (event.message) throw new Error(event.message);
				throw new CliError(msg`Adding the device failed.`);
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
	const sync = syncOf(ctx);
	const vault = await openVault(ctx);
	const blocked = await sync.blockedBy();
	// With an app too old to share sync, the app's keys aren't this app's to read.
	if (blocked && (args.now || blocked === "update-desktop")) throw new CliError(BLOCKED[blocked]);
	const vaultName = vault.name;
	const group = await sync.roster.storedGroup(vault.id);
	if (!group) {
		return {
			data: { vault, inGroup: false },
			text: ctx.i18n._(notSyncing(vaultName)),
		};
	}
	const mine = await sync.keys.publicKey("device", vault.id);
	const others = activeDevices(group.roster).filter((d) => d.publicKey !== mine).length;
	const { config } = readMailboxSettings(ctx.session.settings());
	let synced = false;
	if (args.now) {
		const events = eventsFrom(sync);
		try {
			await sync.roster.restartRosterSync();
			// The mailbox's round runs beside the wait for a device.
			const round = config ? sync.mailboxRound(vault.id) : Promise.resolve(null);
			const until = Date.now() + 10_000;
			while (!synced && Date.now() < until) {
				const event = await events.next(Math.min(HEARTBEAT_MS, until - Date.now()));
				synced = event?.kind === "synced";
			}
			await round;
		} finally {
			events.stop();
		}
	}
	const at = await ctx.storage.getMeta<number>(syncKeyFor(SYNC_LAST_SYNCED_KEY, vault.id));
	const when = at ? new Date(at).toLocaleString() : "";
	const lead = args.now
		? synced
			? msg`${vaultName} is up to date with your devices.`
			: msg`Looking for your devices; ${vaultName} keeps syncing while it's unlocked.`
		: msg`${plural(others, {
				one: `${vaultName} syncs with # other device while it's unlocked.`,
				other: `${vaultName} syncs with # other devices while it's unlocked.`,
			})}`;
	const record = config ? await mailboxRecord(ctx, vault.id) : null;
	const mailbox = record ? statusLine(ctx.i18n, record) : null;
	const lines = [
		[ctx.i18n._(lead), ...(at ? [ctx.i18n._(msg`Last synced ${when}.`)] : [])].join(" "),
		...(mailbox
			? [
					ctx.i18n._(
						msg({
							message: `Mailbox: ${mailbox}`,
							comment: "A line of `sync`'s output; {mailbox} is how the mailbox's last round went",
						}),
					),
				]
			: []),
		...(blocked ? [ctx.i18n._(BLOCKED[blocked])] : []),
	];
	return {
		data: {
			vault,
			inGroup: true,
			devices: others,
			lastSyncedAt: at ?? null,
			synced,
			mailbox: record?.status ?? null,
			desktopSyncs: blocked !== null,
		},
		text: lines.join("\n"),
	};
}

/** What `sync` and `devices` say for a vault in no group. */
export function notSyncing(vaultName: string): MessageDescriptor {
	return msg`${vaultName} doesn't sync with any device yet. Add one with \`bramble pair --invite\`.`;
}

/** The devices in the open vault's group. */
export async function devices(ctx: Context): Promise<Result> {
	const sync = syncOf(ctx);
	const vault = await openVault(ctx);
	if ((await sync.blockedBy()) === "update-desktop") throw new CliError(BLOCKED["update-desktop"]);
	const group = await sync.roster.storedGroup(vault.id);
	if (!group) {
		return { data: { vault, devices: [] }, text: ctx.i18n._(notSyncing(vault.name)) };
	}
	const mine = await sync.keys.publicKey("device", vault.id);
	const settings = ctx.session.settings();
	const rows = activeDevices(group.roster)
		.map((d) => ({
			id: d.id,
			name: givenDeviceName(settings, d.id) || d.label || ctx.i18n._(msg`A device`),
			thisDevice: d.publicKey === mine,
			addedAt: d.addedAt,
			signed: Boolean(d.sigKey),
		}))
		.sort((a, b) => Number(b.thisDevice) - Number(a.thisDevice) || b.addedAt - a.addedAt);
	const width = Math.max(...rows.map((r) => columns(r.name)));
	const thisDevice = ctx.i18n._(
		msg({ message: "this device", comment: "Marks the device you're on in the device list" }),
	);
	const unsigned = ctx.i18n._(
		msg({
			message: "unsigned",
			comment: "A device in the list whose entry carries no signature (an older version's)",
		}),
	);
	const lines = rows.map((r) => {
		const date = new Date(r.addedAt).toISOString().slice(0, 10);
		return [
			r.thisDevice ? "* " : "  ",
			padEnd(r.name, width),
			`  ${ctx.i18n._(msg`added ${date}`)}`,
			r.thisDevice ? `  ${thisDevice}` : "",
			r.signed ? "" : `  ${unsigned}`,
		].join("");
	});
	return { data: { vault, devices: rows }, text: lines.join("\n") };
}
