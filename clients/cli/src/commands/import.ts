// import: another manager's export, a KeePass database, or a Bramble export or backup, added to the
// open vault as the apps' Import screen adds one (packages/core/src/app/screens/Import): parsed by
// core's importers, exact copies left out, look-alikes held back unless asked for, what comes in
// tagged with the day. Attachments are counted and left out: this app keeps none yet. See
// docs/cli.md, "Import and export".

import { kdbxErrorMessage } from "@core/app/screens/Import/util/kdbx-error";
import type { EntryData } from "@core/hooks/useVault";
import { IMPORT_PROVIDERS, kdbxEntriesToResult, parseImport, tallyByType } from "@core/import";
import { BrambleFileError } from "@core/import/bramble";
import { tagImport } from "@core/import/tag-import";
import type { ImportProvider, ImportResult } from "@core/import/types";
import { splitAlreadyImported } from "@core/vault/entry-identity";
import { importTag } from "@core/vault/tags";
import { z } from "@core/zod";
import { invoke } from "../host";
import { shellWord } from "../shell";
import type { Context, Result } from "./context";
import { openVault } from "./context";
import { openFile, readWhole } from "./files";
import { tip } from "./pick";

/** The providers' ids, by the names the command line gives them (src-rust/src/cli.rs, ImportFrom). */
const CLI_NAMES = {
	bitwarden: "bitwarden",
	onepassword: "1password",
	protonpass: "proton-pass",
	lastpass: "lastpass",
	dashlane: "dashlane",
	enpass: "enpass",
	roboform: "roboform",
	msecure: "msecure",
	aliasvault: "aliasvault",
	"keepass-kdbx": "keepass",
	keepass: "keepass-xml",
	apple: "apple",
	google: "google",
	firefox: "firefox",
	bramble: "bramble",
} as const;

type From = keyof typeof CLI_NAMES;
const FROM = Object.keys(CLI_NAMES) as [From, ...From[]];

/** Where the file's name says which app it came from; a .csv, .json or .zip could be several. */
const BY_NAME: [RegExp, From][] = [
	[/\.(1pux|1pif)$/i, "onepassword"],
	[/\.kdbx$/i, "keepass-kdbx"],
	[/\.xml$/i, "keepass"],
	[/\.bramble$/i, "bramble"],
];

/** As the apps cap a file read whole; a Bramble backup is read a piece at a time instead. */
const MAX_FILE_MB = 50;

export const importArgs = z.object({
	/** Absolute: the client resolved it, and granted it for reading. */
	file: z.string(),
	from: z.enum(FROM).optional(),
	keyFile: z.string().optional(),
	filePassword: z.string().optional(),
	similar: z.boolean().optional(),
});
type Args = z.infer<typeof importArgs>;

async function which(ctx: Context, args: Args): Promise<From> {
	if (args.from) return args.from;
	const named = BY_NAME.find(([pattern]) => pattern.test(args.file))?.[1];
	if (named) return named;
	if (!ctx.ui.pickers) {
		const names = Object.values(CLI_NAMES).join(", ");
		throw new Error(
			`Say which app the file is from: \`bramble import <file> --from <app>\` (${names}).`,
		);
	}
	const choices = IMPORT_PROVIDERS.filter((p) => p.id in CLI_NAMES).map((p) => ({
		label: p.label,
		detail: p.blurb,
		value: p.id,
	}));
	const from = (await ctx.ui.select("Which app is it from?", choices, "--from")) as From;
	await tip(ctx, `bramble import ${shellWord(args.file)} --from ${CLI_NAMES[from]}`);
	return from;
}

async function filePassword(ctx: Context, args: Args, prompt: string): Promise<string> {
	return args.filePassword ?? (await ctx.ui.secret(prompt, "--file-password"));
}

