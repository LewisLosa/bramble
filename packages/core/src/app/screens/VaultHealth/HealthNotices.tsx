import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useLocation } from "@tanstack/react-router";
import { Undo2 } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { EntryTile } from "../../components/EntryTile";
import { Button } from "../../components/ui/button";
import { cn } from "../../components/ui/utils";
import { useVaultHealth } from "../../hooks/useVaultHealth";
import { Faces } from "./HealthRow";
import type { Notice } from "./review";

/** A notice's login row and its status and name lines, or undefined once the login is gone. */
function useDescribe() {
	const { t } = useLingui();
	const { rows } = useVaultHealth();
	return (notice: Notice) => {
		const item = rows.get(notice.kind === "skip" ? notice.target.id : notice.before[0]!.id);
		if (!item) return undefined;
		const risk =
			notice.kind === "skip"
				? undefined
				: notice.risk === "weak"
					? t`Weak password`
					: notice.risk === "reused"
						? t`Reused password`
						: t`Breached password`;
		const label =
			notice.kind === "skip"
				? t`Skipped`
				: notice.kind === "restore"
					? `${t`Warning restored`} · ${risk}`
					: notice.group
						? t`Group risk accepted`
						: `${t`Risk accepted`} · ${risk}`;
		const group =
			notice.kind !== "skip" && notice.before.length > 1
				? notice.before.map((b) => b.id)
				: undefined;
		const index = notice.kind === "skip" ? notice.target.index : undefined;
		const count = group?.length;
		const name = count
			? `${plural(count, { one: "# login", other: "# logins" })} · ${item.name}`
			: index !== undefined
				? `${item.name} · ${t`Website ${index + 1}`}`
				: item.name;
		return { item, label, name, group, index };
	};
}

/** All timers stay mounted, even on another page, so paging never gives a notice extra time. */
function Card({
	notice,
	paused,
	slot,
	expanded,
	onAction,
	paged,
}: {
	notice: Notice;
	paused: boolean;
	slot: number;
	expanded: boolean;
	onAction: (opId: number, type: "undo" | "dismiss") => void;
	paged: boolean;
}) {
	const { t } = useLingui();
	const described = useDescribe()(notice);
	const { opId } = notice;
	const remaining = useRef(8000);
	const [exiting, setExiting] = useState(false);
	useEffect(() => {
		if (paused) {
			setExiting(false);
			return;
		}
		const since = performance.now();
		const fade = setTimeout(() => setExiting(true), Math.max(0, remaining.current - 160));
		const timeout = setTimeout(() => onAction(opId, "dismiss"), remaining.current);
		return () => {
			clearTimeout(fade);
			clearTimeout(timeout);
			remaining.current -= performance.now() - since;
		};
	}, [paused, opId, onAction]);
	if (slot < 0 || slot >= 3 || !described) return null;
	const { item, label, name, group, index } = described;
	const behind = !expanded && slot > 0;
	return (
		<li
			aria-hidden={behind}
			inert={behind}
			data-op={opId}
			className={cn(
				"relative min-h-[64px] shrink-0 rounded-[18px] border border-border bg-popover text-popover-foreground shadow-lg shadow-black/15 px-[11px] py-[10px] origin-top motion-safe:transition-[opacity,transform,translate] motion-safe:duration-200 motion-safe:starting:opacity-50 motion-safe:starting:translate-y-2",
				exiting && "motion-safe:opacity-0 motion-safe:translate-y-1",
				behind && "absolute inset-x-0 bottom-0 pointer-events-none",
			)}
			style={{
				zIndex: 3 - slot,
				transform: behind ? `translateY(-${slot * 10}px) scale(${1 - slot * 0.05})` : undefined,
			}}
		>
			<div className="flex items-center gap-2 min-h-[42px]">
				{group ? (
					<Faces ids={group} />
				) : (
					<EntryTile
						name={name}
						site={item.site}
						icon={item.savedIcon}
						className="flex size-[34px] shrink-0 items-center justify-center rounded-full text-xs font-semibold"
					>
						{item.initials}
					</EntryTile>
				)}
				<div className="min-w-0 flex-1 text-[0.8125rem] tracking-tight leading-tight">
					<p
						className={cn(
							"font-semibold",
							expanded || group || index !== undefined ? "[overflow-wrap:anywhere]" : "truncate",
						)}
					>
						{name}
					</p>
					<p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{label}</p>
				</div>
				<Button
					size="none"
					variant="secondary"
					className={cn(
						"size-[40px] rounded-full shrink-0",
						paged && slot === 0 && (expanded ? "ms-[64px]" : "ms-[42px]"),
					)}
					title={t`Undo`}
					aria-label={`${t`Undo`} · ${label} · ${name}`}
					onClick={() => onAction(opId, "undo")}
				>
					<Undo2 className="size-5" />
				</Button>
			</div>
		</li>
	);
}

