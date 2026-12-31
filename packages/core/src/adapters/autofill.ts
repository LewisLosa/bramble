import type { SiteIconVars } from "../entry-icons/builtin";
import type { IdentityAddress, IdentityPerson, PasskeyCredential } from "../hooks/useVault";
import type { IdentityFillValues } from "../identity/fill-values";
import type { AutofillDensity } from "../util/autofill-density";
import type { AutofillTrigger } from "../util/autofill-trigger";
import type { GeneratorSettings } from "../util/password-gen";
import type { SshKeyForAgent } from "../vault/ssh-keys";
import type { UriMatchType } from "../vault/uri-match";
import type { VaultColor } from "../vault/vault-colors";

export type SubdomainMatchMode = "etld1" | "exact" | "subdomain";

/**
 * A custom field's autofillable content. The `key` (the user's field name)
 * drives page-field matching: the content script derives token variants from it.
 */
export interface CustomFieldData {
	/** User's field name, e.g. "Postal code"; matched against page inputs. */
	key: string;
	value: string;
}

/** A vault as a page's autofill names it. */
export interface VaultLabel {
	name: string;
	color?: VaultColor;
}

/** One row in the autofill dropdown. */
export interface MatchSummary {
	id: string;
	name: string;
	/** Username for a login, or a masked "•••• 1234" for a card. */
	secondary: string;
	/** Login-only opt-out: when false, never silently single-match auto-fill; the user picks from the dropdown. */
	autofillEnabled?: boolean;
	/** Login-only: submit the form after filling. */
	autoSubmit?: boolean;
	/** The site's or card network's built-in icon, when the pack has one. Only the iframe menu
	 *  draws it (docs/entry-icons.md). */
	icon?: SiteIconVars;
	/** With more than one vault open, the row's vault: a place in the result's `vaults`. */
	vault?: number;
	/** In `otps`, a login with no TOTP key: listed, with nothing to fill. */
	noCode?: true;
}

export type HostMatchRule = "baseDomain" | "host" | "subdomain" | "never" | "extensionOnly";

export interface LoginIndexUri {
	url: string;
	match?: UriMatchType;
}

/** A website credential, matched to a page by hostname; the only kind that auto-fills on a single match. */
export interface LoginIndexEntry {
	type: "login";
	id: string;
	/** Hostnames this login is registered against, derived from `LoginEntryData.urls` (empty/unparseable URLs dropped). */
	hostnames: string[];
	/** Aligned with `hostnames`: the port its URL names, "" for none. Absent when no URL names
	 * one. Only the "exact" policy reads it. */
	ports?: string[];
	hostRules?: (HostMatchRule | null)[];
	uris?: LoginIndexUri[];
	name: string;
	username: string;
	password: string;
	/**
	 * Authenticator key (`otpauth://` URI or bare base32 secret) when the login has 2FA.
	 * The live code is computed in the background at fill time; only the digits ever reach the page, never the seed.
	 */
	totp?: string;
	customFields?: CustomFieldData[];
	autofillEnabled?: boolean;
	autoSubmit?: boolean;
	subdomainMatch?: SubdomainMatchMode;
	/** When the login was last filled or copied (ms): the macOS suggestions put the latest first. */
	lastUsedAt?: number;
	/**
	 * Passkeys this login holds (provider role). Carried so the native mobile credential
	 * provider can offer + assert them; the extension's passkey provider reads the vault
	 * directly and ignores this. Like `totp`, it includes a secret (the private key) and
	 * rides the same in-memory index the password does.
	 */
	passkeys?: PasskeyCredential[];
}

/** A payment card. Not tied to a hostname: offered on any detected payment form, filled only on explicit pick. */
interface CardIndexEntry {
	type: "card";
	id: string;
	name: string;
	brand?: string;
	cardholderName: string;
	number: string;
	expMonth: string;
	expYear: string;
	cvv: string;
	customFields?: CustomFieldData[];
}

/**
 * The browser extension's Touch ID passkey, which only the macOS AutoFill extension serves.
 * Every other consumer of the index skips it. See docs/macos-credential-provider.md.
 */
