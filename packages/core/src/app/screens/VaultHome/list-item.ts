// Entry -> vault-list row.
//
// Extracted from the route and spread rather than field-by-field on purpose: the previous
// hand-written mapping silently dropped a field a mode had started returning (the passkey
// marker), and nothing failed. Anything a mode's `row()` produces now reaches the list by
// default, and the few fields the list owns are applied over the top.

import type { Entry, LoginRisk } from "../../../hooks/useVault";
import type { EntryConflict } from "../../../sync";
import { isWeakScore, type StrengthScore } from "../../../util/password-strength";
import { openRisks } from "../../../vault/risk-acceptance";
import { tagKey } from "../../../vault/tags";
import { getEntryMode } from "../../entry-modes";
import { customFieldsCopyItems, customFieldsSearchText } from "../../entry-modes/custom-fields";
import { brokenRow } from "../../entry-modes/unknown";
import type { VaultListItem } from "./VaultHome";
import type { LoginHealth } from "./vault-search";

/** What the list knows about an entry beyond the entry itself. */
interface ListItemContext {
	conflict?: EntryConflict;
	hasFiles?: boolean;
	/** The entry's group among the live logins sharing a password (password-reuse.ts). */
	reuseGroup?: number;
	/** The password's zxcvbn score, once it has one. */
	score?: StrengthScore;
}

/** The warnings known so far: weak waits for the score, the others are known at once. */
function loginRisks(
	leaked: boolean,
	reuseGroup: number | undefined,
	score: StrengthScore | undefined,
): LoginRisk[] {
	const risks: LoginRisk[] = [];
	if (leaked) risks.push("breached");
	if (reuseGroup !== undefined) risks.push("reused");
	if (score !== undefined && isWeakScore(score)) risks.push("weak");
	return risks;
}

function loginHealth(entry: Entry, risks: LoginRisk[], scored: boolean): LoginHealth | undefined {
	if (entry.type !== "login") return undefined;
	const open = openRisks(entry, risks);
	if (open.length > 0) return open[0];
	if (risks.length > 0) return "accepted";
	if (!entry.password) return entry.passkeys?.length ? "strong" : undefined;
	return scored ? "strong" : undefined;
}

function loginStanding(
	entry: Entry,
	leaked: boolean,
	reuseGroup: number | undefined,
	score: StrengthScore | undefined,
): { health?: LoginHealth; risks?: LoginRisk[] } {
	if (entry.type !== "login") return {};
	// An empty password is neither weak, reused nor breached.
	const risks = entry.password ? loginRisks(leaked, reuseGroup, score) : [];
	return { health: loginHealth(entry, risks, score !== undefined), risks };
}

/** A mode's row and search text, or the read-only projection when the entry breaks its mode. */
function project(entry: Entry) {
	const mode = getEntryMode(entry.type);
	try {
		return { view: mode.row(entry), search: mode.searchText(entry), readOnly: mode.readOnly };
	} catch {
		// Shape only: a decrypted entry holds secrets.
		console.error(
			`[vault] can't list an entry (type=${entry.type}, keys=${Object.keys(entry).sort().join(",")})`,
		);
		return { view: brokenRow(), search: "", readOnly: undefined };
	}
}

/** What the list reads of the fields every entry shares, or none of it when one breaks its shape:
 * one entry must never take the whole list down. */
function sharedParts(entry: Entry) {
	try {
		return {
			tagKeys: entry.tags?.map(tagKey),
			tagText: (entry.tags ?? []).join(" "),
			fieldText: customFieldsSearchText(entry.customFields),
			fieldCopies: customFieldsCopyItems(entry.customFields),
		};
	} catch {
		console.error(`[vault] can't list an entry's tags or custom fields (type=${entry.type})`);
		return { tagKeys: undefined, tagText: "", fieldText: "", fieldCopies: [] };
	}
}

/** `showBreaches` off hides the badge without the list having to know why. */
export function toListItem(
	entry: Entry,
	showBreaches: boolean,
	{ conflict, hasFiles = false, reuseGroup, score }: ListItemContext = {},
): VaultListItem {
	const { view: row, search, readOnly } = project(entry);
	const { leaked = false, ...view } = row;
	const { tagKeys, tagText, fieldText, fieldCopies } = sharedParts(entry);
	// Ranked in this order while searching (vault-search.ts). Tags join the free text as well as
	// driving the `#tag` filter, so a plain "work" finds the entries tagged work.
	// A readable record can lack its name; it must not take every route down (useVaultHealth).
	const searchTiers = [
		`${entry.name ?? ""}`,
		`${search} ${tagText}`,
		`${entry.notes ?? ""} ${fieldText}`,
	].map((tier) => tier.toLowerCase());
	return {
		...view,
		id: entry.id,
		type: entry.type,
		name: entry.name,
		savedIcon: entry.icon,
		...loginStanding(entry, showBreaches && leaked, reuseGroup, score),
		reuseGroup,
		// Custom fields are shared across all modes, so they fold into copy actions and search
		// text here rather than in each descriptor.
		copyItems: [...view.copyItems, ...fieldCopies],
		searchText: searchTiers.join(" "),
		searchTiers,
		createdAt: entry.createdAt,
		updatedAt: entry.updatedAt,
		lastUsedAt: entry.lastUsedAt,
		archived: entry.archivedAt !== undefined,
		conflict: conflict !== undefined,
		tagKeys,
		hasFiles,
		...(readOnly ? { readOnly } : {}),
	};
}
