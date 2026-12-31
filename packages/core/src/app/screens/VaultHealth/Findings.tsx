import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { useId } from "react";
import { useHealthDisclosure, useVaultHealth } from "../../hooks/useVaultHealth";
import { AcceptRisk } from "./AcceptRisk";
import { HealthRow, LoginRow } from "./HealthRow";

/** One login's open warnings during a review, each with its own Accept risk. */
export function Findings({ id }: { id: string }) {
	const { t } = useLingui();
	const { report, scores } = useVaultHealth();
	const [expanded, setExpanded] = useHealthDisclosure(`review:peers:${id}`, false);
	const peers = useId();
	const breached = report.breachedIds.has(id);
	const weak = report.weakIds.has(id);
	const reuse = report.reusedIds.has(id);
	const group = report.groups.get(id);
	const members = group === undefined ? undefined : report.members.get(group);
	if (!(breached || weak || reuse)) return null;
	const score = scores.get(id);
	const grade = score === 0 ? t`Very weak` : score === 2 ? t`Fair` : t`Weak`;
	const grouped = members && members.length > 1;
	return (
		<div className="text-start text-sm tracking-tight space-y-1">
			{breached && (
				<div className="flex items-center justify-between min-h-11 gap-3">
					<span className="text-destructive">
						<Trans>In a known data breach</Trans>
					</span>
					<AcceptRisk target={{ risk: "breached", ids: [id] }} />
				</div>
			)}
			{reuse &&
				(grouped ? (
					<div>
						<HealthRow
							compact
							target={{ risk: "reused", ids: members, group: true }}
							expanded={expanded}
							controls={peers}
							onClick={() => setExpanded(!expanded)}
						>
							<span className="text-warning">
								<Plural
									value={members.length - 1}
									one="Also used by # other login"
									other="Also used by # other logins"
								/>
							</span>
						</HealthRow>
						<div id={peers} hidden={!expanded}>
							{expanded && (
								<ul>
									{members.map(
										(peer) =>
											peer !== id && (
												<LoginRow
													key={peer}
													id={peer}
													target={{ risk: "reused", ids: [peer] }}
													compact
												/>
											),
									)}
								</ul>
							)}
						</div>
					</div>
				) : (
					<div className="flex items-center justify-between min-h-11 gap-3">
						<span className="text-warning">
							<Trans>Last login to review</Trans>
						</span>
						<AcceptRisk target={{ risk: "reused", ids: [id] }} />
					</div>
				))}
			{weak && (
				<div className="flex items-center justify-between min-h-11 gap-3">
					<span className="text-warning">
						{breached || reuse ? t`Weak password` : t`Strength`}
						{(score !== 1 || !(breached || reuse)) && ` · ${grade}`}
					</span>
					<AcceptRisk target={{ risk: "weak", ids: [id] }} />
				</div>
			)}
		</div>
	);
}
