import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import {
	AtSign,
	Camera,
	Check,
	ChevronDown,
	ChevronRight,
	Clock,
	Copy,
	Dices,
	Eye,
	EyeOff,
	Globe,
	History,
	KeyRound,
	ListFilter,
	Loader2,
	Lock,
	LockKeyhole,
	Plus,
	Settings,
	Smartphone,
	Tag,
	User,
	X,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useMemo, useState } from "react";
import { useFieldArray, useFormContext } from "react-hook-form";
import type { SubdomainMatchMode } from "../../adapters/autofill";
import { aliasErrorMessage, aliasSiteOf } from "../../aliases";
import { usePlatform } from "../../context/PlatformContext";
import { loginSite } from "../../entry-icons/builtin";
import { useAliasProvider } from "../../hooks/useAliasProvider";
import { usePasswordStrength } from "../../hooks/usePasswordStrength";
import { usePrefs } from "../../hooks/usePrefs";
import type {
	BreachStatus,
	LoginEntry,
	LoginEntryData,
	LoginRisk,
	PasskeyCredential,
	PasswordChange,
} from "../../hooks/useVault";
import { formatAgo, formatDate, formatDateTimeExact } from "../../util/format-date";
import { generate } from "../../util/password-gen";
import { isWeakScore, type StrengthScore } from "../../util/password-strength";
import { classifyScannedQr, parseTotp, type QrScanFailure, totpAt } from "../../util/totp";
import { isWebsite, launchableUrl, websiteParts } from "../../util/url";
import {
	appCertFromUri,
	appIdFromUri,
	extractHostname,
	isAppUri,
} from "../../vault/autofill-index";
import { isReservedRpId } from "../../vault/reserved-rp";
import { acceptedRisks, openRisks } from "../../vault/risk-acceptance";
import {
	pruneUrlMatches,
	type RegexRejectionReason,
	type UriMatchType,
	validateRegex,
} from "../../vault/uri-match";
import { OpenWebsiteLink } from "../components/OpenWebsiteLink";
import { PasswordGeneratorModal } from "../components/PasswordGeneratorModal";
import { TotpLine } from "../components/TotpCode";
import { AdvancedDisclosure } from "../components/ui/advanced-disclosure";
import { breakable } from "../components/ui/breakable";
import { Button } from "../components/ui/button";
import { ClickToCopy } from "../components/ui/click-to-copy";
import { FieldAction } from "../components/ui/field-action";
import { FormSectionAdd, FormSectionHeading } from "../components/ui/form-section";
import { NotesField } from "../components/ui/notes-field";
import { PasswordStrengthMeter } from "../components/ui/password-strength-meter";
import { SelectField } from "../components/ui/select-field";
import { SortRow } from "../components/ui/sort-row";
import { TextField } from "../components/ui/text-field";
import { cn } from "../components/ui/utils";
import { useDragReorder } from "../hooks/useDragReorder";
import { useRevealState } from "../hooks/useRevealState";
import { HttpWarning } from "../screens/VaultHealth/HttpWarning";
import {
	DetailField,
	DetailNotes,
	DetailValue,
	LargeTypeButton,
	NumberedChars,
} from "./DetailField";
import { NameRow } from "./icon";
import { LinkedApps } from "./linked-apps";
import { ToggleRow } from "./toggle-row";
import type { EntryDetailBodyProps, EntryFieldsProps, EntryMode, PasswordReport } from "./types";

/** The login form's value shape. (Custom fields are host-owned and shared across modes, so not listed here.) */
interface LoginFormValues {
	name: string;
	/** Wrapped so useFieldArray has stable per-row identity; `toEntry` collapses back to `urls` + `urlMatches`. */
	urls: { value: string; match?: UriMatchType }[];
	username: string;
	password: string;
	/** Authenticator key: an `otpauth://` URI or bare base32 setup key, stored verbatim. Empty string means no 2FA. */
	totp: string;
	notes: string;
	autofillEnabled: boolean;
	autoSubmit: boolean;
	subdomainMatch?: SubdomainMatchMode;
	/** Hosted passkeys; carried through the form (not edited here, only removed) so a
	 * save never drops them. Minted by the provider, not added from this form. */
	passkeys: PasskeyCredential[];
}

const MATCH_LABELS: Record<UriMatchType, ReturnType<typeof msg>> = {
	baseDomain: msg`Base domain`,
	host: msg`Host`,
	subdomain: msg`Subdomains`,
	exact: msg`Exact`,
	never: msg`Never`,
	startsWith: msg`Starts with`,
	regex: msg`Regular expression`,
};

function isAdvancedMatch(match: UriMatchType | undefined): boolean {
	return match === "startsWith" || match === "regex";
}

function isMoreOptionMatch(match: UriMatchType | undefined): boolean {
	return match === "exact" || match === "startsWith" || match === "regex";
}

function readUrlMatch(
	urlMatches: Readonly<Record<string, UriMatchType>> | undefined,
	url: string,
): UriMatchType | undefined {
	if (!urlMatches || typeof urlMatches !== "object" || !Object.hasOwn(urlMatches, url)) {
		return undefined;
	}
	const stored: unknown = urlMatches[url];
	return typeof stored === "string" && Object.hasOwn(MATCH_LABELS, stored)
		? (stored as UriMatchType)
		: undefined;
}

function regexErrorMessage(reason: RegexRejectionReason): string {
	switch (reason) {
		case "empty":
			return i18n._(msg`Enter a regular expression.`);
		case "syntax":
			return i18n._(msg`Invalid regular expression.`);
		case "nested-quantifier":
			return i18n._(msg`Pattern is too complex (nested quantifier).`);
		case "repeated-alternation":
			return i18n._(msg`Pattern is too complex (repeated alternation).`);
	}
}

interface MatchOption {
	value: UriMatchType | undefined;
	title: string;
	subtitle: string;
}

