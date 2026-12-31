import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { useNavigate } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, Globe, LockKeyhole, Shield, TriangleAlert } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { type Entry, type LoginEntry, useVault } from "../../../hooks/useVault";
import { launchableUrl } from "../../../util/url";
import { isClean } from "../../../vault/health";
import { hasLivePassword } from "../../../vault/password-reuse";
import { EntryTile } from "../../components/EntryTile";
import { Button } from "../../components/ui/button";
import { Modal } from "../../components/ui/modal";
import { cn } from "../../components/ui/utils";
import { reducedMotion } from "../../display";
import { useVaultHealth } from "../../hooks/useVaultHealth";
import { Findings } from "./Findings";
import { Medallion } from "./Medallion";
import { PasswordChange, type PasswordTask, secureSites } from "./PasswordChange";
import { type ReviewRun, type ReviewTarget, reviewResult, reviewTargets } from "./review";

function WebsiteFinding({ target }: { target: ReviewTarget & { index: number } }) {
	const { entries } = useVault();
	const { id, index } = target;
	const entry = entries.find((e) => e.id === id);
	const site = entry?.type === "login" ? entry.urls[index] : undefined;
	const href = site && launchableUrl(site);
	return (
		<div className="text-start text-sm tracking-tight space-y-1">
			<p className="text-warning">
				<Trans>Unsecured website</Trans>
			</p>
			<p>
				<Trans>Website {index + 1}</Trans> · <bdi>{href && new URL(href).host}</bdi>
			</p>
		</div>
	);
}

const wave = `M4 9${" q 5 -8 10 0 t 10 0".repeat(20)}`;
function Ribbon({ done, total }: { done: number; total: number }) {
	const { t } = useLingui();
	return (
		<svg
			className="w-full h-[17px] mt-3 mb-3.5 [@media(max-height:660px)]:my-1.5 rtl:-scale-x-100"
			viewBox="0 0 408 18"
			preserveAspectRatio="none"
			role="progressbar"
			aria-label={t`Review progress`}
			aria-valuenow={done}
			aria-valuemin={0}
			aria-valuemax={total}
			aria-valuetext={t`${done} of ${total}`}
			fill="none"
			strokeLinecap="round"
		>
			<path d={wave} className="stroke-border" strokeWidth={4} />
			<path
				d={wave}
				className="stroke-tint-ink motion-safe:transition-[stroke-dasharray] duration-200"
				pathLength={100}
				strokeWidth={5}
				strokeDasharray={`${total ? (100 * done) / total : 0} 100`}
			/>
			<circle cx={404} cy={9} r={4} className="fill-tint-ink" />
		</svg>
	);
}