async function parse(ctx: Context, args: Args, from: From): Promise<ImportResult> {
	const source = await openFile(args.file);
	if (from === "bramble") {
		const password = await filePassword(ctx, args, "Password for the .bramble file:");
		let opened: ImportResult | null;
		try {
			opened = await ctx.session.openBramble(source, password);
		} catch (e) {
			if (!(e instanceof BrambleFileError)) throw e;
			throw new Error(
				e.reason === "damaged"
					? "This file can't be read. It may be damaged, or not a Bramble file."
					: e.reason === "no-password"
						? "This backup has no master password, so it can't be opened."
						: "That doesn't look like a Bramble export (.bramble) file.",
			);
		}
		if (opened === null) throw new Error("That password didn't open the file.");
		return opened;
	}
	if (source.size > MAX_FILE_MB * 1024 * 1024) {
		throw new Error(`This file is too large to import (over ${MAX_FILE_MB} MB).`);
	}
	const context = ctx.session.importContext();
	if (from === "keepass-kdbx") {
		const password = await filePassword(ctx, args, "Password for the KeePass file:");
		let opened: { entries: never[]; attachments: number[] };
		try {
			opened = await invoke("fs_open_kdbx", {
				path: args.file,
				password,
				...(args.keyFile && { keyFile: args.keyFile }),
			});
		} catch (e) {
			throw new Error(kdbxErrorMessage(e));
		}
		// Stand-ins, never read: what comes back is only counted.
		const attachments = opened.attachments.map((size) => ({
			source: { kind: "bytes" as const, bytes: new Uint8Array() },
			size,
		}));
		return kdbxEntriesToResult({ entries: opened.entries, attachments }, context);
	}
	const provider = IMPORT_PROVIDERS.find((p) => p.id === from);
	const bytes = await readWhole(source);
	const raw = provider?.reads === "text" ? new TextDecoder().decode(bytes) : bytes;
	return parseImport(from as ImportProvider, raw, context);
}

function plural(n: number, one: string, many: string): string {
	return `${n} ${n === 1 ? one : many}`;
}

export async function importFile(ctx: Context, args: Args): Promise<Result> {
	const vault = await openVault(ctx);
	const from = await which(ctx, args);
	const result = await parse(ctx, args, from);
	if (result.imported.length === 0 && !result.alreadyHere && !result.attachments?.length) {
		throw new Error(
			result.skipped > 0
				? `This file held ${plural(result.skipped, "item", "items")}, but none matched a supported format.`
				: "No importable items were found in this file.",
		);
	}
	const split = splitAlreadyImported(ctx.session.entries(), result.imported);
	let similar = args.similar ?? false;
	if (!similar && split.likelyDuplicates.length > 0 && ctx.ui.interactive) {
		similar = await ctx.ui.confirm(
			`${plural(split.likelyDuplicates.length, "entry looks", "entries look")} like one already in ${vault.name}, in another app's shape. Add ${split.likelyDuplicates.length === 1 ? "it" : "them"} too? [y/N]`,
			"--include-similar",
		);
	}
	const adding: EntryData[] = [...split.fresh, ...(similar ? split.likelyDuplicates : [])];
	const now = new Date();
	const tag = importTag(now);
	if (adding.length > 0) await ctx.session.importMany(tagImport(adding, [], now).items);

	const already = split.duplicates + (result.alreadyHere ?? 0);
	const leftSimilar = similar ? 0 : split.likelyDuplicates.length;
	const attachments = result.attachments?.length ?? 0;
	const unreadable = result.leftOut?.items ?? 0;
	const byType = tallyByType(adding);
	const kinds = Object.entries(byType)
		.map(([type, n]) => plural(n, type, `${type}s`))
		.join(", ");
	const lines = [
		adding.length > 0
			? `Imported ${plural(adding.length, "entry", "entries")} into ${vault.name} (${kinds}), tagged #${tag}.`
			: `Nothing new: everything in this file is already in ${vault.name}.`,
		...(already > 0 && adding.length > 0 ? [`${already} were already there.`] : []),
		...(leftSimilar > 0
			? [
					`${plural(leftSimilar, "entry looks", "entries look")} like one already there and ${leftSimilar === 1 ? "was" : "were"} left out; \`--include-similar\` adds ${leftSimilar === 1 ? "it" : "them"}.`,
				]
			: []),
		...(attachments > 0
			? [
					`${plural(attachments, "attachment wasn't", "attachments weren't")} kept: the command-line app doesn't store attachments yet. Import the file in the desktop app to keep them.`,
				]
			: []),
		...(unreadable > 0
			? [`${plural(unreadable, "item", "items")} in the file couldn't be opened.`]
			: []),
		...result.warnings,
	];
	return {
		data: {
			vault,
			from: CLI_NAMES[from],
			imported: adding.length,
			byType,
			alreadyThere: already,
			similarLeftOut: leftSimilar,
			attachmentsNotKept: attachments,
			unreadable,
			warnings: result.warnings,
			tag: adding.length > 0 ? tag : null,
		},
		text: lines.join("\n"),
	};
}
