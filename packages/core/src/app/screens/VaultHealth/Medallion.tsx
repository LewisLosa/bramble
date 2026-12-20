import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../components/ui/utils";

// Ten smooth lobes around the entry's own icon, or the check for a verified clean vault.
const outline = Array.from({ length: 121 }, (_, i) => {
	const angle = (i * Math.PI) / 60;
	const radius = 45 + 2.5 * Math.cos(10 * angle);
	return `${i ? "L" : "M"}${(50 + radius * Math.cos(angle)).toFixed(2)} ${(50 + radius * Math.sin(angle)).toFixed(2)}`;
}).join("");

export function Medallion({ children, large }: { children?: ReactNode; large?: boolean }) {
	return (
		<div
			aria-hidden
			className={cn(
				"relative grid place-items-center mx-auto",
				large
					? "size-full"
					: "size-[70px] @[421px]:size-[86px] [@media(max-height:660px)]:size-[60px] motion-safe:starting:scale-90 motion-safe:transition-transform duration-200",
				children ? "text-tint-ink" : "text-success",
			)}
		>
			<svg
				aria-hidden="true"
				viewBox="0 0 100 100"
				className="absolute inset-0 size-full fill-current opacity-15"
			>
				<path d={outline} />
			</svg>
			{children ?? <Check strokeWidth={3.5} className="size-1/2" />}
		</div>
	);
}
