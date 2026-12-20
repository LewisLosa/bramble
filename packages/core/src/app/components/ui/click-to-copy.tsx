import type { ReactNode } from "react";
import { cn } from "./utils";

/**
 * A value that copies when clicked, as the copy button beside it does: that button stays the way
 * in for keyboards and screen readers. A link or control inside keeps its own click, and a click
 * that ends a text selection leaves the selection to be copied.
 */
export function ClickToCopy({
	onCopy,
	className,
	children,
}: {
	onCopy: () => void;
	className?: string;
	children: ReactNode;
}) {
	return (
		<div
			className={cn("cursor-pointer", className)}
			onClick={(e) => {
				if ((e.target as Element).closest("a, button, input, label")) return;
				if (window.getSelection()?.toString()) return;
				onCopy();
			}}
		>
			{children}
		</div>
	);
}
