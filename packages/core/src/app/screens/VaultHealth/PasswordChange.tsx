import { Trans, useLingui } from "@lingui/react/macro";
import { ArrowLeft, Check, Copy, Dices, Eye, EyeOff } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { usePlatform } from "../../../context/PlatformContext";
import { usePrefs } from "../../../hooks/usePrefs";
import { type LoginEntry, type OpenedVersion, useVault } from "../../../hooks/useVault";
import { generate } from "../../../util/password-gen";
import { secureUrl } from "../../../util/url";
import { explicitUriMatch } from "../../../vault/uri-match";
import { EntryTile } from "../../components/EntryTile";
import { OpenWebsiteLink } from "../../components/OpenWebsiteLink";
import { Button } from "../../components/ui/button";
import { FieldAction } from "../../components/ui/field-action";
import { SelectField } from "../../components/ui/select-field";
import { TextField } from "../../components/ui/text-field";
import { useRevealState } from "../../hooks/useRevealState";
import { useSavePasswordChange } from "../../hooks/useSavePasswordChange";
import { Medallion } from "./Medallion";

/** The websites a password change can open, by place. A pattern isn't an address to open. */
export function secureSites(login: LoginEntry) {
	return login.urls.flatMap((address, index) => {
		const pattern = explicitUriMatch(address, login.urlMatches) === "regex";
		const site = pattern ? undefined : secureUrl(address);
		return site ? [{ index, site }] : [];
	});
}

