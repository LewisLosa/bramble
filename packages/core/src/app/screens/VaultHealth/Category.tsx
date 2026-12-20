import { plural } from "@lingui/core/macro";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { ChevronRight } from "lucide-react";
import { useId, useMemo } from "react";
import { type LoginRisk, useVault } from "../../../hooks/useVault";
import { formatAgo } from "../../../util/format-date";
import { launchableUrl } from "../../../util/url";
import { BackButton } from "../../components/ui/back-button";
import { Button } from "../../components/ui/button";
import { useRouteBack } from "../../hooks/useRouteBack";
import { useTwoPane } from "../../hooks/useTwoPane";
import { useHealthDisclosure, useVaultHealth } from "../../hooks/useVaultHealth";
import type { RiskTarget } from "./AcceptRisk";
import { Faces, HealthRow, LoginRow } from "./HealthRow";
import { type ReviewScope, reviewTargets } from "./review";

export const acceptedCount = (count: number) =>
	plural(count, { one: "# accepted", other: "# accepted" });

function ReuseGroup({
	ids,
	initial = false,
	breached,
}: {
	ids: readonly string[];
	initial?: boolean;
	breached: boolean;
}) {
	const { rows } = useVaultHealth();
	const [expanded, setExpanded] = useHealthDisclosure(`group:${ids[0]}`, initial);
	const controls = useId();
	const count = ids.length;
	const names = ids
		.slice(0, 2)
		.map((id) => rows.get(id)?.name)
		.join(", ");
	return (
		<section className="border-b last:border-0 border-border py-1">
			<HealthRow
				expanded={expanded}
				controls={controls}
				onClick={() => setExpanded(!expanded)}
				target={{ risk: "reused", ids, group: true }}
				context={names}
			>
				<span className="hidden @[421px]:flex">
					<Faces ids={ids} />
				</span>
				<span className="min-w-0 flex-1">
					<span className="block font-semibold text-sm @[421px]:text-base leading-snug tracking-tight">
						<Plural
							value={count}
							one="# login shares a password"
							other="# logins share a password"
						/>{" "}
						{breached && (
							<span className="text-destructive text-xs font-normal">
								<Trans>Breached</Trans>
							</span>
						)}
					</span>
					<span className="flex text-xs @[421px]:text-sm text-muted-foreground gap-1">
						<span className="truncate">{names}</span>
						{count > 2 && (
							<span className="shrink-0">
								<Plural value={count - 2} one="+# more" other="+# more" />
							</span>
						)}
					</span>
				</span>
			</HealthRow>
			<ul id={controls} hidden={!expanded} className="@[421px]:pl-5">
				{expanded &&
					ids.map((id) => <LoginRow key={id} id={id} target={{ risk: "reused", ids: [id] }} />)}
			</ul>
		</section>
	);
}

/** Every accepted warning, a row per login and kind, newest first, each with Warn me again. */
function AcceptedList() {
	const { t } = useLingui();
	const { report } = useVaultHealth();
	const { entries } = useVault();
	const heading = "px-2 pt-4 pb-1.5 text-sm font-medium italic text-muted-foreground";
	const when = useMemo(() => {
		const at = new Map<string, number>();
		for (const e of entries)
			if (e.type === "login" && e.riskAccepted) at.set(e.id, e.riskAccepted.at);
		return at;
	}, [entries]);
	const kinds: [LoginRisk, string][] = [
		["breached", t`Breached passwords`],
		["reused", t`Reused passwords`],
		["weak", t`Weak passwords`],
	];
	return kinds.map(([risk, title]) => {
		const ids = [...report.accepted]
			.filter(([, accepted]) => accepted.includes(risk))
			.map(([id]) => id)
			.sort((a, b) => (when.get(b) ?? 0) - (when.get(a) ?? 0));
		if (!ids.length) return null;
		return (
			<section key={risk}>
				<h3 className={heading}>
					{title} · {ids.length}
				</h3>
				<ul>
					{ids.map((id) => {
						const at = when.get(id);
						const target: RiskTarget = { risk, ids: [id] };
						return (
							<LoginRow
								key={id}
								id={id}
								target={target}
								restore
								context={at === undefined ? undefined : t`Accepted ${formatAgo(at)}`}
							/>
						);
					})}
				</ul>
			</section>
		);
	});
}