function MatchRadioOption({
	name,
	option,
	selected,
	onSelect,
}: {
	name: string;
	option: MatchOption;
	selected: boolean;
	onSelect: () => void;
}) {
	return (
		<label className="w-full flex items-start gap-2.5 py-1.5 text-start rounded-md hover:bg-muted/60 px-1.5 -mx-1.5 transition-colors cursor-pointer has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-tint-ink">
			<input type="radio" name={name} checked={selected} onChange={onSelect} className="sr-only" />
			<span
				aria-hidden
				className={cn(
					"mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors",
					selected ? "border-tint-ink bg-tint-ink" : "border-input-border bg-transparent",
				)}
			>
				{selected && <span className="h-1.5 w-1.5 rounded-full bg-background" />}
			</span>
			<span className="min-w-0 flex-1">
				<span className="block text-sm font-medium leading-tight text-foreground">
					{option.title}
				</span>
				<span className="block text-xs leading-tight text-muted-foreground mt-0.5">
					{option.subtitle}
				</span>
			</span>
		</label>
	);
}

function WebsiteUrlRow({
	value,
	match,
	urlError,
	currentSite,
	hasLegacySubdomainMatch,
	inputProps,
	onFillCurrentSite,
	onMatchChange,
	onRemove,
}: {
	value: string;
	match: UriMatchType | undefined;
	urlError: string | undefined;
	currentSite: string | null;
	hasLegacySubdomainMatch: boolean;
	inputProps: ReturnType<ReturnType<typeof useFormContext<LoginFormValues>>["register"]>;
	onFillCurrentSite: (site: string) => void;
	onMatchChange: (next: UriMatchType | undefined) => void;
	onRemove: () => void;
}) {
	const { t } = useLingui();
	const [open, setOpen] = useState(false);
	const [moreOpen, setMoreOpen] = useState(() => isMoreOptionMatch(match));
	const radioGroupName = useId();
	const errorId = useId();
	const hostLabel = extractHostname(value);

	const primaryOptions: MatchOption[] = hasLegacySubdomainMatch
		? [
				{
					value: undefined,
					title: t`Default`,
					subtitle: t`Uses the login's subdomain setting`,
				},
				{
					value: "baseDomain",
					title: t`Anywhere on the site`,
					subtitle: t`Subdomains too`,
				},
			]
		: [
				{
					value: undefined,
					title: t`Anywhere on the site`,
					subtitle: t`Subdomains too. The default.`,
				},
			];

	primaryOptions.push(
		{
			value: "host",
			title: t`On this host only`,
			subtitle: hostLabel ? t`Only ${hostLabel}` : t`Only this host`,
		},
		{
			value: "subdomain",
			title: t`This domain and its subdomains`,
			subtitle: hostLabel ? t`${hostLabel} and its subdomains` : t`This domain and subdomains`,
		},
		{
			value: "never",
			title: t`Never`,
			subtitle: hostLabel ? t`Not on ${hostLabel}` : t`Not on this site`,
		},
	);

	const moreOptions: MatchOption[] = [
		{
			value: "exact",
			title: t`On this exact address`,
			subtitle: t`Nowhere else on the site`,
		},
		{
			value: "startsWith",
			title: t`On addresses that start with this`,
			subtitle: t`Such as the pages under it`,
		},
		{
			value: "regex",
			title: t`On addresses matching a pattern`,
			subtitle: t`Regular expression`,
		},
	];

	const select = (next: UriMatchType | undefined) => {
		onMatchChange(next);
		if (isMoreOptionMatch(next)) setMoreOpen(true);
	};

	const toggleOpen = () => {
		setOpen((prev) => {
			const next = !prev;
			if (next && isMoreOptionMatch(match)) setMoreOpen(true);
			return next;
		});
	};

	const tagLabel = match && MATCH_LABELS[match] ? i18n._(MATCH_LABELS[match]) : null;

	return (
		<div className="flex-1 min-w-0">
			<div className="flex gap-1 items-start">
				<div
					className={cn(
						"flex-1 min-w-0 rounded-lg border bg-input-background transition-[border-color,box-shadow] duration-150",
						urlError
							? "border-destructive focus-within:border-destructive focus-within:ring-1 focus-within:ring-destructive"
							: "border-input-border focus-within:border-tint-ink focus-within:ring-1 focus-within:ring-tint-ink",
					)}
				>
					<div className="flex items-center gap-2 ps-3 pe-1.5 py-2">
						<Globe className="w-4 h-4 text-muted-foreground shrink-0" />
						<input
							type={isAdvancedMatch(match) ? "text" : "url"}
							autoComplete="off"
							aria-label={t`Website URL`}
							placeholder={t`Website URL`}
							aria-invalid={Boolean(urlError) || undefined}
							aria-describedby={urlError ? errorId : undefined}
							className="min-w-0 flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground outline-none"
							{...inputProps}
						/>
						{currentSite && !value.trim() && (
							<FieldAction
								onClick={() => onFillCurrentSite(currentSite)}
								aria-label={t`Use current site`}
								title={t`Use ${currentSite}`}
							>
								<Plus className="w-4 h-4" />
							</FieldAction>
						)}
						{tagLabel && (
							<span className="shrink-0 inline-flex items-center px-1.5 py-0.5 rounded bg-muted text-2xs font-medium text-muted-foreground">
								{tagLabel}
							</span>
						)}
						<FieldAction
							aria-label={t`Match detection`}
							aria-expanded={open}
							onClick={toggleOpen}
							className={cn(
								"shrink-0",
								!match && !open && "text-muted-foreground hover:text-foreground",
							)}
						>
							<Settings className="w-4 h-4" />
						</FieldAction>
					</div>
					{open && (
						<div className="border-t border-border px-3 py-2.5 space-y-1.5">
							<p className="text-xs font-medium text-muted-foreground">{t`Offer this login`}</p>
							<div role="radiogroup" aria-label={t`Offer this login`} className="space-y-1">
								{primaryOptions.map((opt) => (
									<MatchRadioOption
										key={opt.value ?? "default"}
										name={radioGroupName}
										option={opt}
										selected={opt.value === match}
										onSelect={() => select(opt.value)}
									/>
								))}
							</div>
							<button
								type="button"
								aria-expanded={moreOpen}
								onClick={() => setMoreOpen((v) => !v)}
								className="w-full flex items-center gap-1.5 pt-1 text-start text-xs text-muted-foreground hover:text-foreground transition-colors"
							>
								{moreOpen ? (
									<ChevronDown className="w-3.5 h-3.5 shrink-0" />
								) : (
									<ChevronRight className="w-3.5 h-3.5 shrink-0" />
								)}
								<span className="font-medium text-foreground">{t`More options`}</span>
								<span>· {t`browser extension only`}</span>
							</button>
							{moreOpen && (
								<div role="radiogroup" aria-label={t`More options`} className="space-y-1 pt-0.5">
									{moreOptions.map((opt) => (
										<MatchRadioOption
											key={opt.value ?? "more"}
											name={radioGroupName}
											option={opt}
											selected={opt.value === match}
											onSelect={() => select(opt.value)}
										/>
									))}
								</div>
							)}
						</div>
					)}
				</div>
				<Button
					variant="ghost"
					size="none"
					onClick={onRemove}
					className="shrink-0 p-1.5 mt-2.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
					aria-label={t`Remove URL`}
				>
					<X className="w-4 h-4" />
				</Button>
			</div>
			{urlError && (
				<p id={errorId} className="text-xs text-destructive mt-1">
					{urlError}
				</p>
			)}
		</div>
	);
}

