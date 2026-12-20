import { Trans } from "@lingui/react/macro";
import { useShortcutKeys } from "../hooks/useVaultShortcuts";
import { KeyHint, KeyHints } from "./ui/kbd";
import { cn } from "./ui/utils";

/**
 * The open vault's shortcuts, at the end of a bar. Each shows only where it fits on the bar's line:
 * a second line for them would take a row from the list. Nothing where the app has none.
 */
export function VaultKeyHints({ save, className }: { save?: boolean; className?: string }) {
	const keys = useShortcutKeys();
	if (!keys) return null;
	return (
		<KeyHints
			className={cn(
				"flex-1 min-w-0 h-[2em] -my-[0.5em] flex-wrap justify-end overflow-hidden",
				className,
			)}
		>
			{/* As high as what shows, so a hint that wraps does so out of sight. */}
			<span className="h-full" />
			{save && (
				<KeyHint keys={[keys("S")]}>
					<Trans>Save</Trans>
				</KeyHint>
			)}
			<KeyHint keys={[keys("L")]}>
				<Trans context="lock the vault">Lock</Trans>
			</KeyHint>
		</KeyHints>
	);
}

/** The keys in the window's bottom corner, as on the unlock screen. An empty character gives the bar
 * a line's height, so its edge meets the list's. */
export function VaultKeysBar({ save = false }: { save?: boolean }) {
	if (!useShortcutKeys()) return null;
	return (
		<footer className="shrink-0 flex items-center border-t border-border px-4 py-1.5 text-xs text-muted-foreground pointer-coarse:hidden before:content-['\200b']">
			<VaultKeyHints save={save} />
		</footer>
	);
}
