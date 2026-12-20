import { useLingui } from "@lingui/react/macro";
import { Check, Copy, Maximize2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "../components/ui/button";
import { ClickToCopy } from "../components/ui/click-to-copy";
import { Markdown } from "../components/ui/markdown";
import { Modal } from "../components/ui/modal";
import { cn } from "../components/ui/utils";

interface DetailValueProps {
	children: ReactNode;
	mono?: boolean;
	// Revealed secrets wrap instead of truncating: they are revealed to be read.
	wrap?: boolean;
}

/** Value text for a detail row. Block-level because `truncate` on an inline span spills past the border. */
export function DetailValue({ children, mono, wrap }: DetailValueProps) {
	return (
		<span
			className={cn(
				"block text-sm",
				mono && "font-mono",
				wrap ? "break-all max-h-40 overflow-y-auto" : "truncate",
			)}
		>
			{children}
		</span>
	);
}

/**
 * A revealed secret numbered by character. The numbers are CSS content and the cells are inline,
 * so copy, innerText and screen readers get the secret in one piece.
 */
export function NumberedChars({ value, large }: { value: string; large?: boolean }) {
	return (
		<span className="block">
			{Array.from(value, (char, i) => (
				<span
					// biome-ignore lint/suspicious/noArrayIndexKey: the position is the identity
					key={i}
					data-pos={i + 1}
					className={cn(
						"inline-block text-center align-top whitespace-pre after:block after:font-sans after:leading-none after:text-muted-foreground after:tabular-nums after:content-[attr(data-pos)_/_'']",
						large
							? "mr-2 mb-4 min-w-[1ch] after:mt-1 after:text-xs"
							: "mr-0.5 mb-1.5 min-w-3.5 after:text-2xs",
					)}
				>
					{char}
				</span>
			))}
		</span>
	);
}

/** A secret in large type (#284), to type into a device that has no Bramble or to read out. */
export function LargeTypeButton({ label, value }: { label: string; value: string }) {
	const { t } = useLingui();
	const [open, setOpen] = useState(false);
	if (!value) return null;
	return (
		<>
			<Button
				variant="ghost"
				size="none"
				onClick={() => setOpen(true)}
				className="p-1.5"
				aria-label={t`Show ${label.toLowerCase()} in large type`}
				title={t`Large type`}
			>
				<Maximize2 className="w-4 h-4" />
			</Button>
			<Modal open={open} onClose={() => setOpen(false)} className="max-w-3xl">
				<div className="p-6 space-y-5">
					<p className="text-sm text-muted-foreground">{label}</p>
					<div className="font-mono text-4xl sm:text-5xl">
						<NumberedChars value={value} large />
					</div>
					<Button onClick={() => setOpen(false)} className="w-full">
						{t`Done`}
					</Button>
				</div>
			</Modal>
		</>
	);
}

interface DetailFieldProps {
	// Shown above a standalone field; inside a Group it only names the copy button.
	label: string;
	/** A word beside a standalone field's label (a custom field's "Login ID"). */
	badge?: string;
	children: ReactNode;
	// Label of the most recently copied field; when it equals `copyName` the
	// copy button shows its ✓ confirmation state.
	copied: string | null;
	copyName?: string;
	onCopy: () => void;
	// An extra control rendered before the copy button (e.g. a show/hide toggle).
	extraAction?: ReactNode;
	// One line at every text size, cut short, with the buttons beside it (a website).
	singleLine?: boolean;
}

/** One copyable read-only line: its value, then its buttons at the right. No frame of its own. */
function DetailFieldItem({
	label,
	children,
	copied,
	copyName,
	onCopy,
	extraAction,
	singleLine,
}: DetailFieldProps) {
	const { t } = useLingui();
	const matched = copyName ? copied === copyName : false;
	return (
		// The value keeps 12rem, which grows with the text: with less beside them, the buttons go
		// under it rather than leave it a few letters a line. Basis 0, so a long value alone never
		// sends them under it.
		<div
			data-detail-row
			className={cn("flex items-center gap-2 min-h-8", !singleLine && "flex-wrap")}
		>
			<ClickToCopy
				onCopy={onCopy}
				className={cn("flex-1 basis-0", singleLine ? "min-w-0" : "min-w-[min(100%,12rem)]")}
			>
				{children}
			</ClickToCopy>
			<div className="ml-auto flex items-center gap-0.5 -mr-1.5">
				{extraAction}
				<Button
					variant="ghost"
					size="none"
					onClick={onCopy}
					className="p-1.5"
					aria-label={t`Copy ${label.toLowerCase()}`}
				>
					{matched ? <Check className="w-4 h-4 text-tint-ink" /> : <Copy className="w-4 h-4" />}
				</Button>
			</div>
		</div>
	);
}

/** One small label over its DetailField.Items: a row of the detail view, which draws the lines
 * between rows. */
function DetailFieldGroup({
	label,
	badge,
	children,
}: {
	label: string;
	badge?: string;
	children: ReactNode;
}) {
	return (
		<div>
			<p className="text-xs text-muted-foreground">
				{label}
				{badge && (
					<span className="ml-1.5 rounded-full bg-tint/15 px-1.5 py-px text-2xs font-semibold text-tint-ink">
						{badge}
					</span>
				)}
			</p>
			<div>{children}</div>
		</div>
	);
}

/** One labelled, copyable read-only field shared by every mode's detail view: a Group of one Item. */
export const DetailField = Object.assign(
	function DetailField(props: DetailFieldProps) {
		return (
			<DetailFieldGroup label={props.label} badge={props.badge}>
				<DetailFieldItem {...props} />
			</DetailFieldGroup>
		);
	},
	{ Group: DetailFieldGroup, Item: DetailFieldItem },
);

interface DetailNotesProps {
	label: string;
	value: string;
	copied: string | null;
	copy: (label: string, value: string) => void;
}

/** Notes for a detail view, as markdown. Copy takes the saved text, markers and all. */
export function DetailNotes({ label, value, copied, copy }: DetailNotesProps) {
	const { t } = useLingui();
	return (
		<div className="space-y-0.5">
			<div className="flex items-center justify-between">
				<p className="text-xs text-muted-foreground">{label}</p>
				<Button
					variant="ghost"
					size="none"
					onClick={() => copy("notes", value)}
					className="p-1.5 -my-1 -mr-1.5"
					aria-label={t`Copy ${label.toLowerCase()}`}
				>
					{copied === "notes" ? (
						<Check className="w-4 h-4 text-tint-ink" />
					) : (
						<Copy className="w-4 h-4" />
					)}
				</Button>
			</div>
			<ClickToCopy onCopy={() => copy("notes", value)}>
				<Markdown source={value || "-"} />
			</ClickToCopy>
		</div>
	);
}
