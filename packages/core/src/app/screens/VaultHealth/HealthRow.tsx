import { useLingui } from "@lingui/react/macro";
import { useNavigate } from "@tanstack/react-router";
import { ChevronRight, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { EntryTile } from "../../components/EntryTile";
import { cn } from "../../components/ui/utils";
import { useVaultHealth } from "../../hooks/useVaultHealth";
import { AcceptRisk, type RiskTarget } from "./AcceptRisk";

export function HealthRow({
	children,
	target,
	restore,
	context,
	expanded,
	controls,
	onClick,
	compact,
}: {
	children: ReactNode;
	target?: RiskTarget;
	restore?: boolean;
	context?: string;
	expanded?: boolean;
	controls?: string;
	onClick: () => void;
	compact?: boolean;
}) {
	return (
		<div className="group/health-row relative grid items-center grid-cols-[minmax(0,1fr)_40px_24px]">
			<button
				type="button"
				aria-expanded={expanded}
				aria-controls={controls}
				onClick={onClick}
				className={cn(
					"col-span-full row-start-1 grid grid-cols-subgrid items-center rounded-xl text-start hover:bg-foreground/5 motion-safe:transition-colors",
					compact ? "min-h-[44px] py-1" : "min-h-[58px] py-1.5",
					expanded && compact && "text-foreground",
				)}
			>
				<span
					className={cn(
						"flex min-w-0 items-center gap-2 @[461px]:gap-3",
						!compact && "ps-1.5 pe-1",
						!target && "col-span-2",
					)}
				>
					{children}
				</span>
				<ChevronRight
					aria-hidden
					className={cn(
						"col-start-3 size-4 justify-self-center text-muted-foreground motion-safe:transition-transform",
						// Mirrored in a right-to-left page (theme.css), so there it turns the other way.
						expanded && "rotate-90 rtl:-rotate-90 text-foreground",
					)}
				/>
			</button>
			{target && (
				<span
					className={cn(
						"relative col-start-2 row-start-1 justify-self-center",
						target.group &&
							!restore &&
							expanded === false && [
								"pointer-events-none opacity-0 motion-safe:transition-opacity",
								"group-hover/health-row:pointer-events-auto group-hover/health-row:opacity-100",
								"group-focus-within/health-row:pointer-events-auto group-focus-within/health-row:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100",
								"[@media(hover:none),(any-pointer:coarse)]:pointer-events-auto [@media(hover:none),(any-pointer:coarse)]:opacity-100",
							],
					)}
				>
					<AcceptRisk target={target} restore={restore} context={context} />
				</span>
			)}
		</div>
	);
}

export function LoginRow({
	id,
	target,
	restore,
	context,
	badge,
	compact,
}: {
	id: string;
	target?: RiskTarget;
	restore?: boolean;
	context?: string;
	badge?: boolean;
	compact?: boolean;
}) {
	const { t } = useLingui();
	const navigate = useNavigate();
	const { rows } = useVaultHealth();
	const item = rows.get(id);
	if (!item) return null;
	const label =
		badge &&
		(item.health === "breached"
			? t`Breached`
			: item.health === "reused"
				? t`Reused`
				: item.health === "weak"
					? t`Weak`
					: null);
	return (
		<li className="list-row relative">
			<HealthRow
				target={target}
				restore={restore}
				context={context ?? item.secondary}
				compact={compact}
				onClick={() =>
					void navigate({
						to: "/vault/$entryId",
						params: { entryId: id },
						search: true,
						state: { fromHealth: true },
					})
				}
			>
				<EntryTile
					name={item.name}
					icon={item.savedIcon}
					site={item.site}
					className={cn(
						"icon-sized grid place-items-center shrink-0 rounded-full text-xs font-semibold",
						compact ? "size-7" : "size-7 @[421px]:size-9",
					)}
				>
					{item.initials}
				</EntryTile>
				<span className="min-w-0 flex-1">
					<span className="block font-semibold truncate leading-snug tracking-tight text-sm @[421px]:text-[0.92rem]">
						{item.name}
					</span>
					<span className="flex items-center gap-1.5 text-xs @[421px]:text-[0.8125rem] tracking-tight text-muted-foreground mt-0.5">
						{label && (
							<span
								className={cn(
									"inline-flex shrink-0 gap-1 items-center text-xs font-semibold rounded-md px-1.5 bg-current/10",
									item.health === "breached" ? "text-destructive" : "text-warning",
								)}
							>
								<TriangleAlert className="size-3" />
								{label}
							</span>
						)}
						<bdi className="truncate">{context ?? item.secondary}</bdi>
					</span>
				</span>
			</HealthRow>
		</li>
	);
}

export function Faces({ ids }: { ids: readonly string[] }) {
	const { rows } = useVaultHealth();
	return (
		<span className="flex shrink-0 -space-x-[10px]" aria-hidden>
			{ids.slice(0, 3).map((id) => {
				const item = rows.get(id);
				return (
					item && (
						<EntryTile
							key={id}
							name={item.name}
							icon={item.savedIcon}
							site={item.site}
							className="icon-sized grid place-items-center size-[32px] border-2 border-card rounded-full text-2xs font-semibold"
						>
							{item.initials}
						</EntryTile>
					)
				);
			})}
		</span>
	);
}