/** Alias-generation state. Unlike the password generator this can fail, and the reason is the
 * only thing that tells a user whether to fix a key, a plan or an allowance. */
type AliasFieldState = { kind: "idle" } | { kind: "busy" } | { kind: "error"; message: string };

/** QR-scan state. `failed` carries why, so the hint can say what actually happened. */
type TotpScanState =
	| { kind: "idle" }
	| { kind: "scanning" }
	| { kind: "failed"; failure: QrScanFailure; vendor?: string };

function LoginFields({ initialBreach, focusWebsite }: EntryFieldsProps) {
	const {
		register,
		control,
		watch,
		setValue,
		getValues,
		setFocus,
		trigger,
		clearErrors,
		formState: { errors },
	} = useFormContext<LoginFormValues>();
	const { shell } = usePlatform();
	const { prefs } = usePrefs();
	const { t } = useLingui();
	const [showPassword, setShowPassword] = useRevealState(false);
	const {
		fields: urlFields,
		append: appendUrl,
		remove: removeUrl,
		move: moveUrl,
	} = useFieldArray({ control, name: "urls" });
	const urlSort = useDragReorder(urlFields.length, moveUrl);
	const urlValues = watch("urls");
	useEffect(() => {
		if (focusWebsite !== undefined) setFocus(`urls.${focusWebsite}.value`);
	}, [focusWebsite, setFocus]);
	// Same origin a new login is seeded with; null off the extension and on non-web tabs.
	const [currentSite, setCurrentSite] = useState<string | null>(null);
	useEffect(() => {
		let cancelled = false;
		shell
			.getCurrentTabOrigin()
			.then((origin) => {
				if (!cancelled) setCurrentSite(origin);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [shell]);
	const fillCurrentSite = (index: number, site: string) => {
		setValue(`urls.${index}.value`, site, { shouldDirty: true });
		// The button unmounts once the row has a value, so hand focus to the field.
		setFocus(`urls.${index}.value`);
	};
	const [generatorOpen, setGeneratorOpen] = useState(false);
	const aliases = useAliasProvider();
	const [aliasState, setAliasState] = useState<AliasFieldState>({ kind: "idle" });
	const [totpScan, setTotpScan] = useState<TotpScanState>({ kind: "idle" });
	const [showTotp, setShowTotp] = useRevealState(false);
	// Password at mount, so the cached breach flag only applies while the user hasn't edited it.
	const [initialPassword] = useState(() => getValues("password"));
	const [hasLegacySubdomainMatch] = useState(() => getValues("subdomainMatch") !== undefined);

	const passkeys = watch("passkeys") ?? [];
	const removePasskey = (credentialId: string) =>
		setValue(
			"passkeys",
			passkeys.filter((p) => p.credentialId !== credentialId),
			{ shouldDirty: true },
		);

	const passwordValue = watch("password");
	const isBreached = initialBreach?.leaked === true && passwordValue === initialPassword;

	const applyPassword = (password: string) =>
		setValue("password", password, { shouldDirty: true, shouldValidate: true });

	// The icon skips the panel and generates from the settings it last saved, which is the
	// common case: the user has already decided what a password of theirs looks like.
	const regeneratePassword = async () => applyPassword(await generate(prefs.generator));

	// Generating an alias is not like generating a password: it creates a real record on the
	// user's provider account and spends their allowance, so it is click-only, it reports its
	// own failures, and there is no idle regenerate. See docs/email-aliases.md.
	const generateAlias = async () => {
		setAliasState({ kind: "busy" });
		try {
			// The site the alias is for, so it is identifiable in the provider's dashboard later and,
			// on SimpleLogin, legible in the address itself. The first URL is the entry's own idea of
			// where it is used; a name that is not a URL tells us nothing a provider can use.
			const site = aliasSiteOf(getValues("urls")?.[0]?.value);
			setValue("username", await aliases.generate(site, getValues("name")), {
				shouldDirty: true,
				shouldValidate: true,
			});
			setAliasState({ kind: "idle" });
		} catch (e) {
			setAliasState({ kind: "error", message: aliasErrorMessage(e) });
		}
	};

	// Accept a scanned QR only if it parses as a usable TOTP, so a stray QR can't land a junk key.
	const scanTotp = async () => {
		setTotpScan({ kind: "scanning" });
		try {
			const { uri, failure, vendor } = classifyScannedQr(await shell.scanQrFromActiveTab());
			if (uri) {
				setValue("totp", uri, { shouldDirty: true });
				setTotpScan({ kind: "idle" });
			} else {
				setTotpScan({ kind: "failed", failure: failure ?? "not-totp", vendor });
			}
		} catch {
			setTotpScan({ kind: "failed", failure: "not-found" });
		}
	};

	const scanHint = () => {
		if (totpScan.kind !== "failed") {
			return t`Scan the QR on a site's 2FA page, or paste an otpauth:// URI or setup key.`;
		}
		switch (totpScan.failure) {
			case "vendor-app":
				// The whole point of naming the app: the way out is a link the site
				// hides behind "Can't scan?" or similar, and nobody finds it by guessing.
				return t`That QR sets up ${totpScan.vendor ?? "another authenticator app"}, not Bramble. On the site, choose a different authenticator app, then scan the code it offers.`;
			case "migration":
				return t`That QR holds several accounts. Add each one from its own site instead.`;
			case "not-totp":
				return t`That QR isn't an authenticator setup code. Open the site's 2FA page, or paste the setup key.`;
			default:
				return t`No QR code found on the page. Make sure it's visible, then retry, or paste the setup key.`;
		}
	};

	return (
		<>
			<NameRow>
				<TextField
					label={t`Name`}
					type="text"
					startAdornment={<Tag className="w-4 h-4" />}
					{...register("name")}
				/>
			</NameRow>

			<div>
				<FormSectionHeading
					title={<Trans>Websites</Trans>}
					action={
						<FormSectionAdd onClick={() => appendUrl({ value: "" })}>
							<Trans>Add URL</Trans>
						</FormSectionAdd>
					}
				/>

				{urlFields.length > 0 ? (
					<div ref={urlSort.listRef} className="relative -my-1">
						{urlFields.map((field, index) => {
							const value = urlValues?.[index]?.value ?? "";
							const match = urlValues?.[index]?.match;
							const app = isAppUri(value);
							const urlError = errors.urls?.[index]?.value?.message;
							return (
								<SortRow
									key={field.id}
									sort={urlSort}
									index={index}
									name={value.trim() || `${t`Website URL`} ${index + 1}`}
									fixed={urlFields.length < 2}
									className={cn("gap-1 py-1", app ? "items-center" : "items-start")}
									handleClassName={app ? undefined : "mt-3.5"}
								>
									{app ? (
										<>
											<div className="flex-1 min-w-0">
												<TextField
													label={
														appCertFromUri(value)
															? `${t`Linked app`}: ${appIdFromUri(value)}`
															: t`Linked app`
													}
													type="url"
													autoComplete="off"
													startAdornment={<Smartphone className="w-4 h-4" />}
													{...register(`urls.${index}.value`)}
												/>
											</div>
											<Button
												variant="ghost"
												size="none"
												onClick={() => removeUrl(index)}
												className="shrink-0 p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
												aria-label={t`Remove URL`}
											>
												<X className="w-4 h-4" />
											</Button>
										</>
									) : (
										<WebsiteUrlRow
											value={value}
											match={match}
											urlError={urlError}
											currentSite={currentSite}
											hasLegacySubdomainMatch={hasLegacySubdomainMatch}
											inputProps={register(`urls.${index}.value`, {
												validate: (val) => {
													const typed = (val ?? "").trim();
													if (getValues(`urls.${index}.match`) !== "regex") {
														// An empty row is dropped on save.
														if (!typed || isWebsite(typed)) return true;
														return t`Enter a website, like example.com`;
													}
													const reason = validateRegex(typed);
													return reason ? regexErrorMessage(reason) : true;
												},
											})}
											onFillCurrentSite={(site) => fillCurrentSite(index, site)}
											onMatchChange={(next) => {
												setValue(`urls.${index}.match`, next, { shouldDirty: true });
												if (next === "regex") {
													void trigger(`urls.${index}.value`);
												} else {
													clearErrors(`urls.${index}.value`);
												}
											}}
											onRemove={() => removeUrl(index)}
										/>
									)}
								</SortRow>
							);
						})}
					</div>
				) : (
					<p className="text-xs text-muted-foreground">
						<Trans>Add the websites this login covers.</Trans>
					</p>
				)}
				<p aria-live="polite" className="sr-only">
					{urlSort.announcement}
				</p>
			</div>

			{/* The credential itself. Without a heading of their own these read as
			    children of the Websites group above: a headed group visually claims
			    everything under it until the next heading. */}
			<div>
				<FormSectionHeading title={<Trans>Details</Trans>} />
				<div className="space-y-3">
					<div>
						<TextField
							label={t`Username or email`}
							type="text"
							autoComplete="off"
							startAdornment={<User className="w-4 h-4" />}
							endAdornment={
								aliases.enabled ? (
									<FieldAction
										onClick={generateAlias}
										disabled={aliasState.kind === "busy"}
										aria-label={t`Generate email alias`}
									>
										{aliasState.kind === "busy" ? (
											<Loader2 className="w-4 h-4 animate-spin" />
										) : (
											<AtSign className="w-4 h-4" />
										)}
									</FieldAction>
								) : undefined
							}
							{...register("username")}
						/>
						{aliasState.kind === "error" && (
							// Plain text: part of this can be the provider's own message.
							<p className="mt-1.5 text-xs text-destructive">{aliasState.message}</p>
						)}
					</div>

					<div>
						<TextField
							label={t`Password`}
							type={showPassword ? "text" : "password"}
							autoComplete="off"
							startAdornment={<Lock className="w-4 h-4" />}
							endAdornment={
								<>
									<FieldAction onClick={regeneratePassword} aria-label={t`Generate password`}>
										<Dices className="w-4 h-4" />
									</FieldAction>
									<FieldAction
										onClick={() => setShowPassword(!showPassword)}
										aria-label={showPassword ? t`Hide password` : t`Show password`}
									>
										{showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
									</FieldAction>
								</>
							}
							{...register("password")}
						/>

						<PasswordStrengthMeter
							value={passwordValue}
							label={t`Password strength`}
							breached={isBreached}
							className="mt-2.5"
						/>

						<Button
							variant="secondary"
							size="sm"
							onClick={() => setGeneratorOpen(true)}
							className="mt-2.5 gap-2 text-sm"
						>
							<Dices className="w-4 h-4" />
							<Trans>Generate strong password</Trans>
						</Button>

						<PasswordGeneratorModal
							open={generatorOpen}
							onClose={() => setGeneratorOpen(false)}
							onUse={applyPassword}
						/>
					</div>

					<div>
						<TextField
							label={t`Authenticator key (TOTP)`}
							type={showTotp ? "text" : "password"}
							autoComplete="off"
							startAdornment={<Clock className="w-4 h-4" />}
							endAdornment={
								<>
									<FieldAction
										onClick={scanTotp}
										disabled={totpScan.kind === "scanning"}
										aria-label={t`Scan QR code from current webpage`}
										title={t`Scan authenticator QR code from current webpage`}
									>
										{totpScan.kind === "scanning" ? (
											<Loader2 className="w-4 h-4 animate-spin" />
										) : (
											<Camera className="w-4 h-4" />
										)}
									</FieldAction>
									<FieldAction
										onClick={() => setShowTotp((v) => !v)}
										aria-label={showTotp ? t`Hide authenticator key` : t`Show authenticator key`}
									>
										{showTotp ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
									</FieldAction>
								</>
							}
							{...register("totp")}
						/>
						<p
							className={`text-xs mt-1.5 ${
								totpScan.kind === "failed" ? "text-destructive" : "text-muted-foreground"
							}`}
						>
							{scanHint()}
						</p>
					</div>
				</div>
			</div>

			{passkeys.length > 0 && (
				<div>
					<FormSectionHeading title={<Trans>Passkeys</Trans>} />
					<div className="space-y-2">
						{passkeys.map((pk) => (
							<div
								key={pk.credentialId}
								className="flex items-center gap-2.5 ps-3 pe-1 py-1.5 rounded-xl bg-muted"
							>
								<KeyRound className="w-4 h-4 text-muted-foreground shrink-0" />
								<div className="min-w-0 flex-1">
									<div className="text-sm truncate">
										{pk.userName || pk.userDisplayName || pk.rpId}
									</div>
									<div className="text-xs text-muted-foreground truncate">
										{pk.rpId}
										{pk.createdAt ? ` · ${formatDate(pk.createdAt)}` : ""}
									</div>
								</div>
								<Button
									variant="ghost"
									size="none"
									onClick={() => removePasskey(pk.credentialId)}
									className="shrink-0 p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
									aria-label={t`Remove passkey`}
								>
									<X className="w-4 h-4" />
								</Button>
							</div>
						))}
					</div>
					<p className="text-xs text-muted-foreground mt-1.5">
						<Trans>Removing a passkey deletes it.</Trans>
					</p>
				</div>
			)}

			<NotesField label={t`Notes (optional)`} rows={3} autoGrow {...register("notes")} />

			<AdvancedDisclosure>
				<ToggleRow
					title={t`Enable autofill`}
					subtitle={t`Show this entry in the autofill dropdown.`}
					checked={watch("autofillEnabled")}
					onChange={(v) => setValue("autofillEnabled", v, { shouldDirty: true })}
				/>
				<ToggleRow
					title={t`Auto-submit after fill`}
					subtitle={t`Submit the form right after filling.`}
					checked={watch("autoSubmit")}
					onChange={(v) => setValue("autoSubmit", v, { shouldDirty: true })}
				/>
				{hasLegacySubdomainMatch && (
					<div>
						<SelectField label={t`Subdomain match`} {...register("subdomainMatch")}>
							<option value="etld1">{t`eTLD+1 (default, matches all subdomains)`}</option>
							<option value="exact">{t`Exact hostname (and port, if the URL has one)`}</option>
							<option value="subdomain">{t`This domain and its subdomains`}</option>
						</SelectField>
						<p className="text-xs text-muted-foreground mt-1.5">
							<Trans>Controls which URLs this entry will offer credentials for.</Trans>
						</p>
					</div>
				)}
			</AdvancedDisclosure>
		</>
	);
}

/** Live two-factor code for an entry's authenticator key: a detail row, copied as it reads. */
function TotpField({
	value,
	copied,
	copy,
}: {
	value: string;
	copied: string | null;
	copy: (label: string, value: string) => void;
}) {
	const { t } = useLingui();
	const parsed = useMemo(() => parseTotp(value), [value]);

	if (!parsed) {
		return (
			<div>
				<p className="text-xs text-muted-foreground">{t`Verification code`}</p>
				<p className="text-sm text-destructive">
					<Trans>This authenticator key is invalid and can't generate codes.</Trans>
				</p>
			</div>
		);
	}

	return (
		<DetailField
			label={t`Verification code`}
			copied={copied}
			copyName="totp"
			onCopy={() => copy("totp", totpAt(parsed.totp).code)}
		>
			<TotpLine totp={parsed.totp} />
		</DetailField>
	);
}

/**
 * Superseded passwords, newest first. Collapsed it is a one-line footnote saying when
 * the password last changed; expanded each row reveals and copies the old value, which
 * is what gets you back in while a slow IdP still expects it.
 */
function PasswordChangelogField({
	changelog,
	copied,
	copy,
}: {
	changelog: PasswordChange[];
	copied: string | null;
	copy: (label: string, value: string) => void;
}) {
	const { t } = useLingui();
	const [open, setOpen] = useState(false);
	const [revealed, setRevealed] = useRevealState<ReadonlySet<number>>(new Set());

	const toggleReveal = (i: number) => {
		setRevealed((prev) => {
			const next = new Set(prev);
			if (!next.delete(i)) next.add(i);
			return next;
		});
	};

	// Non-empty by construction: the caller renders this only when there is a row.
	const lastChangedAt = changelog[0]!.changedAt;

	return (
		<div className="space-y-1.5">
			{/* `link` keeps the cva base's inline-flex, so the row hugs its text instead of
			    stretching and centring the way a block-level flex button would. */}
			<Button
				variant="link"
				size="none"
				onClick={() => setOpen((v) => !v)}
				className="gap-1.5 text-xs"
				aria-expanded={open}
			>
				{open ? (
					<ChevronDown className="w-3 h-3 shrink-0" />
				) : (
					<ChevronRight className="w-3 h-3 shrink-0" />
				)}
				<History className="w-3 h-3 shrink-0" />
				<span className="truncate">
					{t`Password changed ${formatDateTimeExact(lastChangedAt)}`}
				</span>
			</Button>

			{open && (
				<div className="space-y-1.5">
					{changelog.map((change, i) => {
						const copyName = `password-changelog-${i}`;
						const isRevealed = revealed.has(i);
						return (
							<div
								// biome-ignore lint/suspicious/noArrayIndexKey: two rotations can share a timestamp; position disambiguates
								key={`${change.changedAt}-${i}`}
								className="flex items-center gap-2 px-3 py-2 rounded-md border border-border/50 bg-muted/20"
							>
								<ClickToCopy onCopy={() => copy(copyName, change.value)} className="flex-1 min-w-0">
									<DetailValue mono wrap={isRevealed}>
										{isRevealed ? change.value : "•".repeat(Math.min(change.value.length, 16))}
									</DetailValue>
									<span className="block text-2xs text-muted-foreground tabular-nums">
										{t`Replaced ${formatDateTimeExact(change.changedAt)}`}
									</span>
								</ClickToCopy>
								<Button
									variant="ghost"
									size="none"
									onClick={() => toggleReveal(i)}
									className="p-1.5 rounded-md"
									aria-label={isRevealed ? t`Hide previous password` : t`Show previous password`}
								>
									{isRevealed ? (
										<EyeOff className="w-3.5 h-3.5" />
									) : (
										<Eye className="w-3.5 h-3.5" />
									)}
								</Button>
								<Button
									variant="ghost"
									size="none"
									onClick={() => copy(copyName, change.value)}
									className="p-1.5 rounded-md"
									aria-label={t`Copy previous password`}
								>
									{copied === copyName ? (
										<Check className="w-3.5 h-3.5 text-primary" />
									) : (
										<Copy className="w-3.5 h-3.5" />
									)}
								</Button>
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
}

/** When the password was last checked, so "no breach found" can be told apart from "not checked". */
function BreachChecked({
	breach,
	check,
	onRetry,
}: {
	breach: BreachStatus | undefined;
	check: PasswordReport["breachCheck"];
	onRetry?: () => void;
}) {
	const { t } = useLingui();
	if (check === "failed") {
		return (
			<p className="flex items-center gap-1.5 text-xs text-muted-foreground">
				{t`Couldn't check for breaches`}
				{onRetry && (
					<Button variant="link" size="none" onClick={onRetry} className="text-xs underline">
						{t`Try again`}
					</Button>
				)}
			</p>
		);
	}
	let text: string;
	if (check === "checking") {
		text = t`Checking for breaches…`;
	} else if (!breach) {
		text = t`Not checked for breaches yet`;
	} else if (Date.now() - breach.checkedAt < 60_000) {
		text = t`Checked for breaches just now`;
	} else {
		const when = formatAgo(breach.checkedAt);
		text = t`Checked for breaches ${when}`;
	}
	return <p className="text-xs text-muted-foreground">{text}</p>;
}

/** The password's warnings, muted once accepted, with Accept risk or Warn me again on the right. */
function PasswordWarnings({
	login,
	score,
	report,
}: {
	login: LoginEntry;
	score: StrengthScore | null;
	report: PasswordReport;
}) {
	const { t } = useLingui();
	const leaked = login.breach?.leaked === true;
	const weak = score !== null && isWeakScore(score);
	const current: LoginRisk[] = [];
	if (leaked) current.push("breached");
	if (report.reusedBy > 0) current.push("reused");
	if (weak) current.push("weak");
	const accepted = acceptedRisks(login);
	const open = openRisks(login, current);
	const allAccepted = current.length > 0 && open.length === 0;
	const onSet = report.onSetAcceptedRisks;
	const toggle = onSet && (open.length > 0 || allAccepted) && (
		<Button
			variant="link"
			size="none"
			onClick={() => onSet(allAccepted ? [] : current)}
			className="ms-auto shrink-0 min-h-6 py-1 -my-1 text-2xs underline"
		>
			{allAccepted ? t`Warn me again` : t`Accept risk`}
		</Button>
	);
	const lines: ReactNode[] = [];
	if (weak) {
		const tone = accepted.has("weak") ? "text-muted-foreground" : "text-warning";
		lines.push(
			<p key="weak" className={cn("text-xs", tone)}>
				{t`Weak password`}
				{accepted.has("weak") && <RiskAcceptedMark />}
			</p>,
		);
	}
	if (report.reusedBy > 0) {
		lines.push(
			<ReusedBy
				key="reused"
				count={report.reusedBy}
				onShow={report.onShowReused}
				accepted={accepted.has("reused")}
			/>,
		);
	}
	if (leaked && accepted.has("breached")) {
		lines.push(
			<p key="breached" className="text-xs text-muted-foreground">
				{t`In a known data breach`}
				<RiskAcceptedMark />
			</p>,
		);
	}
	if (report.breachChecks) {
		lines.push(
			<BreachChecked
				key="checked"
				breach={login.breach}
				check={report.breachCheck}
				onRetry={report.onRetryBreachCheck}
			/>,
		);
	}
	if (lines.length === 0 && !toggle) return null;
	// Only the first line shares its row with the button, so the rest keep the full width.
	return (
		<>
			<div className="flex items-baseline gap-3">
				{lines[0]}
				{toggle}
			</div>
			{lines.slice(1)}
		</>
	);
}

/** Follows an accepted warning on its line. No-break spaces keep the parentheses on one line. */
function RiskAcceptedMark() {
	const { t } = useLingui();
	return ` ${t`(risk accepted)`.replaceAll(" ", "\u00a0")}`;
}

/** Other logins with the same password; the line itself lists them. */
function ReusedBy({
	count,
	onShow,
	accepted = false,
}: {
	count: number;
	onShow?: () => void;
	accepted?: boolean;
}) {
	const { t } = useLingui();
	const text =
		count === 1 ? t`Another login uses this password` : t`${count} other logins use this password`;
	const tone = accepted
		? "text-muted-foreground hover:text-foreground"
		: "text-warning hover:text-warning/80";
	if (!onShow) {
		return (
			<p className={cn("text-xs", tone)}>
				{text}
				{accepted && <RiskAcceptedMark />}
			</p>
		);
	}
	return (
		<Button
			variant="link"
			size="none"
			onClick={onShow}
			className={cn("min-h-6 py-1 -my-1 gap-1.5 text-start text-xs", tone)}
		>
			<ListFilter className="w-3 h-3 shrink-0" />
			<span>
				<span className="underline">{text}</span>
				{accepted && <RiskAcceptedMark />}
			</span>
		</Button>
	);
}

function LoginDetail({ entry, copied, copy, passwordReport: report }: EntryDetailBodyProps) {
	const login = entry as LoginEntry;
	const { t } = useLingui();
	const [showPassword, setShowPassword] = useRevealState(false);
	// Scored only where the report is shown; a conflict's versions say nothing about strength.
	const score = usePasswordStrength(report ? login.password : "");
	// With each one's place among all the URLs, linked apps included, as the edit form lists them.
	const websites = login.urls.flatMap((url, index) => (isAppUri(url) ? [] : [{ url, index }]));

	return (
		<>
			{websites.length > 0 && (
				<DetailField.Group label={websites.length > 1 ? t`Websites` : t`Website`}>
					{websites.map(({ url, index }, i) => {
						// Key combines URL with position so intentional duplicates (e.g. http vs https) don't collide.
						const copyName = websites.length === 1 ? "website" : `website-${i}`;
						const match = readUrlMatch(login.urlMatches, url);
						const href = match === "regex" ? null : launchableUrl(url);
						const [site, rest] = match === "regex" ? ["", url] : websiteParts(url);
						return (
							<DetailField.Item
								// biome-ignore lint/suspicious/noArrayIndexKey: index needed to disambiguate accidentally-duplicate URLs
								key={`${url}-${i}`}
								label={t`Website`}
								copied={copied}
								copyName={copyName}
								onCopy={() => copy(copyName, url)}
								extraAction={href && <OpenWebsiteLink href={href} entryId={entry.id} />}
								singleLine
							>
								<div className="flex items-center gap-2 text-sm min-w-0">
									{report?.onReviewWebsite && report.httpIndexes?.has(index) ? (
										<HttpWarning
											site={site}
											rest={rest}
											onReview={() => report.onReviewWebsite?.(index)}
										/>
									) : (
										<>
											<Globe className="w-4 h-4 text-muted-foreground shrink-0" />
											<span className="flex min-w-0" dir="ltr" title={url}>
												{site && <span className="shrink-0 max-w-full break-all">{site}</span>}
												{rest && <span className="truncate whitespace-nowrap">{rest}</span>}
											</span>
										</>
									)}
									{match && MATCH_LABELS[match] && (
										<span className="shrink-0 inline-flex items-center px-1.5 py-0.5 rounded bg-muted text-2xs text-muted-foreground">
											{i18n._(MATCH_LABELS[match])}
										</span>
									)}
								</div>
							</DetailField.Item>
						);
					})}
				</DetailField.Group>
			)}

			<LinkedApps uris={login.urls.filter(isAppUri)} copied={copied} copy={copy} />

			<DetailField
				label={t`Username`}
				copied={copied}
				copyName="username"
				onCopy={() => copy("username", login.username)}
			>
				<DetailValue>{login.username ? breakable(login.username) : "-"}</DetailValue>
			</DetailField>

			<div className="space-y-1.5">
				<DetailField
					label={t`Password`}
					copied={copied}
					copyName="password"
					onCopy={() => copy("password", login.password)}
					extraAction={
						<>
							<LargeTypeButton label={t`Password`} value={login.password} />
							<Button
								variant="ghost"
								size="none"
								onClick={() => setShowPassword((v) => !v)}
								className="p-1.5"
								aria-label={showPassword ? t`Hide password` : t`Show password`}
							>
								{showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
							</Button>
						</>
					}
				>
					<DetailValue mono wrap={showPassword}>
						{showPassword ? (
							<NumberedChars value={login.password} />
						) : (
							"•".repeat(Math.min(login.password.length, 16))
						)}
					</DetailValue>
				</DetailField>
				{report && login.password && (
					<>
						<PasswordWarnings login={login} score={score} report={report} />
						{report.onChangePassword && (
							<Button
								variant="primary"
								className="rounded-full min-h-10"
								onClick={report.onChangePassword}
							>
								<Trans>Change password</Trans>
								<LockKeyhole className="size-4" />
							</Button>
						)}
					</>
				)}
			</div>

			{login.passwordChangelog && login.passwordChangelog.length > 0 && (
				<PasswordChangelogField changelog={login.passwordChangelog} copied={copied} copy={copy} />
			)}

			{login.totp && <TotpField value={login.totp} copied={copied} copy={copy} />}

			{login.passkeys && login.passkeys.length > 0 && (
				<div className="space-y-1.5">
					<p className="text-xs text-muted-foreground">
						<Trans>Passkeys</Trans>
					</p>
					<div className="flex flex-wrap gap-1.5 pt-1">
						{login.passkeys.map((pk) => (
							<span
								key={pk.credentialId}
								className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-full bg-muted text-foreground"
								title={t`This login has a passkey`}
							>
								<KeyRound className="w-3 h-3" />
								{pk.userName || pk.userDisplayName || pk.rpId}
							</span>
						))}
					</div>
					{login.passkeys.some((pk) => isReservedRpId(pk.rpId)) && (
						<p className="text-xs text-muted-foreground">
							<Trans>Unlocks Bramble, so it isn't used to sign in</Trans>
						</p>
					)}
				</div>
			)}

			{login.notes && (
				<DetailNotes label={t`Notes`} value={login.notes} copied={copied} copy={copy} />
			)}
		</>
	);
}

/** A page's host without "www.", or "" when there is no usable URL. */
function siteName(url: string | undefined): string {
	if (!url) return "";
	try {
		return new URL(url).hostname.replace(/^www\./, "");
	} catch {
		return "";
	}
}

export const loginMode: EntryMode = {
	type: "login",
	get label() {
		return i18n._(msg`Login`);
	},
	get description() {
		return i18n._(msg`Add a new login`);
	},
	icon: Globe,

	emptyForm: ({ defaultUrl }) => ({
		// Seeded from the active tab when launched from a page: its URL, and its host as the name.
		name: siteName(defaultUrl),
		urls: defaultUrl ? [{ value: defaultUrl }] : [],
		username: "",
		password: "",
		totp: "",
		notes: "",
		customFields: [],
		autofillEnabled: true,
		autoSubmit: false,
		subdomainMatch: undefined,
		passkeys: [],
	}),

	toForm: (entry) => {
		const login = entry as LoginEntryData;
		return {
			name: login.name,
			urls: login.urls.map((value) => {
				const match = readUrlMatch(login.urlMatches, value);
				return match ? { value, match } : { value };
			}),
			username: login.username,
			password: login.password,
			totp: login.totp ?? "",
			notes: login.notes ?? "",
			autofillEnabled: login.autofillEnabled !== false,
			autoSubmit: login.autoSubmit === true,
			subdomainMatch: login.subdomainMatch,
			passkeys: login.passkeys ?? [],
		};
	},

	toEntry: (values) => {
		const v = values as LoginFormValues;
		// Drop blank rows so an empty input doesn't pollute the persisted list or knownHostnames.
		const urls: string[] = [];
		const rawMatches = Object.create(null) as Record<string, UriMatchType>;
		for (const row of v.urls) {
			const url = row.value.trim();
			if (url.length === 0) continue;
			urls.push(url);
			if (row.match) rawMatches[url] = row.match;
		}
		return {
			type: "login",
			name: v.name,
			urls,
			urlMatches: pruneUrlMatches(rawMatches, urls),
			username: v.username,
			password: v.password,
			totp: v.totp.trim() || undefined,
			notes: v.notes || undefined,
			// Persist only overrides that differ from defaults, keeping the encrypted payload minimal.
			autofillEnabled: v.autofillEnabled ? undefined : false,
			autoSubmit: v.autoSubmit ? true : undefined,
			subdomainMatch:
				v.subdomainMatch && v.subdomainMatch !== "etld1" ? v.subdomainMatch : undefined,
			// Carried through untouched (the form only removes); omit when empty.
			passkeys: v.passkeys?.length ? v.passkeys : undefined,
		};
	},

	Fields: LoginFields,
	Detail: LoginDetail,

	detailSubtitle: (entry) => (entry as LoginEntry).urls.find((url) => !isAppUri(url)) || undefined,

	detailAlert: (entry) =>
		(entry as LoginEntry).breach?.leaked === true &&
		!acceptedRisks(entry as LoginEntry).has("breached")
			? {
					title: i18n._(msg`This password appeared in a known data breach.`),
					body: i18n._(msg`Change it on the site.`),
				}
			: null,

	row: (entry) => {
		const login = entry as LoginEntry;
		// Offered only when the stored key actually parses: an unparseable one can't generate a
		// code, and the detail view already says so. A thunk, so the code is generated on click
		// rather than baked into a row projection that outlives its 30-second step.
		const parsedTotp = parseTotp(login.totp);
		return {
			icon: Globe,
			initials: login.name.substring(0, 2).toUpperCase(),
			secondary: login.username,
			copyItems: [
				{ label: i18n._(msg`username`), value: login.username },
				{ label: i18n._(msg`password`), value: login.password },
				...(parsedTotp
					? [
							{
								label: i18n._(msg`verification code`),
								value: () => totpAt(parsedTotp.totp).code,
							},
						]
					: []),
			],
			leaked: login.breach?.leaked === true,
			passkeys: login.passkeys?.length ?? 0,
			launchUrl:
				login.urls
					.filter((u) => readUrlMatch(login.urlMatches, u) !== "regex")
					.map(launchableUrl)
					.find((u) => u !== null) ?? undefined,
			site: loginSite(login),
		};
	},

	searchText: (entry) => {
		const login = entry as LoginEntry;
		// Include every URL so search hits on any covered site, not just the first.
		return `${login.username} ${login.urls.join(" ")}`.toLowerCase();
	},
};