function Results({ run }: { run: ReviewRun }) {
	const { t } = useLingui();
	const navigate = useNavigate();
	const { dispatch, report, stamps, rows } = useVaultHealth();
	const { updated, remaining, accepted, pending } = reviewResult(
		run,
		report,
		stamps,
		(id) => rows.get(id)?.archived === false,
	);
	const clean = isClean(report);
	const skipped = run.skipped.length;
	const sites = report.http.length;
	const count = report.atRiskIds.size;
	const next = remaining ? run.scope : count ? "all" : sites ? "http" : undefined;
	const title = remaining
		? t`Still to review`
		: pending
			? t`Checks pending`
			: clean
				? t`No active warnings`
				: t`Review complete`;
	const finish = (category?: "accepted") => {
		dispatch({ type: "finish" });
		void navigate({
			to: "/vault/health",
			search: (prev) => ({ ...prev, category }),
			replace: true,
		});
	};
	const primary = skipped
		? t`Review skipped`
		: remaining
			? t`Review remaining`
			: count
				? t`Continue review`
				: sites
					? t`Review websites`
					: report.accepted.size
						? t`Accepted risks`
						: null;
	const proceed = () => {
		if (skipped) dispatch({ type: "review-skipped", targets: run.skipped });
		else if (next)
			dispatch({ type: "start", scope: next, targets: reviewTargets(report, next, stamps) });
		else finish("accepted");
	};
	return (
		<>
			<div className="flex-1 min-h-0 overflow-y-auto px-4 pt-5 @[421px]:pt-9 text-center">
				{clean ? (
					<Medallion />
				) : (
					<div
						className={cn(
							"grid place-items-center size-[78px] mx-auto rounded-[46%_54%_50%_48%]",
							remaining ? "bg-warning/10 text-warning" : "bg-muted text-muted-foreground",
						)}
					>
						{remaining ? <TriangleAlert className="size-9" /> : <Shield className="size-9" />}
					</div>
				)}
				<h2
					className="font-heading text-2xl @[421px]:text-3xl mt-3 text-balance outline-none"
					tabIndex={-1}
				>
					{title}
				</h2>
				<div className="text-sm mt-2 space-y-1 text-muted-foreground">
					{remaining > 0 &&
						(run.scope === "http" ? (
							<Plural value={remaining} one="# unsecured website" other="# unsecured websites" />
						) : (
							<Plural
								value={remaining}
								one="# login still at risk"
								other="# logins still at risk"
							/>
						))}
					{!remaining && count > 0 && (
						<p>
							<Plural value={count} one="# login still at risk" other="# logins still at risk" />
						</p>
					)}
					{sites > 0 && run.scope !== "http" && (
						<p>
							<Plural value={sites} one="# unsecured website" other="# unsecured websites" />
						</p>
					)}
					{run.newCount > 0 && (
						<p>
							<Plural
								value={run.newCount}
								one="# new risk since this review started"
								other="# new risks since this review started"
							/>
						</p>
					)}
					{pending && <p>{t`Password checks incomplete`}</p>}
					{!report.enabled && report.passwordCount > 0 && <p>{t`Breach checks disabled`}</p>}
					{!next && report.accepted.size > 0 && (
						<p>
							<Trans>Accepted risks</Trans> · {report.accepted.size}
						</p>
					)}
				</div>
			</div>
			<div className="shrink-0 max-h-[50%] overflow-y-auto p-4 @[421px]:px-6 space-y-3">
				<div className="flex gap-3 items-center text-large:flex-wrap">
					<Button
						variant={primary ? "link" : "primary"}
						className={cn("min-h-[48px] px-2", !primary && "flex-1 rounded-full")}
						onClick={() => finish()}
					>
						<Trans>Vault Health</Trans>
					</Button>
					{primary && (
						<Button
							variant="primary"
							className="flex-1 min-h-[48px] px-2 rounded-full"
							onClick={proceed}
						>
							{primary}
							<ChevronRight className="size-4 @max-[421px]:hidden" />
						</Button>
					)}
				</div>
				<dl
					className={cn(
						"grid gap-x-3 gap-y-1 text-center tabular-nums",
						run.scope === "http" ? "grid-cols-3" : "grid-cols-2 @[336px]:grid-cols-4",
					)}
				>
					{[
						[t`Updated`, updated],
						[t`Skipped`, skipped],
						// An address can't be accepted.
						...(run.scope === "http" ? [] : [[t`Accepted`, accepted]]),
						[t`Remaining`, remaining],
					].map(([label, value]) => (
						<div key={label} className="flex flex-col-reverse justify-end px-1 py-1">
							<dt className="text-xs text-muted-foreground">{label}</dt>
							<dd className="font-heading text-xl">{value}</dd>
						</div>
					))}
				</dl>
			</div>
		</>
	);
}

// Several logins on this site: ask which queued account to change before generating anything.
function accountChoices(entries: readonly Entry[], run: ReviewRun, current: LoginEntry) {
	const origins = new Set(secureSites(current).map(({ site }) => site.origin));
	if (!origins.size) return;
	const queued = new Set(run.queue.map((target) => target.id));
	const matches = entries.filter(
		(entry): entry is LoginEntry =>
			hasLivePassword(entry) && secureSites(entry).some(({ site }) => origins.has(site.origin)),
	);
	if (matches.length > 1) return matches.filter((e) => queued.has(e.id));
}