export interface UnlockKeyIndexEntry {
	type: "unlock-key";
	id: string;
	passkey: PasskeyCredential;
}

/** A person's details, offered on any identity form and filled only on an explicit pick. Never its
 * custom fields: an identity's custom fields don't fill. See docs/identities.md. */
export interface IdentityIndexEntry {
	type: "identity";
	id: string;
	name: string;
	person?: IdentityPerson;
	email?: string;
	phone?: string;
	company?: string;
	address?: IdentityAddress;
	/** YYYY-MM-DD. */
	birthday?: string;
}

export type IndexEntry =
	| LoginIndexEntry
	| CardIndexEntry
	| IdentityIndexEntry
	| UnlockKeyIndexEntry;

/** Result of a content-script query. Each list is empty when the page has no fields of that kind, or the vault is locked. */
export interface QueryResult {
	/** Hostname-filtered logins. */
	logins: MatchSummary[];
	/** Every stored card (a card isn't tied to a site). */
	cards: MatchSummary[];
	/** The card most recently filled in this tab, when it is still one of `cards`. A
	 * hosted-fields checkout puts each box in its own frame and each frame fills only its
	 * own inputs, so the frames after the first show this card first and marked: the pick
	 * that lands there is then the same card rather than whatever heads the list. Extension
	 * only; always an id the same response already carries. */
	carriedCardId?: string;
	/** The login last filled on this site, when it is still one of `logins`. The content script
	 * moves it to the head of the list and marks it; it is always an id the same response already
	 * carries, so ordering never widens what a page is offered. Extension only. */
	carriedLoginId?: string;
	/** The login the fill shortcut last filled in this tab, when the same response carries it.
	 * Extension only. */
	shortcutLoginId?: string;
	/** Hostname-matched logins, when the page has a one-time-code field: the ones carrying a TOTP key
	 * first, the rest marked `noCode`. A page can tell whether a field has a mark and a list, so
	 * neither may say which logins have a key. */
	otps: MatchSummary[];
	/** Every identity, by name, when the page asked (it has an identity section) and the vault is
	 * unlocked; absent otherwise. Extension only. */
	identities?: MatchSummary[];
	/** The identity last filled on this site, when it is still one of `identities` (which then
	 * leads with it). Extension only. */
	carriedIdentityId?: string;
	/** The open vaults, in the order their rows come, when there is more than one. Extension only. */
	vaults?: VaultLabel[];
	locked: boolean;
	/** The user switched page autofill off: show nothing at all, not even the locked hint or a
	 * generated-password suggestion, and stop querying until told otherwise. Extension only. */
	disabled?: boolean;
	/** How the in-page list is opened on this install (Settings -> General). Extension only. */
	trigger?: AutofillTrigger;
	/** The in-page list's row layout (Settings -> General). Extension only. */
	density?: AutofillDensity;
	/** Show the one-time "what is this mark?" hint. Sent until the page reports it was seen,
	 * then never again. Extension only. */
	hint?: boolean;
	/** A password shaped by the user's generator settings, for a signup form's suggestion. Sent
	 * with the query itself so the suggestion has one to draw the moment it paints. Extension
	 * only; absent when the page has no login field. */
	generated?: string;
	/** An alias provider is configured for the active vault, so the in-page alias row may be
	 * offered on a signup form's email field. Extension only; absent when there is none, when the
	 * vault is locked, or from a background that predates the feature. Says only that the row may
	 * appear: no provider is contacted to answer it. */
	aliasReady?: boolean;
	/** The asking frame is the same site as its tab's top page, so the top page may host its login
	 * picker (hosted there, the top page can read the picker's presence and height). Extension
	 * only; absent from an older background, which reads as no. */
	sameSiteAsTop?: boolean;
	/** This tab holds a launch grant this frame could spend. Extension only. Says nothing about
	 * which login. See docs/launch-and-fill.md. */
	launch?: boolean;
}

