import {
	type ComponentProps,
	type CSSProperties,
	forwardRef,
	type ReactNode,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { FieldOutline, type FieldSize } from "./field-outline";
import { cn } from "./utils";

// `size` shadows the input's own character-width attribute, which nothing here uses.
interface TextFieldProps extends Omit<ComponentProps<"input">, "id" | "placeholder" | "size"> {
	label: string;
	/** Text, or a rendered message when it carries a link (see CryptoErrorText). */
	error?: ReactNode;
	startAdornment?: ReactNode;
	endAdornment?: ReactNode;
	/** `sm` for dense panels (the generator's symbol set), `search` for the list's search. Default `md`. */
	size?: FieldSize;
}

interface SizeClasses {
	/** Padding and text size on the input. `plain` leaves room above the text for the label to
	 * float into; `adorned` doesn't, as the icon beside it names the field once it is filled. */
	plain: string;
	adorned: string;
	/** Room made for each adornment, and where the leading one sits. The room grows with the
	 * icon in it (--icon-scale), or a large text size would slide the text under the icon. */
	startPad: string;
	startPos: string;
	endPad: string;
	/** Resting label: text size and left offset. */
	label: string;
	/** Left offset while the label rests beside a leading adornment. */
	labelStart: string;
	/** Where the label goes once it floats, on focus or on having a value: small, inside the top. */
	float: string;
	/** The label's inset from an edge, bare and beside an adornment, for the room it has. */
	inset: string;
	adornedInset: string;
}

/**
 * Geometry per size, spelled out rather than composed: Tailwind only scans whole class names,
 * so an interpolated `peer-focus:left-${n}` would never be generated.
 */
const SIZES: Record<FieldSize, SizeClasses> = {
	md: {
		plain: "px-3.5 pt-[1.1rem] pb-[0.3rem] text-sm",
		adorned: "px-3.5 py-[0.7rem] text-sm",
		startPad: "pl-[calc(26px_+_16px*var(--icon-scale))]",
		startPos: "left-3.5",
		endPad: "pr-[calc(24px_+_16px*var(--icon-scale))]",
		label: "text-sm left-3.5",
		labelStart: "left-[calc(26px_+_16px*var(--icon-scale))]",
		float:
			"peer-focus:top-[0.25rem] peer-focus:translate-y-0 peer-focus:scale-[0.72] peer-[:not(:placeholder-shown)]:top-[0.25rem] peer-[:not(:placeholder-shown)]:translate-y-0 peer-[:not(:placeholder-shown)]:scale-[0.72]",
		inset: "16px",
		adornedInset: "(26px + 16px * var(--icon-scale))",
	},
	sm: {
		plain: "px-2.5 pt-[0.95rem] pb-[0.2rem] text-xs",
		adorned: "px-2.5 py-2 text-xs",
		startPad: "pl-[calc(18px_+_14px*var(--icon-scale))]",
		startPos: "left-2.5",
		endPad: "pr-[calc(18px_+_14px*var(--icon-scale))]",
		label: "text-xs left-2.5",
		labelStart: "left-[calc(18px_+_14px*var(--icon-scale))]",
		float:
			"peer-focus:top-[0.2rem] peer-focus:translate-y-0 peer-focus:scale-[0.75] peer-[:not(:placeholder-shown)]:top-[0.2rem] peer-[:not(:placeholder-shown)]:translate-y-0 peer-[:not(:placeholder-shown)]:scale-[0.75]",
		inset: "12px",
		adornedInset: "(18px + 14px * var(--icon-scale))",
	},
	// 32px at the default size (40 on touch), as tall as the button beside it, its ends round.
	search: {
		plain: "px-3 py-1 pointer-coarse:py-2 text-sm",
		adorned: "px-3 py-1 pointer-coarse:py-2 text-sm",
		startPad: "pl-[calc(19px_+_16px*var(--icon-scale))]",
		startPos: "left-3",
		endPad: "pr-[calc(18px_+_16px*var(--icon-scale))]",
		label: "text-sm left-3",
		labelStart: "left-[calc(19px_+_16px*var(--icon-scale))]",
		float: "",
		inset: "12px",
		adornedInset: "(19px + 16px * var(--icon-scale))",
	},
};

/** Room the trailing buttons take, measured: endPad only fits one, and a second would cover the text. */
function useEndRoom(enabled: boolean) {
	const ref = useRef<HTMLDivElement>(null);
	const [room, setRoom] = useState<number>();
	useLayoutEffect(() => {
		const el = ref.current;
		if (!enabled || !el || typeof ResizeObserver === "undefined") return;
		// Its right inset (right-2), its width, and a gap before the text.
		const measure = () => setRoom(el.offsetWidth ? el.offsetWidth + 12 : undefined);
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		measure();
		return () => observer.disconnect();
	}, [enabled]);
	return [ref, room] as const;
}

/**
 * A filled text field. Its label rests inside it like a placeholder. With a leading icon, the
 * label goes once the field has a value, and the icon is what names it from then on; without one,
 * the label shrinks into the top of the field instead, so a filled field never loses its name.
 * Either way the label is the input's accessible name.
 */
export const TextField = forwardRef<HTMLInputElement, TextFieldProps>(function TextField(
	{ label, error, className, type, disabled, startAdornment, endAdornment, size = "md", ...props },
	ref,
) {
	const id = useId();
	const invalid = Boolean(error);
	const sized = SIZES[size];
	const [endRef, endRoom] = useEndRoom(Boolean(endAdornment));
	// The label stays on one line, cut short only if a very large text size leaves no room: at rest
	// between the adornments, and once floated (drawn at 75%) across the whole top edge.
	const adorned = Boolean(startAdornment);
	// The label stays on one line, cut short only if a very large text size leaves no room.
	const labelRoom = {
		"--label-room": `calc(100% - ${adorned ? sized.adornedInset : sized.inset} - ${endRoom ? `${endRoom}px` : endAdornment ? sized.adornedInset : sized.inset})`,
		"--label-room-floated": `calc((100% - 2 * ${sized.inset}) / 0.72)`,
	} as CSSProperties;
	return (
		<div>
			<div className="group relative isolate">
				{startAdornment && (
					<div
						className={cn(
							"pointer-events-none absolute top-1/2 -translate-y-1/2 text-muted-foreground flex items-center z-10",
							sized.startPos,
						)}
					>
						{startAdornment}
					</div>
				)}
				<input
					ref={ref}
					id={id}
					type={type}
					disabled={disabled}
					placeholder=" "
					aria-invalid={invalid || undefined}
					className={cn(
						"peer relative block w-full appearance-none bg-transparent text-foreground",
						adorned ? sized.adorned : sized.plain,
						"placeholder-transparent outline-none",
						"disabled:opacity-50 disabled:cursor-not-allowed",
						adorned && sized.startPad,
						endAdornment && sized.endPad,
						className,
					)}
					{...props}
					style={endRoom ? { paddingRight: endRoom, ...props.style } : props.style}
				/>
				<FieldOutline
					invalid={invalid}
					className={size === "search" ? "rounded-control" : undefined}
				/>
				<label
					htmlFor={id}
					style={labelRoom}
					className={cn(
						"pointer-events-none absolute top-1/2 -translate-y-1/2 origin-[0]",
						"whitespace-nowrap truncate max-w-(--label-room)",
						"text-muted-foreground transition-all duration-150",
						sized.label,
						adorned
							? [sized.labelStart, "peer-[:not(:placeholder-shown)]:opacity-0"]
							: [
									sized.float,
									"peer-focus:max-w-(--label-room-floated) peer-[:not(:placeholder-shown)]:max-w-(--label-room-floated)",
								],
						invalid && "text-destructive",
					)}
				>
					{label}
				</label>
				{endAdornment && (
					<div
						ref={endRef}
						className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1 z-10"
					>
						{endAdornment}
					</div>
				)}
			</div>
			{error && <p className="text-xs text-destructive mt-1">{error}</p>}
		</div>
	);
});
