import { plural } from "@lingui/core/macro";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Check, ShieldCheck, Undo2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { type LoginRisk, useVault } from "../../../hooks/useVault";
import { passwordFingerprint } from "../../../vault/risk-acceptance";
import { EntryTile } from "../../components/EntryTile";
import { Button } from "../../components/ui/button";
import { Modal } from "../../components/ui/modal";
import { cn } from "../../components/ui/utils";
import { useVaultHealth } from "../../hooks/useVaultHealth";

/** What a shield button accepts or restores: one login's warning, or a whole reuse group's. */
export interface RiskTarget {
	risk: LoginRisk;
	ids: readonly string[];
	group?: boolean;
}

export function AcceptRisk({
	target,
	restore = false,
	context,
}: {
	target?: RiskTarget;
	restore?: boolean;
	context?: string;
}) {
	const { t } = useLingui();
	const { rows, setRisk } = useVaultHealth();
	const button = useRef<HTMLButtonElement>(null);
	const [armed, setArmed] = useState(false);
	const { entries } = useVault();
	const group = !!target?.group;
	const slot = target && `${target.risk}:${target.ids.join()}`;
	// A different finding in the same slot starts unarmed.
	// biome-ignore lint/correctness/useExhaustiveDependencies: slot is the trigger
	useEffect(() => setArmed(false), [slot]);
	// Only an armed button reads passwords: a synced change before confirm disarms it.
	// biome-ignore lint/correctness/useExhaustiveDependencies: slot stands for target
	const prints = useMemo(() => {
		if (!armed || !target) return undefined;
		const wanted = new Set(target.ids);
		const byId = new Map<string, string>();
		for (const entry of entries)
			if (entry.type === "login" && wanted.has(entry.id))
				byId.set(entry.id, passwordFingerprint(entry.password));
		return target.ids.map((id) => byId.get(id) ?? "").join();
	}, [armed, slot, entries]);
	const armedPrints = useRef<string>(undefined);
	const armedSlot = useRef<string>(undefined);
	useEffect(() => {
		if (prints === undefined) armedPrints.current = armedSlot.current = undefined;
		else if (armedPrints.current === undefined) {
			armedPrints.current = prints;
			armedSlot.current = slot;
		} else if (prints !== armedPrints.current) setArmed(false);
	}, [prints, slot]);
	useEffect(() => {
		if (!armed || group) return;
		const clear = () => setArmed(false);
		const outside = (event: Event) => {
			if (!button.current?.contains(event.target as Node)) clear();
		};
		const timeout = setTimeout(clear, 4500);
		document.addEventListener("pointerdown", outside);
		document.addEventListener("visibilitychange", clear);
		return () => {
			clearTimeout(timeout);
			document.removeEventListener("pointerdown", outside);
			document.removeEventListener("visibilitychange", clear);
		};
	}, [armed, group]);
	if (!target) return null;
	// A group is named by its size: the first member is not the login on screen.
	const count = target.ids.length;
	const name = group
		? plural(count, { one: "# login", other: "# logins" })
		: rows.get(target.ids[0]!)?.name;
	const label = restore
		? t`Warn me again`
		: armed && !group
			? t`Confirm acceptance`
			: group
				? t`Accept group risk`
				: target.risk === "reused"
					? t`Accept reuse for this login`
					: target.risk === "weak"
						? t`Accept weak password risk`
						: t`Accept breach risk`;
	const apply = () => {
		setArmed(false);
		// Effects run after paint: a click in that frame must not accept a password it never saw.
		if (!restore && (armedSlot.current !== slot || prints !== armedPrints.current)) return;
		setRisk(target.ids, target.risk, !restore, group);
	};
	return (
		<>
			<Button
				ref={button}
				variant="ghost"
				size="none"
				className={cn(
					"size-10 shrink-0 rounded-full motion-safe:transition-[color,background-color,scale] active:scale-90",
					armed && !group && "text-destructive bg-destructive/10 hover:bg-destructive/15",
				)}
				title={label}
				aria-label={[label, name, context].filter(Boolean).join(" · ")}
				onKeyDown={(event) => {
					if (event.key === "Escape" && armed && !group) {
						event.preventDefault();
						event.stopPropagation();
						setArmed(false);
					}
				}}
				onBlur={() => {
					if (!group) setArmed(false);
				}}
				onClick={() => (restore || (armed && !group) ? apply() : setArmed(true))}
			>
				{restore ? (
					<Undo2 className="size-[18px] text-tint-ink" />
				) : armed && !group ? (
					<Check className="size-[18px]" />
				) : (
					<ShieldCheck className="size-[18px] text-muted-foreground" />
				)}
			</Button>
			{/* Focused name changes aren't re-read, so arming is announced here. */}
			{!group && !restore && (
				<span role="status" className="sr-only">
					{armed && t`Press again to confirm`}
				</span>
			)}
			{group && armed && !restore && (
				<Modal open className="max-w-[395px] rounded-[20px]" onClose={() => setArmed(false)}>
					<div className="p-4 sm:p-5 space-y-3 [overflow-wrap:anywhere]">
						<h2 className="text-xl">
							<Trans>Accept reuse for this group?</Trans>
						</h2>
						<p className="text-sm">
							<Plural
								value={target.ids.length}
								one="Stop warning that # login reuses this password."
								other="Stop warning that these # logins reuse this password."
							/>
						</p>
						<ul className="max-h-[30dvh] overflow-y-auto divide-y divide-border text-sm">
							{target.ids.map((id) => {
								const item = rows.get(id);
								return (
									item && (
										<li key={id} className="flex items-center gap-3 py-2">
											<EntryTile
												name={item.name}
												icon={item.savedIcon}
												site={item.site}
												className="size-8 shrink-0 grid place-items-center rounded-full text-xs font-semibold"
											>
												{item.initials}
											</EntryTile>
											<div className="min-w-0">
												<strong>{item.name}</strong>
												<bdi className="block text-xs text-muted-foreground">{item.secondary}</bdi>
											</div>
										</li>
									)
								);
							})}
						</ul>
						<div className="flex flex-wrap justify-end gap-2">
							<Button variant="text" className="px-1.5" onClick={() => setArmed(false)}>
								<Trans>Cancel</Trans>
							</Button>
							<Button variant="primary" className="px-3" onClick={apply}>
								<Trans>Accept group risk</Trans>
							</Button>
						</div>
					</div>
				</Modal>
			)}
		</>
	);
}