/** What to fill for a chosen entry, discriminated by kind. */
export type FillPayload =
	| {
			kind: "login";
			username: string;
			password: string;
			/** Current TOTP code (computed in the background), present only when the login has an authenticator key. */
			totp?: string;
			customFields?: CustomFieldData[];
			autoSubmit?: boolean;
	  }
	| {
			kind: "card";
			cardholderName: string;
			number: string;
			expMonth: string;
			expYear: string;
			cvv: string;
			customFields?: CustomFieldData[];
	  }
	| {
			kind: "identity";
			/** Only the details the section asked for. */
			values: IdentityFillValues;
	  };

interface CornerPromptCommon {
	/** UUID minted per capture; rides the round-trip on the response so a stale prompt can't commit (id no longer matches the live stash). */
	promptId: string;
	hostname: string;
	/** The vault it would save to is locked: the card shows "Unlock & save" and responds `save-unlock-first`. */
	locked: boolean;
	/** Where a new login can go, once this device has more than one vault. */
	vaults?: PromptVault[];
	/** The one of `vaults` the card starts on. */
	vaultId?: string;
}

/** A vault a card can save to. Picking a locked one asks for an unlock first. */
export interface PromptVault extends VaultLabel {
	id: string;
	locked: boolean;
}

/** A login on a card. `vault` is the one it is in, once this device has more than one. */
export interface PromptLogin {
	id: string;
	name: string;
	username: string;
	vault?: VaultLabel;
}

/** In-page prompt to save a credential the user just submitted that we don't have. */
export interface SaveLoginPrompt extends CornerPromptCommon {
	kind: "save-login";
	username: string;
	password: string;
	/** The site's logins for other accounts; the card's menu can update one of them instead. */
	others?: PromptLogin[];
}

/** In-page prompt to update an existing login whose stored password differs from the one just submitted. */
export interface UpdateLoginPrompt extends CornerPromptCommon {
	kind: "update-login";
	/** Existing logins whose stored password differs; more than one shows a radio group so the user picks which to update. */
	candidates: PromptLogin[];
	newPassword: string;
	/** The captured username an update would write; empty keeps each entry's own. */
	newUsername?: string;
}

/**
 * In-page prompt to save a passkey the site asked us to create (provider role).
 * Placed like the save-login card, but request-scoped: the WebAuthn create() call is
 * blocking on the user's choice, so the reply rides PASSKEY_PROMPT_RESPONSE (resolving
 * the pending proxy request) rather than the login save stash. See docs/passkey-provider.md.
 */
export interface SavePasskeyPrompt extends CornerPromptCommon {
	kind: "save-passkey";
	/** Whether this is a create (save) or a get (sign-in) confirmation. */
	intent: "create" | "get";
	rpId: string;
	rpName?: string;
	userName?: string;
	/** Host of the page that made the request (it may be an iframe, not the page the card is on). */
	requester?: string;
	/** create only: name of the existing login this passkey will attach to, when one
	 * covers the rpId unambiguously (resolved only when the vault is already unlocked).
	 * Drives "Add a passkey to your existing X login" vs "Save a new passkey" copy. */
	existingLoginName?: string;
	/** The vault that login is in, once this device has more than one. */
	existingLoginVault?: VaultLabel;
	/** create only: when several logins cover the rpId and the account is ambiguous, the
	 * candidates to choose from. The card shows a radio list plus a "Create a new login"
	 * option (last); the reply carries the chosen id (or "new"). */
	candidates?: PromptLogin[];
	/** get only: when several stored passkeys match the rpId, the ones to choose between.
	 * The card shows a radio list; the reply carries the chosen credentialId. */
	passkeyChoices?: { credentialId: string; label: string; vault?: VaultLabel }[];
}

export type CornerPromptPayload = SaveLoginPrompt | UpdateLoginPrompt | SavePasskeyPrompt;

/** Reply to a SavePasskeyPrompt; resolves the pending webAuthenticationProxy request. */
export interface PasskeyPromptResponse {
	promptId: string;
	approved: boolean;
	/** create picker: the chosen login id, or "new" to create a fresh login. */
	choice?: string;
	/** create: the vault picked for a new login. */
	vaultId?: string;
}

type CornerPromptResponseAction =
	| "save"
	| "save-new"
	| "update"
	| "dismiss"
	| "never"
	| "save-unlock-first";

