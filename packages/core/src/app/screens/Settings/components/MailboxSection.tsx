import { i18n } from "@lingui/core";
import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useCan, usePlatform } from "../../../../context/PlatformContext";
import { usePrefs } from "../../../../hooks/usePrefs";
import { useVaultRegistry } from "../../../../hooks/useVaultRegistry";
import {
	type MembersResponse,
	mailboxStatusKey,
	parseMailboxServer,
} from "../../../../sync/mailbox";
import { Button } from "../../../components/ui/button";
import { InlineConfirm } from "../../../components/ui/inline-confirm";
import { PillTab, PillTabs } from "../../../components/ui/segmented";
import { TextField } from "../../../components/ui/text-field";
import { Toggle } from "../../../components/ui/toggle";
import { cn } from "../../../components/ui/utils";
import { useMailboxStatus } from "../../../hooks/useMailboxStatus";
import { MailboxStatusText } from "../sync/mailbox-status";
import { useOpenSyncPage } from "../sync/sync-pages";
import { HostedAccount, HostedSignIn } from "./MailboxAccount";
import { Section } from "./primitives";

type Member = MembersResponse["members"][number];
const DAY_MS = 86_400_000;

/** Each mailbox member by roster key, refreshed after every round; null while none runs. */
export function useMailboxCheckIns(): Map<string, Member> | null {
	const { shell, storage } = usePlatform();
	const { activeId } = useVaultRegistry();
	const [members, setMembers] = useState<Member[] | null>(null);
	useEffect(() => {
		if (!shell.mailboxMembers || !activeId) return;
		let live = true;
		const read = () =>
			void shell
				.mailboxMembers?.()
				.then((m) => live && setMembers(m))
				.catch(() => {});
		read();
		const off = storage.subscribeMeta?.(mailboxStatusKey(activeId), read);
		return () => {
			live = false;
			off?.();
		};
	}, [shell, storage, activeId]);
	return useMemo(() => (members ? new Map(members.map((m) => [m.sigKey, m])) : null), [members]);
}

/** A device row's mailbox line. The server keeps only the day, so that is all it can say. */
export function MailboxCheckIn({ member }: { member: Member | undefined }) {
	if (!member) return null;
	if (member.status !== "active" || member.lastCheckedDay === null) {
		return (
			<div className="text-xs text-muted-foreground">
				<Trans>Not using the mailbox</Trans>
			</div>
		);
	}
	const today = Math.floor(Date.now() / DAY_MS);
	const date = new Date(member.lastCheckedDay * DAY_MS).toLocaleDateString(i18n.locale || "en", {
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	});
	return (
		<div className="text-xs text-muted-foreground">
			{member.lastCheckedDay >= today ? (
				<Trans>Mailbox check-in: today</Trans>
			) : (
				<Trans>Mailbox check-in: {date}</Trans>
			)}
		</div>
	);
}

/**
 * The Sync tab's Mailbox page (docs/mailbox-service.md): sync between devices that are never
 * online together. Two tabs pick where it lives, Bramble's (the default) or a server of one's
 * own, and a dot marks the one in use; while the hosted service is off there are no tabs, only
 * the server. Before this vault syncs with another device there's no group to make a mailbox for,
 * so it shows disabled.
 */