export function Review({ run }: { run: ReviewRun }) {
	const { t } = useLingui();
	const { rows, dispatch, notices } = useVaultHealth();
	const navigate = useNavigate();
	const target = run.queue[0];
	const { openVersion, entries, conflicts, entryStamps } = useVault();
	const [task, setTask] = useState<PasswordTask>();
	const [choose, setChoose] = useState<string>();
	const [unavailable, setUnavailable] = useState(false);
	const close = useCallback(() => setTask(undefined), []);
	const startChange = (id: string) => {
		const opened = openVersion(id),
			row = rows.get(id);
		if (
			opened?.data.type !== "login" ||
			opened.data.archivedAt !== undefined ||
			!opened.data.password ||
			conflicts.has(id) ||
			!row ||
			!run.queue.some((target) => target.id === id)
		) {
			setUnavailable(true);
			setChoose(undefined);
			return;
		}
		if (!accounts && accountChoices(entries, run, opened.data)) {
			setChoose(id);
			return;
		}
		setUnavailable(false);
		setChoose(undefined);
		setTask({ opened: { ...opened, data: opened.data }, initials: row.initials, site: row.site });
	};
	const choosing =
		choose && choose === target?.id ? entries.find((e) => e.id === choose) : undefined;
	const accounts = choosing?.type === "login" ? accountChoices(entries, run, choosing) : undefined;
	const total = run.passSize;
	const scope = {
		all: t`All risks`,
		weak: t`Weak passwords`,
		breached: t`Breached passwords`,
		reused: t`Reused passwords`,
		http: t`Unsecured websites`,
	}[run.scope];
	const position = total - run.queue.length + 1;
	const skipped = run.skipped.length;
	const pause = () => dispatch({ type: "pause" });
	const enter = useCallback((node: HTMLElement | null) => {
		if (!node) return;
		// The next one comes in from the side reading goes towards.
		const from = document.documentElement.dir === "rtl" ? -13 : 13;
		if (!reducedMotion())
			node.animate?.(
				[
					{ opacity: 0.45, transform: `translateX(${from}px)` },
					{ opacity: 1, transform: "translateX(0)" },
				],
				{ duration: 205, easing: "cubic-bezier(.2,.7,.2,1)" },
			);
	}, []);
	const page = useRef<HTMLElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a run, task or notice change is when a focused control can go
	useLayoutEffect(() => {
		const node = page.current;
		if (!node) return;
		// Keep a mounted Skip focused; otherwise focus the next title or results.
		if (document.activeElement === document.body || !document.activeElement?.isConnected)
			node.querySelector("h2")?.focus({ preventScroll: true });
	}, [run, task, notices.length]);
	const item = target && rows.get(target.id);
	const stamp = target?.index === undefined ? undefined : entryStamps.get(target.id);
	if (task) return <PasswordChange task={task} close={close} />;
	return (
		<main
			className="@container flex flex-1 min-w-0 w-full max-w-[502px] mx-auto flex-col min-h-0 [overflow-wrap:anywhere] outline-none"
			aria-label={t`Review risks`}
			tabIndex={-1}
			ref={page}
			onKeyDown={(e) => {
				if (
					e.key === "Escape" &&
					!e.defaultPrevented &&
					e.currentTarget.contains(e.target as Node)
				) {
					e.preventDefault();
					pause();
				}
			}}
		>
			<div className="px-4 pt-3 @[421px]:px-6 @[421px]:pt-6 [@media(max-height:660px)]:pt-1.5 shrink-0">
				{target && item ? (
					<div className="flex flex-wrap items-center justify-between gap-1 text-sm @max-[361px]:text-xs">
						<Button
							variant="text"
							size="none"
							className="text-[length:inherit] py-1 gap-1"
							onClick={pause}
						>
							<ChevronLeft className="size-4" />
							<Trans>Pause review</Trans>
						</Button>
						<span className="tabular-nums text-muted-foreground" aria-live="polite">
							<Trans>
								<b className="text-foreground text-base">{position}</b> of {total}
							</Trans>
							{skipped > 0 && (
								<>
									{" "}
									· <Plural value={skipped} one="# skipped" other="# skipped" />
								</>
							)}
							{/* The login heading remounts per step, so its name is announced from here. */}
							<span className="sr-only"> · {item.name}</span>
						</span>
					</div>
				) : (
					<p className="text-sm font-medium italic text-muted-foreground">{scope}</p>
				)}
				<Ribbon done={total - run.queue.length} total={total} />
				{target && run.scope !== "all" && (
					<p className="mb-2 font-semibold text-center text-sm">{scope}</p>
				)}
			</div>
			{!target || !item ? (
				<Results run={run} />
			) : (
				<>
					<div
						className="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none] px-[15px] @[421px]:px-6 pb-3 max-[659px]:pb-[min(50dvh,240px)] max-[659px]:scroll-pb-[min(50dvh,240px)]"
						key={target.key}
					>
						<div ref={enter} className="text-center">
							<Medallion>
								<EntryTile
									name={item.name}
									icon={item.savedIcon}
									site={item.site}
									className="relative grid place-items-center size-[60%] rounded-full font-heading text-xl [&.entry-icon]:bg-transparent! [&.entry-icon]:text-tint-ink!"
								>
									{item.initials}
								</EntryTile>
							</Medallion>
							<h2
								className="font-heading text-2xl @[421px]:text-3xl mt-2 tracking-tight leading-tight [@media(max-height:660px)]:mt-1 [@media(max-height:660px)]:text-xl outline-none"
								tabIndex={-1}
							>
								{item.name}
							</h2>
							{item.secondary && (
								<p className="text-sm text-muted-foreground mt-1">{item.secondary}</p>
							)}
							<div className="mt-3 @[421px]:mt-5 [@media(max-height:660px)]:mt-2">
								{target.index === undefined ? (
									<Findings id={target.id} />
								) : (
									<WebsiteFinding target={{ ...target, index: target.index }} />
								)}
							</div>
						</div>
					</div>
					{unavailable && (
						<p role="alert" className="px-4 text-sm text-destructive text-center">
							<Trans>This login changed or is unavailable.</Trans>
						</p>
					)}
					<Modal open={!!accounts} onClose={() => setChoose(undefined)}>
						<div className="p-5 space-y-3 [overflow-wrap:anywhere]">
							<h2 className="text-lg">
								<Trans>Choose the account to change</Trans>
							</h2>
							{accounts?.map((account) => (
								<Button
									key={account.id}
									fullWidth
									className="flex-col gap-1"
									onClick={() => startChange(account.id)}
								>
									{account.name}
									<bdi className="text-xs text-muted-foreground">{account.username}</bdi>
								</Button>
							))}
							<Button variant="text" onClick={() => setChoose(undefined)}>
								<Trans>Cancel</Trans>
							</Button>
						</div>
					</Modal>
					<div className="shrink-0 flex flex-wrap gap-2.5 px-4 @[421px]:px-6 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))] @[421px]:pt-4 @[421px]:pb-[max(1.25rem,env(safe-area-inset-bottom))] [@media(max-height:660px)]:py-2.5">
						<Button
							variant="secondary"
							className="min-w-fit grow basis-[26%] min-h-[48px] px-1 gap-1 rounded-full [overflow-wrap:normal]"
							onClick={() => {
								setUnavailable(false);
								dispatch({ type: "skip", target });
							}}
						>
							<Trans>Skip</Trans>
							<ChevronRight className="size-4 text-large:hidden" />
						</Button>
						<Button
							variant="primary"
							className="grow-[3] basis-[60%] min-w-fit min-h-[48px] px-2 rounded-full text-large:flex-wrap [overflow-wrap:normal]"
							onClick={() =>
								target.index === undefined
									? startChange(target.id)
									: void navigate({
											to: "/vault/$entryId/edit",
											params: { entryId: target.id },
											search: true,
											state: { website: stamp && { index: target.index, stamp } },
										})
							}
						>
							{target.index === undefined ? (
								<>
									<Trans>Change password</Trans>
									<LockKeyhole className="size-4 @max-[421px]:hidden" />
								</>
							) : (
								<>
									<Trans>Review address</Trans>
									<Globe className="size-4 @max-[421px]:hidden" />
								</>
							)}
						</Button>
					</div>
				</>
			)}
		</main>
	);
}
