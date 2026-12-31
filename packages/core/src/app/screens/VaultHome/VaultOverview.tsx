import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { useNavigate } from "@tanstack/react-router";
import { ChevronRight, ShieldCheck } from "lucide-react";
import { useVault } from "../../../hooks/useVault";
import { useVaultRegistry } from "../../../hooks/useVaultRegistry";
import { formatAgo } from "../../../util/format-date";
import { healthStatus, isClean } from "../../../vault/health";
import { displayLabel } from "../../../vault/vault-registry";
import { BrambleGlyph } from "../../components/BrambleGlyph";
import { EntryTile } from "../../components/EntryTile";
import { FormSectionHeading } from "../../components/ui/form-section";
import { useSyncSummary } from "../../hooks/useSyncSummary";
import { useVaultHealth } from "../../hooks/useVaultHealth";
import { SYNC_LOG_SEARCH } from "../Settings/settings-search";
import { EmptyVault } from "./EmptyVault";

/** How many recently used items the overview lists. */
const RECENT = 5;

/**
 * The right pane with nothing open, at two-pane widths: in an empty vault, the ways to fill it.
 * Otherwise the vault's name, how much is in it, how
 * many logins are at risk (a button that narrows the list to them), its sync, and what was used
 * last. Nothing opens by itself: the "first" item depends on the sort, and opening one would put
 * a login on screen unasked.
 */
export function VaultOverview() {
	const navigate = useNavigate();
	const { t } = useLingui();
	const { entries, ready } = useVault();
	const { activeId, vaults } = useVaultRegistry();
	const { report, items } = useVaultHealth();
	const status = healthStatus(report);
	const clean = isClean(report);
	const sync = useSyncSummary();

	const live = items.filter((item) => !item.archived);
	// Named as in the status bar, so the two share one message ("# items").
	const count = report.itemCount;
	const atRisk = report.atRiskIds.size;
	const recent = live
		.filter((item) => item.lastUsedAt !== undefined)
		.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))
		.slice(0, RECENT);

	const index = vaults.findIndex((v) => v.id === activeId);
	const vault = vaults[index];
	const open = (entryId: string) =>
		navigate({ to: "/vault/$entryId", params: { entryId }, search: true });

	// Until it has decrypted, the vault reads as empty; the overview's numbers would be as wrong.
	if (!ready) return null;
	if (entries.length === 0)
		return (
			<main className="flex-1 min-h-0 overflow-y-auto">
				<EmptyVault
					glyph
					onCreate={(type) =>
						void navigate({ to: "/vault/new/$type", params: { type }, search: true })
					}
				/>
			</main>
		);

	return (
		<main className="flex-1 min-h-0 overflow-y-auto">
			<div className="max-w-[34rem] mx-auto px-8 pt-16 pb-10">
				<BrambleGlyph className="size-14 text-tint-ink" />
				<h2 className="font-heading text-3xl mt-4">{vault ? displayLabel(vault, index) : null}</h2>
				<p className="mt-1 text-sm text-muted-foreground">
					<Plural value={count} one="# item" other="# items" />
					{sync && (
						<>
							{" · "}
							{sync.kind === "local" ? (
								<Trans>This device only</Trans>
							) : (
								<button
									type="button"
									onClick={() => void navigate({ to: "/settings", search: SYNC_LOG_SEARCH })}
									title={t`Show the sync log`}
									className="rounded-md text-sm font-normal hover:underline underline-offset-2"
								>
									{sync.kind === "stopped" ? (
										<Trans>Not syncing</Trans>
									) : sync.at !== undefined ? (
										<Trans>Synced {formatAgo(sync.at)}</Trans>
									) : (
										<Trans>Synced</Trans>
									)}
								</button>
							)}
						</>
					)}
				</p>
				<div className="mt-5 flex flex-wrap gap-3 items-center">
					{atRisk > 0 && (
						<button
							type="button"
							onClick={() =>
								void navigate({ to: "/vault", search: (prev) => ({ ...prev, health: "atRisk" }) })
							}
							className="inline-flex items-center gap-2 rounded-full bg-destructive/10 px-3.5 py-2 text-sm font-medium text-destructive hover:bg-destructive/15"
						>
							<span aria-hidden className="size-1.5 rounded-full bg-destructive" />
							<Trans>{atRisk} at risk</Trans>
						</button>
					)}
					{!atRisk && report.passwordCount > 0 && (
						<span
							className={
								clean
									? "rounded-full bg-success/10 px-3.5 py-2 text-sm font-medium text-success"
									: "rounded-full bg-muted px-3.5 py-2 text-sm font-medium text-muted-foreground"
							}
						>
							{status === "accepted" ? (
								<Trans>Only accepted password risks remain</Trans>
							) : status === "complete" ? (
								<Trans>No password alerts</Trans>
							) : status === "incomplete" ? (
								<Trans>Password checks incomplete</Trans>
							) : (
								<Trans>No weak or reused passwords</Trans>
							)}
						</span>
					)}
					<button
						type="button"
						className="inline-flex items-center gap-1.5 text-sm font-medium text-tint-ink rounded-md py-2 hover:underline"
						onClick={() =>
							void navigate({
								to: "/vault/health",
								search: (prev) => ({ ...prev, category: undefined }),
							})
						}
					>
						<ShieldCheck className="size-4" />
						<Trans>Vault Health</Trans>
						<ChevronRight className="size-4" />
					</button>
				</div>
				{recent.length > 0 && (
					<div className="mt-8">
						<FormSectionHeading title={<Trans>Recently used</Trans>} />
						<ul className="-mx-2">
							{recent.map(({ icon: Icon, ...item }) => (
								<li key={item.id}>
									<button
										type="button"
										onClick={() => void open(item.id)}
										className="w-full flex items-center gap-3 rounded-lg px-2 py-2 text-start hover:bg-muted"
									>
										<EntryTile
											name={item.name}
											site={item.site}
											icon={item.savedIcon}
											className="icon-sized flex items-center justify-center w-7 h-7 rounded-full shrink-0 text-[0.66rem] font-semibold"
										>
											{item.initials ?? <Icon className="w-3.5 h-3.5" />}
										</EntryTile>
										<span className="min-w-0 flex-1">
											<span className="block text-sm font-semibold truncate">{item.name}</span>
											<span className="block text-xs text-muted-foreground truncate">
												{item.secondary}
											</span>
										</span>
										<span className="shrink-0 text-xs text-muted-foreground">
											{formatAgo(item.lastUsedAt ?? 0, Date.now(), "narrow")}
										</span>
									</button>
								</li>
							))}
						</ul>
					</div>
				)}
			</div>
		</main>
	);
}
