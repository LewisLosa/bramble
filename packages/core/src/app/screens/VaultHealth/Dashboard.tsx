import { plural } from "@lingui/core/macro";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { ChevronRight } from "lucide-react";
import { useContext } from "react";
import { formatAgo } from "../../../util/format-date";
import { breachProgress, healthStatus, isClean, type VaultHealth } from "../../../vault/health";
import { BrambleGlyph } from "../../components/BrambleGlyph";
import { Button } from "../../components/ui/button";
import { cn } from "../../components/ui/utils";
import { BreachSweepContext } from "../../hooks/useBreachSweep";
import { useVaultHealth } from "../../hooks/useVaultHealth";
import { acceptedCount } from "./Category";
import { Medallion } from "./Medallion";
import type { ReviewScope } from "./review";

// Twelve shallow waves, with progress starting at twelve o'clock.
const ring = Array.from({ length: 241 }, (_, i) => {
	const angle = (i * Math.PI) / 120;
	const radius = 70 + 2.35 * Math.cos(12 * angle);
	return `${i ? "L" : "M"}${(85 + radius * Math.sin(angle)).toFixed(2)} ${(85 - radius * Math.cos(angle)).toFixed(2)}`;
}).join("");

function Dial({ report, clean }: { report: VaultHealth; clean: boolean }) {
	const total = report.passwordCount;
	const count = report.atRiskIds.size;
	if (!total) return null;
	return (
		<div className="grid place-items-center w-[92px] @[356px]:w-[108px] @[381px]:w-[132px] @[521px]:w-[170px] shrink-0 aspect-square text-center tabular-nums">
			{clean ? (
				<Medallion large />
			) : (
				<>
					<svg
						aria-hidden="true"
						viewBox="0 0 170 170"
						fill="none"
						strokeWidth="11"
						className="col-start-1 row-start-1 size-full"
					>
						<path d={ring} className="stroke-border" />
						{count > 0 && (
							<path
								d={ring}
								pathLength="100"
								strokeDasharray={`${(100 * count) / total} 100`}
								strokeLinecap="round"
								className="stroke-tint-ink motion-safe:starting:[stroke-dasharray:0_100] motion-safe:transition-[stroke-dasharray] duration-500"
							/>
						)}
					</svg>
					<div className="col-start-1 row-start-1 max-w-[75%]">
						<strong className="block font-heading text-xl @[381px]:text-3xl @[521px]:text-4xl leading-none">
							{count}
						</strong>
						<span className="text-2xs @[381px]:text-xs text-muted-foreground text-large:sr-only">
							<Plural value={total} one="of # login" other="of # logins" />
						</span>
					</div>
				</>
			)}
		</div>
	);
}

export function CheckStatus({ report }: { report: VaultHealth }) {
	const { t } = useLingui();
	const state = breachProgress(report, useContext(BreachSweepContext).status);
	const { checked, passwordCount: total, lastChecked } = report;
	const progress = plural(total, {
		one: `${checked} of # checked`,
		other: `${checked} of # checked`,
	});
	const label = {
		off: t`Breach checks disabled`,
		pending: t`Breach checks pending`,
		running: t`Checking for breaches…`,
		halted: t`Breach checks stopped`,
		complete: progress,
	}[state];
	return (
		<footer className="relative flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-4 py-1.5 border-t border-border text-xs shrink-0">
			<span role="status" className="inline-flex gap-1.5 items-center">
				<span
					aria-hidden
					className={cn(
						"size-1.5 rounded-full shrink-0",
						state === "complete"
							? "bg-success"
							: state === "halted"
								? "bg-warning"
								: state === "running"
									? "bg-tint-ink"
									: "bg-muted-foreground",
					)}
				/>
				{label}
			</span>
			<span className="text-muted-foreground tabular-nums">
				{state === "off"
					? t`Local checks only`
					: state === "complete" && lastChecked !== undefined
						? t`Last breach check ${formatAgo(lastChecked)}`
						: progress}
			</span>
			{state === "running" && (
				<progress
					className="absolute inset-x-0 bottom-0 w-full h-1 accent-tint-ink"
					aria-label={label}
					max={total}
					value={checked}
				/>
			)}
		</footer>
	);
}