export function Category({
	category,
	onReview,
	title,
	vaultName,
}: {
	category: ReviewScope | "accepted";
	onReview: () => void;
	title: string;
	vaultName?: string;
}) {
	const { report, scores, paused } = useVaultHealth();
	const resume = category !== "accepted" && paused.has(category);
	const { t } = useLingui();
	const { entries } = useVault();
	const back = useRouteBack();
	const twoPane = useTwoPane();
	const sites = useMemo(() => {
		if (category !== "http") return [];
		const sources = new Map(entries.map((e) => [e.id, e]));
		return report.http.map(({ id, index }) => {
			const entry = sources.get(id);
			const url = entry?.type === "login" ? entry.urls[index] : undefined;
			const normalized = url && launchableUrl(url);
			return { id, index, host: normalized ? new URL(normalized).host : undefined };
		});
	}, [category, entries, report.http]);
	const ids =
		category === "breached"
			? report.breachedIds
			: category === "weak"
				? report.weakIds
				: category === "reused"
					? report.reusedIds
					: report.atRiskIds;
	const count =
		category === "accepted" ? report.accepted.size : category === "http" ? sites.length : ids.size;
	const heading = "px-2 pt-4 pb-1.5 text-sm font-medium italic text-muted-foreground";
	const breached = (ids: readonly string[]) => ids.some((id) => report.breachedIds.has(id));
	return (
		<div className="px-2 @[421px]:px-4 pb-6">
			<div className="flex flex-wrap items-center sticky top-0 z-10 bg-background gap-2 py-3 px-2">
				{twoPane && back && <BackButton onClick={back} />}
				<div className="min-w-0 flex-1">
					<h2 className="font-heading text-lg @[421px]:text-xl tracking-tight leading-tight">
						{title}
					</h2>
					<p className="tabular-nums text-xs text-muted-foreground mt-1">
						{category === "http" ? (
							<Plural value={count} one="# unsecured website" other="# unsecured websites" />
						) : (
							<Plural value={count} one="# login" other="# logins" />
						)}
						{category === "reused" &&
							` · ${plural(report.members.size, { one: "# password group", other: "# password groups" })}`}
						{vaultName && ` · ${vaultName}`}
					</p>
				</div>
				{category !== "accepted" && (count > 0 || resume) && (
					<Button variant="primary" size="sm" className="rounded-full" onClick={onReview}>
						{resume ? <Trans>Resume review</Trans> : <Trans>Review</Trans>}
						<ChevronRight className="size-4" />
					</Button>
				)}
			</div>
			{category === "accepted" && (
				<p className="text-xs text-muted-foreground px-2 pb-3">
					<Trans>Accepted warnings don't count toward your total.</Trans>
				</p>
			)}
			{!count ? (
				<p className="text-muted-foreground px-2 py-4 text-sm">
					{category === "accepted" ? (
						<Trans>No accepted risks</Trans>
					) : (
						<Trans>No logins match.</Trans>
					)}
				</p>
			) : category === "accepted" ? (
				<AcceptedList />
			) : category === "http" ? (
				<ul>
					{sites.map(({ id, host, index }) => (
						<LoginRow
							key={`${index}:${id}`}
							id={id}
							context={host ? `${t`Website ${index + 1}`} · ${host}` : t`Website ${index + 1}`}
						/>
					))}
				</ul>
			) : category === "weak" ? (
				[t`Very weak`, t`Weak`, t`Fair`].map((grade, level) => {
					const matches = Array.from(ids).filter((id) => scores.get(id) === level);
					return matches.length ? (
						<section key={grade}>
							<h3 className={heading}>
								{grade} · {matches.length}
							</h3>
							<ul>
								{matches.map((id) => (
									<LoginRow key={id} id={id} target={{ risk: "weak", ids: [id] }} />
								))}
							</ul>
						</section>
					) : null;
				})
			) : category === "reused" ? (
				Array.from(report.members.values(), (ids) => ({ ids, breach: breached(ids) }))
					.sort((a, b) => Number(b.breach) - Number(a.breach) || b.ids.length - a.ids.length)
					.map(({ ids, breach }, i) =>
						ids.length === 1 ? (
							<ul key={ids[0]}>
								<LoginRow id={ids[0]!} target={{ risk: "reused", ids: [ids[0]!] }} />
							</ul>
						) : (
							<ReuseGroup key={ids[0]} ids={ids} breached={breach} initial={i === 0} />
						),
					)
			) : (
				<ul>
					{reviewTargets(report, category).map(({ id }) => (
						<LoginRow
							key={id}
							id={id}
							badge
							target={category === "breached" ? { risk: "breached", ids: [id] } : undefined}
						/>
					))}
				</ul>
			)}
		</div>
	);
}
