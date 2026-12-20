import type { LucideIcon } from "lucide-react";
import type { ComponentType } from "react";
import type { FieldValues } from "react-hook-form";
import type {
	BreachStatus,
	Entry,
	EntryData,
	LoginRisk,
	VisibleEntryType,
} from "../../hooks/useVault";

/** Props for a mode's form-body component; the host owns the form context and chrome. */
export interface EntryFieldsProps {
	// Login-only: flags a known-breached initial password (derived HIBP state).
	initialBreach?: BreachStatus;
	focusWebsite?: number;
}

/** Login-only: what the detail says under the password. */
export interface PasswordReport {
	/** Breach checks are on, so say when the password was last checked. */
	breachChecks: boolean;
	/** Check on this login, from the shared sweep or an explicit retry. */
	breachCheck?: "checking" | "failed";
	onRetryBreachCheck?: () => void;
	/** How many other live logins use this password. */
	reusedBy: number;
	/** List them. */
	onShowReused?: () => void;
	/** Accept these warnings for the current password; none takes the acceptance off. */
	onSetAcceptedRisks?: (kinds: LoginRisk[]) => void;
	/** Opens the guided password change. */
	onChangePassword?: () => void;
	/** Indexes of saved HTTP addresses. */
	httpIndexes?: ReadonlySet<number>;
	/** Opens the edit form on that address. */
	onReviewWebsite?: (index: number) => void;
}

/** Props for a mode's detail-body component; the host owns chrome, header, footer, clipboard. */
export interface EntryDetailBodyProps {
	entry: Entry;
	// Login-only. Left out where a conflict's versions are compared.
	passwordReport?: PasswordReport;
	// Label of the most recently copied field, or null.
	copied: string | null;
	copy: (label: string, value: string) => void;
}

/** One entry in the row's copy menu. `value` may be a thunk, resolved on click: the projection is
 * memoized, so a TOTP code baked in here would outlive its 30-second step. */
export interface CopyItem {
	label: string;
	value: string | (() => string);
}

/** How a mode projects an entry into a vault-list row, keeping the list type-agnostic. */
interface EntryRowView {
	// Avatar icon (also used in the detail header). Shown unless `initials` is set.
	icon: LucideIcon;
	// When present, the avatar shows these characters instead of `icon`.
	initials?: string;
	// Secondary line under the name (username, masked card number, ...).
	secondary: string;
	// Quick-copy actions for the row's copy menu. Empty hides the menu.
	copyItems: CopyItem[];
	// Login-only: drives the "Breached" badge.
	leaked?: boolean;
	// Login-only: how many passkeys the entry holds, for the row's key marker. Deleting a login
	// deletes its passkeys with it, so the list has to say which copy is carrying one.
	passkeys?: number;
	// Login-only: the first website that opens in a browser, for the row's open button.
	launchUrl?: string;
	// The site whose built-in icon replaces the tile when there is one: a login's site, or a card's
	// network (visa.com).
	site?: string;
}

/**
 * Self-contained description of one entry kind. Registering a descriptor in
 * app/entry-modes/index is the only step to add a new mode: form, detail, list,
 * add-menu, and routing all read from here.
 */
export interface EntryMode<T extends string = VisibleEntryType> {
	// `getEntryMode` may also return the "unknown" mode, for a type a newer build made (unknown.tsx).
	type: T;
	// Shown, never edited or duplicated.
	readOnly?: true;
	// Human label, e.g. "Login". Used in the add-menu and headers.
	label: string;
	// Add-menu subtitle, e.g. "Credit or debit card".
	description: string;
	icon: LucideIcon;

	// Build blank form values for a brand-new entry.
	emptyForm(ctx: { defaultUrl?: string }): FieldValues;
	// Seed form values from an existing entry (edit / pop-out restore).
	toForm(entry: EntryData): FieldValues;
	// Map submitted form values into a persisted entry payload.
	toEntry(values: FieldValues): EntryData;

	// Inputs-only form body (chrome + submit live in the host).
	Fields: ComponentType<EntryFieldsProps>;
	// Fields-only detail body (chrome + header + footer live in the host).
	Detail: ComponentType<EntryDetailBodyProps>;

	// Detail-header subtitle; undefined hides it.
	detailSubtitle?(entry: Entry): string | undefined;
	// Optional warning banner above the detail card.
	detailAlert?(entry: Entry): { title: string; body: string } | null;

	// Vault-list row projection + what the search box matches besides the name and notes, which
	// every type has (list-item.ts): username, websites, card or key details.
	row(entry: Entry): EntryRowView;
	searchText(entry: Entry): string;
}