function PasswordField({
	value,
	onEdit,
	onGenerate,
	busy,
	kind,
}: {
	value: string;
	onEdit?: (value: string) => void;
	onGenerate?: () => void;
	busy?: boolean;
	kind: "current" | "previous" | "new";
}) {
	const { t } = useLingui();
	const [shown, setShown] = useRevealState(false);
	const { clipboard } = usePlatform();
	const [feedback, setFeedback] = useState<"copied" | "failed">();
	const copy = async () => {
		try {
			await clipboard.copy(value);
			setFeedback("copied");
		} catch {
			setFeedback("failed");
		}
	};
	useEffect(() => {
		if (!feedback) return;
		const timer = setTimeout(() => setFeedback(undefined), 1500);
		return () => clearTimeout(timer);
	}, [feedback]);
	const label = {
		current: t`Current password`,
		previous: t`Previous password`,
		new: t`New password`,
	}[kind];
	const show = {
		current: t`Show current password`,
		previous: t`Show previous password`,
		new: t`Show new password`,
	}[kind];
	const hide = {
		current: t`Hide current password`,
		previous: t`Hide previous password`,
		new: t`Hide new password`,
	}[kind];
	const copyLabel = {
		current: t`Copy current password`,
		previous: t`Copy previous password`,
		new: t`Copy new password`,
	}[kind];
	return (
		<div className="text-start">
			<div className="flex items-center gap-1">
				<div className="flex-1 min-w-0">
					<TextField
						label={label}
						type={shown ? "text" : "password"}
						readOnly={!onEdit || busy}
						autoComplete="off"
						autoCorrect="off"
						autoCapitalize="none"
						spellCheck={false}
						value={value}
						onChange={onEdit && ((event) => onEdit(event.currentTarget.value))}
						endAdornment={
							<FieldAction
								aria-label={shown ? hide : show}
								title={shown ? hide : show}
								onClick={() => {
									setShown(!shown);
								}}
							>
								{shown ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
							</FieldAction>
						}
					/>
				</div>
				{onGenerate && (
					<FieldAction
						className="p-2"
						disabled={busy}
						aria-label={t`Generate password`}
						title={t`Generate password`}
						onClick={onGenerate}
					>
						<Dices className="size-4" />
					</FieldAction>
				)}
				{/* Not before it's saved: a site could end up with a password the vault never had. */}
				{!onEdit && (
					<FieldAction className="p-2" aria-label={copyLabel} title={copyLabel} onClick={copy}>
						{feedback === "copied" ? <Check className="size-4" /> : <Copy className="size-4" />}
					</FieldAction>
				)}
			</div>
			<span
				role="status"
				className={feedback === "failed" ? "text-xs text-destructive" : "sr-only"}
			>
				{feedback === "failed"
					? t`Could not copy the password.`
					: feedback === "copied"
						? t`Copied`
						: null}
			</span>
		</div>
	);
}

export type PasswordTask = {
	opened: OpenedVersion & { data: LoginEntry };
	initials?: string;
	site?: string;
};

type Saved = { previous: string; password: string };

export function PasswordChange({ task, close }: { task: PasswordTask; close: () => void }) {
	const { t } = useLingui();
	const { prefs, loaded } = usePrefs();
	const savePasswordChange = useSavePasswordChange();
	const { conflicts } = useVault();
	const { opened } = task;
	const login = opened.data;
	const sites = useMemo(() => secureSites(login), [login]);
	const [selected, setSelected] = useState(sites.length === 1 ? String(sites[0]!.index) : "");
	const site = sites.find((s) => String(s.index) === selected)?.site;
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState<"generate" | "save">();
	const [error, setError] = useState<"generate" | "save" | "gone">();
	const [saved, setSaved] = useState<Saved>();
	const started = useRef(false);
	const mounted = useRef(false);
	const scroller = useRef<HTMLDivElement>(null);
	// The saved screen starts at its title, not where the focused field had scrolled to.
	// biome-ignore lint/correctness/useExhaustiveDependencies: saved is the trigger
	useLayoutEffect(() => {
		if (scroller.current) scroller.current.scrollTop = 0;
	}, [saved]);
	const focusTitle = useCallback(
		(node: HTMLHeadingElement | null) => node?.focus({ preventScroll: true }),
		[],
	);
	const regenerate = useCallback(async () => {
		setBusy("generate");
		setError(undefined);
		try {
			const next = await generate(prefs.generator);
			if (mounted.current) setPassword(next);
		} catch {
			if (mounted.current) setError("generate");
		} finally {
			if (mounted.current) setBusy(undefined);
		}
	}, [prefs.generator]);
	useLayoutEffect(() => {
		mounted.current = true;
		if (loaded && !started.current) {
			started.current = true;
			void regenerate();
		}
		return () => {
			mounted.current = false;
		};
	}, [loaded, regenerate]);
	if (!loaded) return null;
	const same = password === login.password;
	const save = async () => {
		if (!password || same || busy) return;
		setBusy("save");
		setError(undefined);
		try {
			const { id, ...kept } = login;
			const exists = await savePasswordChange(id, { ...kept, password }, opened);
			if (!mounted.current) return;
			if (exists) setSaved({ previous: login.password, password });
			else setError("gone");
		} catch {
			if (mounted.current) setError("save");
		} finally {
			if (mounted.current) setBusy(undefined);
		}
	};
	return (
		<main
			aria-label={saved ? t`Password saved` : t`Change password`}
			className="@container flex flex-1 min-w-0 w-full max-w-[502px] mx-auto flex-col min-h-0 [overflow-wrap:anywhere]"
			onKeyDown={(event) => {
				if (
					event.key === "Escape" &&
					!event.defaultPrevented &&
					busy !== "save" &&
					event.currentTarget.contains(event.target as Node)
				) {
					event.preventDefault();
					event.stopPropagation();
					close();
				}
			}}
		>
			<div className="px-4 pt-3 @[421px]:px-6 @[421px]:pt-5 shrink-0">
				<Button
					variant="text"
					size="none"
					className="text-sm py-1"
					disabled={busy === "save"}
					onClick={close}
				>
					<ArrowLeft className="size-4" />
					<Trans>Back</Trans>
				</Button>
			</div>
			<div
				ref={scroller}
				className="min-h-0 flex-1 overflow-y-auto px-4 @[421px]:px-6 py-2 max-[659px]:pb-[min(50dvh,240px)] max-[659px]:scroll-pb-[min(50dvh,240px)]"
			>
				<div className="mx-auto text-center">
					<Medallion>
						<EntryTile
							name={login.name}
							icon={login.icon}
							site={task.site}
							className="relative grid place-items-center size-[60%] rounded-full font-heading text-xl [&.entry-icon]:bg-transparent! [&.entry-icon]:text-tint-ink!"
						>
							{task.initials}
						</EntryTile>
					</Medallion>
					<h2
						ref={focusTitle}
						key={saved ? "saved" : "proposal"}
						className="font-heading text-2xl mt-2 outline-none"
						tabIndex={-1}
					>
						{saved ? <Trans>Password saved</Trans> : <Trans>Change password</Trans>}
					</h2>
					<p className="text-sm text-muted-foreground mt-1">
						{login.name}
						{login.username && (
							<>
								{" "}
								· <bdi>{login.username}</bdi>
							</>
						)}
					</p>
					<div className="mt-4 space-y-3 text-start">
						{sites.length > 1 && (
							<SelectField
								label={t`Website`}
								value={selected}
								onChange={(event) => setSelected(event.currentTarget.value)}
							>
								<option value="" disabled>{t`Choose a secure website`}</option>
								{sites.map(({ site, index }) => (
									<option key={index} value={index}>
										{t`Website ${index + 1}`} · {site.host}
									</option>
								))}
							</SelectField>
						)}
						{saved && site && (
							<p className="text-center text-sm">
								<bdi>{site.origin}</bdi>
							</p>
						)}
						{saved ? (
							<>
								<PasswordField kind="previous" value={saved.previous} />
								<PasswordField kind="new" value={saved.password} />
							</>
						) : (
							<>
								<PasswordField kind="current" value={login.password} />
								<PasswordField
									kind="new"
									value={password}
									onEdit={(value) => {
										setPassword(value);
										setError(undefined);
									}}
									onGenerate={regenerate}
									busy={!!busy}
								/>
							</>
						)}
					</div>
				</div>
			</div>
			<div className="shrink-0 max-h-[48%] overflow-y-auto px-4 @[421px]:px-6 pt-2 pb-4">
				{error && (
					<p role="alert" className="mb-2 text-sm text-destructive">
						{error === "generate"
							? t`Could not generate a password. Try again or enter one.`
							: error === "gone"
								? t`This login changed or is unavailable.`
								: t`Could not save the password. Try again.`}
					</p>
				)}
				{saved && conflicts.has(login.id) && (
					<p role="status" className="mb-2 text-sm text-muted-foreground">
						<Trans>This login has a sync conflict.</Trans>
					</p>
				)}
				{!saved && same && (
					<p role="status" className="mb-2 text-sm text-muted-foreground">
						<Trans>This is the current password. Enter a new one.</Trans>
					</p>
				)}
				<div className="flex gap-2 text-large:flex-col-reverse">
					{saved ? (
						<>
							<Button
								variant={site ? "secondary" : "primary"}
								className="flex-1 min-w-0 min-h-12 px-2 rounded-full"
								onClick={close}
							>
								<Trans>Done</Trans>
							</Button>
							{site && <OpenWebsiteLink href={site.href} withLabel />}
						</>
					) : (
						<Button
							variant="primary"
							className="flex-1 min-h-12 px-2 rounded-full"
							disabled={!password || same || !!busy || error === "gone"}
							onClick={save}
						>
							{busy === "save" ? <Trans>Saving…</Trans> : <Trans>Save password</Trans>}
						</Button>
					)}
				</div>
			</div>
		</main>
	);
}