export function MailboxSection({ connected }: { connected: boolean }) {
	const { t } = useLingui();
	const { shell } = usePlatform();
	const { prefs, update } = usePrefs();
	const { activeId } = useVaultRegistry();
	const enabled = useCan("mailboxSync");
	const hosted = useCan("mailboxHosted");
	const status = useMailboxStatus(activeId);
	const config = prefs.mailbox;
	// Until one is picked, the tab follows the group's mailbox, which may load after the first render.
	const [picked, setTab] = useState<Where | null>(null);
	const tab = picked ?? config?.kind ?? "hosted";
	const [url, setUrl] = useState(config?.kind === "custom" ? config.url : "");
	const [token, setToken] = useState("");
	const [error, setError] = useState<"url" | "token" | null>(null);
	const [syncing, setSyncing] = useState(false);
	const [confirmStop, setConfirmStop] = useState(false);
	const openPage = useOpenSyncPage();

	if (!enabled || !shell.mailboxSyncNow) return null;

	const save = () => {
		const parsed = parseMailboxServer({ url, token });
		if (!parsed.ok) {
			setError(parsed.field);
			return;
		}
		setError(null);
		void update("mailbox", parsed.config);
	};

	const syncNow = async () => {
		setSyncing(true);
		try {
			await shell.mailboxSyncNow?.();
		} catch {
			// The status line reports what happened.
		} finally {
			setSyncing(false);
		}
	};

	// The mailbox is the group's, so there is nothing to sign in for until a device is added.
	const notConnected = (
		<button
			type="button"
			onClick={() => openPage("devices")}
			className="text-xs font-medium text-tint-ink hover:underline underline-offset-2"
		>
			<Trans>Add a device first</Trans>
		</button>
	);

	const inUse: Where | null = config && connected ? config.kind : null;
	// A group already on Bramble's mailbox keeps its tab while new sign-ins are off.
	const tabs = hosted || inUse === "hosted";
	const shown: Where = tabs ? tab : "custom";
	const why = !inUse && (
		<p className="text-sm">
			<Trans>The mailbox keeps changes for devices that are offline.</Trans>
		</p>
	);

	const serverForm = (
		<div className="space-y-3">
			<p className="text-xs text-muted-foreground">
				<Trans>Run the mailbox on a server of your own.</Trans>
			</p>
			<TextField
				label={t`Server address`}
				value={url}
				onChange={(e) => setUrl(e.target.value)}
				disabled={!connected}
				error={
					error === "url" ? (
						<Trans>Enter just the server's address, like https://mailbox.example.com</Trans>
					) : undefined
				}
			/>
			<TextField
				label={t`Access token, if your server uses one`}
				type="password"
				value={token}
				onChange={(e) => setToken(e.target.value)}
				disabled={!connected}
				error={
					error === "token" ? (
						<Trans>A token is at least 16 letters, digits, dashes or underscores</Trans>
					) : undefined
				}
			/>
			{!connected && <p className="text-xs text-muted-foreground">{notConnected}</p>}
			<Button variant="primary" onClick={save} disabled={!connected}>
				<Trans>Use this server</Trans>
			</Button>
		</div>
	);

	const inUsePanel = config && (
		<>
			<div className="flex items-center gap-2 text-sm">
				<span
					aria-hidden
					className={cn(
						"size-2 shrink-0 rounded-full",
						status?.status === "synced" || status?.status === "waiting"
							? "bg-success"
							: "bg-warning",
					)}
				/>
				<span className="min-w-0 flex-1">
					{status ? <MailboxStatusText record={status} /> : <Trans>On</Trans>}
				</span>
				<button
					type="button"
					onClick={() => void syncNow()}
					disabled={syncing}
					className="shrink-0 text-sm font-medium text-tint-ink hover:underline underline-offset-2 disabled:opacity-60"
				>
					{syncing ? <Trans>Syncing…</Trans> : <Trans>Sync now</Trans>}
				</button>
			</div>
			{config.kind === "hosted" ? (
				<Section title={t`Account`}>
					<HostedAccount record={status?.account} />
				</Section>
			) : (
				<Section title={t`Server`}>
					<p className="text-sm text-muted-foreground font-mono break-all">{config.url}</p>
				</Section>
			)}
			<Section title={t`This device`}>
				<div className="flex items-center justify-between gap-3">
					<p className="text-sm font-medium">{t`Use the mailbox on this device`}</p>
					<Toggle
						checked={!prefs.mailboxOff}
						onChange={(on) => void update("mailboxOff", !on)}
						label={t`Use the mailbox on this device`}
					/>
				</div>
			</Section>
			<div className="pt-6">
				<InlineConfirm
					align="start"
					variant="destructiveOutline"
					armed={confirmStop}
					onArmedChange={setConfirmStop}
					prompt={<Trans>Every device stops syncing through it.</Trans>}
					confirmLabel={<Trans>Stop</Trans>}
					onConfirm={() => update("mailbox", null)}
					trigger={(arm) => (
						<button
							type="button"
							onClick={arm}
							className="text-sm font-medium text-destructive hover:underline underline-offset-2"
						>
							<Trans>Stop using the mailbox</Trans>
						</button>
					)}
				/>
			</div>
		</>
	);

	const tabLabel = (where: Where, label: ReactNode) => (
		<span className="inline-flex items-center gap-1.5">
			{inUse === where && (
				<>
					<span
						aria-hidden
						className={cn(
							"size-1.5 shrink-0 rounded-full",
							// The chosen pill is filled with the text colour: a green that holds on it.
							shown === where
								? "bg-[color-mix(in_oklab,var(--success),var(--background)_45%)]"
								: "bg-success",
						)}
					/>
					<span className="sr-only">
						<Trans>In use:</Trans>
					</span>
				</>
			)}
			{label}
		</span>
	);

	return (
		<div className="space-y-4 pt-4">
			{tabs && (
				<PillTabs>
					<PillTab active={shown === "hosted"} onClick={() => setTab("hosted")}>
						{tabLabel("hosted", <Trans>Hosted by Bramble</Trans>)}
					</PillTab>
					<PillTab active={shown === "custom"} onClick={() => setTab("custom")}>
						{tabLabel("custom", <Trans>Self-hosted</Trans>)}
					</PillTab>
				</PillTabs>
			)}
			{shown === inUse ? (
				inUsePanel
			) : shown === "hosted" ? (
				<>
					{why}
					<HostedSignIn disabledReason={connected ? undefined : notConnected} />
				</>
			) : (
				<>
					{!tabs && why}
					{serverForm}
				</>
			)}
		</div>
	);
}

type Where = "hosted" | "custom";