function FindingRow({
	title,
	subtitle,
	count,
	onOpen,
	tone,
}: {
	title: string;
	subtitle: string;
	count: number | string;
	onOpen: () => void;
	tone?: "danger" | "neutral";
}) {
	const active = tone === "neutral" || (typeof count === "number" && count > 0);
	// Same title/subtitle type as the Settings Row; danger shows in the count's colour.
	const content = (
		<>
			<span className="flex-1 min-w-0">
				<span className="block text-sm font-medium">{title}</span>
				<span className="block mt-0.5 text-xs leading-snug text-muted-foreground">{subtitle}</span>
			</span>
			<span
				className={cn(
					"tabular-nums",
					typeof count === "number" ? "text-xl font-heading" : "text-muted-foreground",
					tone === "danger" && active && "text-destructive",
				)}
			>
				{count}
			</span>
			{active && <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
		</>
	);
	const base = "flex items-center w-full min-h-11 text-start gap-3 px-2.5 py-2";
	return active ? (
		<button type="button" onClick={onOpen} className={base}>
			{content}
		</button>
	) : (
		<div className={base}>{content}</div>
	);
}

export function Dashboard({
	titles,
	vaultName,
	onOpen: open,
	onReview,
}: {
	titles: Record<ReviewScope | "accepted", string>;
	vaultName?: string;
	onOpen: (category: ReviewScope | "accepted") => void;
	onReview: (scope: ReviewScope) => void;
}) {
	const { t } = useLingui();
	const { report, paused } = useVaultHealth();
	const { itemCount, passwordCount, scored, breachedIds, reusedIds, weakIds, http } = report;
	const atRisk = report.atRiskIds.size;
	const status = healthStatus(report);
	const clean = isClean(report);
	const scope = atRisk || paused.has("all") ? "all" : "http";
	const resume = paused.has(scope);
	const groups = report.members.size;
	const count = reusedIds.size;
	let acceptedWeak = 0;
	for (const kinds of report.accepted.values()) if (kinds.includes("weak")) acceptedWeak++;
	return (
		<div className="px-[14px] @[381px]:px-[22px] pt-3 @[521px]:pt-8 pb-6">
			<div className="flex items-center justify-between gap-2 @[25rem]:gap-5">
				<div className="min-w-0">
					<BrambleGlyph className="size-9 @[521px]:size-10 text-tint-ink [@media(max-height:660px)]:hidden" />
					<h2 className="font-heading text-xl @[381px]:text-2xl @[521px]:text-3xl leading-tight tracking-tight mt-2 [@media(max-height:660px)]:mt-0">
						<Trans>Vault Health</Trans>
					</h2>
					{itemCount > 0 && (
						<p className="text-sm text-muted-foreground mt-1">
							{/* Kept apart, or right to left the count joins the end of a Latin name. */}
							{vaultName && (
								<>
									<bdi>{vaultName}</bdi>
									{" · "}
								</>
							)}
							<Plural value={itemCount} one="# item" other="# items" />
						</p>
					)}
					{!passwordCount ? (
						<p className="mt-4 text-sm text-muted-foreground">
							{report.loginCount ? t`No saved passwords` : t`Add a login to see password health.`}
						</p>
					) : atRisk ? (
						<button
							type="button"
							className="mt-3 rounded-full inline-flex gap-1.5 items-center px-3 py-1.5 font-semibold text-sm text-destructive bg-destructive/10 hover:bg-destructive/15"
							onClick={() => open("all")}
						>
							<span aria-hidden className="size-1.5 bg-destructive rounded-full" />
							{titles.all}
							<ChevronRight aria-hidden className="size-4" />
						</button>
					) : (
						<p
							className={cn(
								"mt-4 inline-block rounded-full text-sm px-3.5 py-2 font-medium",
								clean ? "bg-success/10 text-success" : "bg-muted text-muted-foreground",
							)}
						>
							{status === "accepted"
								? t`Only accepted password risks remain`
								: status === "complete"
									? t`No password alerts`
									: status === "incomplete"
										? t`Password checks incomplete`
										: t`No weak or reused passwords`}
						</p>
					)}
				</div>
				<Dial report={report} clean={clean} />
			</div>
			{(passwordCount > 0 || http.length > 0 || resume) && (
				<>
					<div className="flex flex-wrap items-center justify-between gap-1 mt-3 @[521px]:mt-6 mb-1">
						{passwordCount > 0 && (
							<h3 className="text-muted-foreground italic text-sm font-medium">
								<Trans>Password health</Trans>
							</h3>
						)}
						{(atRisk > 0 || http.length > 0 || resume) && (
							<Button
								variant="primary"
								size="sm"
								className="rounded-full ms-auto min-h-9 gap-1 px-2.5 font-semibold"
								onClick={() => onReview(scope)}
							>
								{resume ? <Trans>Resume review</Trans> : <Trans>Review risks</Trans>}
								<ChevronRight className="size-4" />
							</Button>
						)}
					</div>
					<div className="-mx-2.5 divide-y divide-border">
						{passwordCount > 0 && (
							<>
								<FindingRow
									title={titles.breached}
									tone="danger"
									count={report.enabled ? breachedIds.size : t`Off`}
									subtitle={
										report.enabled ? t`Found in known data breaches` : t`Breach checks disabled`
									}
									onOpen={() => open("breached")}
								/>
								<FindingRow
									title={titles.reused}
									count={reusedIds.size}
									subtitle={
										groups
											? `${plural(count, { one: "# login", other: "# logins" })} · ${plural(groups, { one: "# group", other: "# groups" })}`
											: t`Used by multiple logins`
									}
									onOpen={() => open("reused")}
								/>
								<FindingRow
									title={titles.weak}
									count={weakIds.size}
									subtitle={
										scored < passwordCount
											? plural(passwordCount, {
													one: `${scored} of # scored`,
													other: `${scored} of # scored`,
												})
											: acceptedWeak
												? acceptedCount(acceptedWeak)
												: t`Easy to guess`
									}
									onOpen={() => open("weak")}
								/>
							</>
						)}
						<FindingRow
							title={titles.http}
							count={http.length}
							subtitle={t`Saved addresses that use HTTP`}
							onOpen={() => open("http")}
						/>
					</div>
				</>
			)}
			{itemCount > 0 && (
				<div className="mt-2 -mx-2.5">
					<h3 className="px-2.5 mb-1 text-sm italic font-medium text-muted-foreground">
						<Trans>Exceptions</Trans>
					</h3>
					<FindingRow
						title={titles.accepted}
						tone="neutral"
						count={report.accepted.size}
						subtitle={t`Logins whose warnings you accepted`}
						onOpen={() => open("accepted")}
					/>
				</div>
			)}
		</div>
	);
}