function Notices() {
	const { t, i18n } = useLingui();
	const { notices, dispatch, run } = useVaultHealth();
	// A notification belongs to its screen, not to a filter change in the other pane.
	const screen = useLocation({
		select: (location) => `${location.pathname}:${location.search.category ?? ""}`,
	});
	const origin = useRef(screen);
	useLayoutEffect(() => {
		if (screen !== origin.current) dispatch({ type: "clear-notices" });
	}, [dispatch, screen]);
	const region = useRef<HTMLElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const [hover, setHover] = useState(false);
	const [focus, setFocus] = useState(false);
	const [touch, setTouch] = useState(false);
	const [offset, setOffset] = useState(0);
	const [hidden, setHidden] = useState(document.hidden);
	useEffect(() => {
		const update = () => setHidden(document.hidden);
		document.addEventListener("visibilitychange", update);
		return () => document.removeEventListener("visibilitychange", update);
	}, []);
	const expanded = notices.length > 1 && (hover || focus || touch);
	const paused = hidden || hover || focus || touch;
	const total = notices.length;
	const start = expanded ? Math.min(offset, Math.floor((total - 1) / 3) * 3) : 0;
	const toggleStart = useRef<boolean | undefined>(undefined);
	const n = (value: number) => i18n.number(value);
	const counter = expanded
		? `${n(start + 1)}–${n(Math.min(total, start + 3))} / ${n(total)}`
		: `+${n(total - 3)}`;
	const action =
		expanded && start + 3 < total
			? t`Older actions`
			: expanded
				? t`Newer actions`
				: t`Recent actions`;
	const close = useCallback(() => {
		setTouch(false);
		setOffset(0);
		setFocus(false);
		setHover(false);
	}, []);
	const onAction = useCallback(
		(opId: number, type: "undo" | "dismiss") => {
			const active = document.activeElement;
			const current = active?.closest("li[data-op]");
			if (current?.getAttribute("data-op") === String(opId)) {
				const next = region.current?.querySelector<HTMLButtonElement>(
					`li:not([data-op="${opId}"]):not([inert]) button`,
				);
				if (next) next.focus();
				else if (trigger.current) trigger.current.focus();
				else close();
			}
			dispatch({ type, opId });
		},
		[dispatch, close],
	);
	useLayoutEffect(() => {
		// Browsers don't send blur when the active control is removed by a remote edit.
		if (focus && !region.current?.contains(document.activeElement)) close();
	});
	useEffect(() => {
		if (!paused) return;
		const outside = (event: PointerEvent) => {
			if (!region.current?.contains(event.target as Node)) close();
		};
		document.addEventListener("pointerdown", outside);
		return () => document.removeEventListener("pointerdown", outside);
	}, [paused, close]);
	return (
		<aside
			ref={region}
			aria-label={t`Recent actions`}
			className={cn(
				"fixed z-40 inset-x-0 mx-auto w-[min(366px,calc(100vw-20px))] text-foreground min-[660px]:inset-s-4 min-[660px]:inset-e-auto min-[660px]:mx-0 min-[660px]:bottom-12",
				run
					? run.queue.length
						? "bottom-[calc(84px+env(safe-area-inset-bottom))]"
						: "bottom-[calc(185px+env(safe-area-inset-bottom))] max-[335px]:bottom-[calc(242px+env(safe-area-inset-bottom))]"
					: "bottom-[calc(1rem+env(safe-area-inset-bottom))]",
			)}
			onPointerEnter={(e) => {
				if (e.pointerType === "mouse") setHover(true);
			}}
			onPointerLeave={() => {
				setHover(false);
				if (!focus && !touch) {
					setOffset(0);
				}
			}}
			onPointerDown={(e) => {
				if (e.pointerType === "touch" && !trigger.current?.contains(e.target as Node))
					setTouch(true);
			}}
			onFocus={() => setFocus(true)}
			onBlur={(e) => {
				if (!e.currentTarget.contains(e.relatedTarget)) close();
			}}
			onKeyDown={(e) => {
				if (e.key === "Escape") {
					e.preventDefault();
					e.stopPropagation();
					close();
					document
						.querySelector<HTMLElement>("main h2[tabindex], main[tabindex]")
						?.focus({ preventScroll: true });
				}
			}}
		>
			{total > 3 && (
				<Button
					ref={trigger}
					variant="secondary"
					size="sm"
					className="absolute z-10 inset-e-[58px] bottom-[12px] min-w-[36px] min-h-[40px] rounded-full text-2xs tabular-nums px-1.5"
					aria-expanded={expanded}
					aria-label={`${action} · ${counter}`}
					title={action}
					onPointerDown={() => {
						toggleStart.current = expanded;
					}}
					onClick={() => {
						const cycle = toggleStart.current ?? expanded;
						toggleStart.current = undefined;
						setTouch(true);
						setOffset(cycle && start + 3 < total ? start + 3 : 0);
					}}
				>
					{counter}
				</Button>
			)}
			<ol
				className={cn(
					"relative isolate flex flex-col-reverse gap-[8px] motion-safe:transition-[max-height] motion-safe:duration-200",
					expanded ? "max-h-[min(50dvh,18rem)] overflow-y-auto p-2 -m-2" : total > 1 && "pt-5",
				)}
			>
				{notices.map((_, i) => {
					const notice = notices[total - 1 - i]!;
					return (
						<Card
							key={notice.opId}
							notice={notice}
							paused={paused}
							slot={i - start}
							expanded={expanded}
							paged={total > 3}
							onAction={onAction}
						/>
					);
				})}
			</ol>
		</aside>
	);
}

export function HealthNotices() {
	const { notices } = useVaultHealth();
	const describe = useDescribe();
	// Mounted before any notice: a live region only announces text that changes after it exists.
	const [said, setSaid] = useState({ opId: 0, text: "" });
	const newest = notices.at(-1);
	if (newest && newest.opId > said.opId) {
		const described = describe(newest);
		setSaid({
			opId: newest.opId,
			text: described ? `${described.label} · ${described.name}` : "",
		});
	} else if (!newest && said.opId) setSaid({ opId: 0, text: "" });
	return (
		<>
			<div aria-live="polite" aria-atomic className="sr-only">
				{said.text}
			</div>
			{newest && <Notices />}
		</>
	);
}