export interface CornerPromptResponse {
	promptId: string;
	action: CornerPromptResponseAction;
	/** For `update`: which candidate the user chose. For `save-new`, the one beside it, whose vault it goes in. */
	chosenEntryId?: string;
	/** That login's username as the card showed it. */
	chosenUsername?: string;
	/** The vault picked for a new login. */
	vaultId?: string;
	/** For `save` / `save-unlock-first`: the user can edit the username before saving. */
	editedUsername?: string;
}

export interface AutofillAdapter {
	/**
	 * Optional platform lease captured before work that reads/decrypts vault data. Passing it back
	 * to setIndex lets a platform reject a lock/unlock ABA or active-vault switch at commit time.
	 * Core treats it as opaque so native providers need not know about extension session details.
	 */
	beginIndexUpdate?(): Promise<unknown>;
	/** Popup-side: push the unlocked vault's searchable index to the background so autofill works while the popup is closed. */
	setIndex(entries: IndexEntry[], lease?: unknown): Promise<void>;
	/**
	 * Desktop only: the vault's SSH keys for the app's SSH agent, at the same moments as
	 * `setIndex`. Absent everywhere else, so no other platform ever receives a private key.
	 * See docs/ssh-agent.md.
	 */
	setSshKeys?(keys: SshKeyForAgent[], lease?: unknown): Promise<void>;
	/**
	 * A view whose `setIndex` is for `vaultId`, as `CryptoAdapter.withVault` is for keys. A native
	 * credential provider (macOS, iOS) keeps a copy of one vault, and the copy must name its own
	 * vault: the recorded active vault still names the previous one partway through an unlock.
	 */
	withVault?(vaultId: string): AutofillAdapter;
	/**
	 * macOS: Bramble was just switched on in AutoFill. macOS drops a provider's suggestions while it
	 * is off, so the open vault's are sent again. Returns an unsubscribe.
	 */
	onProviderEnabled?(callback: () => void): () => void;
	/** Clear the pushed index (on lock). */
	clearIndex(lease?: unknown): Promise<void>;
	/**
	 * Mobile only: erase the OS credential provider's stored copy of the vault (the
	 * VEK-encrypted bundle, the password slot, passkeys, and registered identities).
	 * Called on vault DELETE, not on lock: `clearIndex` deliberately leaves the mirror
	 * in place so the provider can still unlock and fill on its own. Without this the
	 * bundle + slot outlive the vault as a self-contained, master-password-openable copy.
	 */
	clearProviderData?(): Promise<void>;
	/**
	 * Mobile only: an auto-lock timeout changed, the device's or a vault's own. The phone's
	 * autofill stays unlocked by the same one (auto-lock-minutes.ts). Absent where the phone
	 * provides no autofill.
	 */
	autoLockChanged?(): Promise<void>;

	/**
	 * iOS only: the generator settings, so the passwords the AutoFill extension makes (on a
	 * new-password field, or in its New login) follow them. Absent elsewhere.
	 */
	setGenerator?(settings: GeneratorSettings): Promise<void>;

	/**
	 * iOS only: what the AutoFill extension's sheets show of `vaultId` (vault-registry.ts,
	 * providerVault), sent again when it changes after the vault's copy was written. The extension
	 * takes it only for a vault it holds a copy of. Absent elsewhere.
	 */
	setVaultIdentity?(vaultId: string, shown: { name?: string; color?: VaultColor }): Promise<void>;

	/**
	 * Mobile only: whether the platform can actually render inline keyboard suggestions
	 * (iOS QuickType is always available; on Android it depends on the active keyboard, so
	 * the AOSP keyboard returns false). Settings hides the keyboard-suggestions control when
	 * this resolves false. Absent where there is no native provider.
	 */
	inlineSuggestionsAvailable?(): Promise<boolean>;

	/**
	 * Content-script-side: find matches for a page. `hasLogin`/`hasCard`/`hasOtp`
	 * say which field kinds the page exposes, so only the relevant lists are returned.
	 */
	query(
		hostname: string,
		opts: { hasLogin: boolean; hasCard: boolean; hasOtp: boolean },
	): Promise<QueryResult>;
	/** Resolve the fill payload for a chosen entry. */
	fetchFill(entryId: string): Promise<FillPayload>;
}
