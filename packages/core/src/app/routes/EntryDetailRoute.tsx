import { useLingui } from "@lingui/react/macro";
import { useLocation, useNavigate, useParams } from "@tanstack/react-router";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useVault } from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { compareHlc, type Hlc, HlcSchema } from "../../sync/hlc";
import { isBreachCheckDue } from "../../util/pwned";
import { sharingPassword } from "../../vault/password-reuse";
import { MoveEntriesDialog } from "../components/MoveEntriesDialog";
import { useToast } from "../components/ui/toast";
import { BreachSweepContext } from "../hooks/useBreachSweep";
import { useDuplicateEntry } from "../hooks/useDuplicateEntry";
import { usePopOut } from "../hooks/usePopOut";
import { useRouteBack } from "../hooks/useRouteBack";
import { useTwoPane } from "../hooks/useTwoPane";
import { useVaultHealth } from "../hooks/useVaultHealth";
import { EntryDetail } from "../screens/EntryDetail/EntryDetail";
import { PasswordChange, type PasswordTask } from "../screens/VaultHealth/PasswordChange";

/** Route for a single entry's detail view; lazily refreshes login breach status. */
export function EntryDetailRoute() {
	const duplicate = useDuplicateEntry();
	const navigate = useNavigate();
	const back = useRouteBack();
	const { popOut, canPopOut, popOutWith, takeInitialDraft } = usePopOut();
	const twoPane = useTwoPane();
	const { entryId } = useParams({ from: "/_app/vault/$entryId" });
	const {
		entries,
		entryStamps,
		conflicts,
		openVersion,
		vaultOpen,
		deleteEntry,
		setEntriesArchived,
		touchEntry,
		setEntriesAcceptedRisks,
		readConflictVersions,
		resolveConflict,
		updateEntry,
	} = useVault();
	const { vaults, activeId } = useVaultRegistry();
	const [moving, setMoving] = useState(false);
	const entry = entries.find((e) => e.id === entryId);
	const fromHealth = useLocation({ select: (location) => location.state.fromHealth });
	const { report, rows, dispatch } = useVaultHealth();
	const { show } = useToast();
	const { t } = useLingui();
	const reusedBy = useMemo(() => sharingPassword(entries, entryId), [entries, entryId]);
	const [change, setChange] = useState<{ task: PasswordTask; owner: typeof dispatch }>();
	const close = useCallback(() => setChange(undefined), []);
	const begin = useCallback(
		(expected?: Hlc) => {
			const opened = openVersion(entryId);
			const row = rows.get(entryId);
			if (
				!row ||
				opened?.data.type !== "login" ||
				(expected && compareHlc(opened.hlc, expected) !== 0) ||
				opened.data.archivedAt !== undefined ||
				!opened.data.password ||
				conflicts.has(entryId)
			)
				return;
			setChange({
				owner: dispatch,
				task: { opened: { ...opened, data: opened.data }, initials: row.initials, site: row.site },
			});
		},
		[openVersion, entryId, rows, conflicts, dispatch],
	);
	const stamp = entryStamps.get(entryId);
	const consumed = useRef(false);
	useEffect(() => {
		if (consumed.current || !vaultOpen || !entry) return;
		consumed.current = true;
		const draft = takeInitialDraft();
		if (
			!stamp ||
			!draft ||
			typeof draft !== "object" ||
			!("changeLogin" in draft) ||
			draft.changeLogin !== entryId ||
			!("vaultId" in draft) ||
			draft.vaultId !== activeId ||
			!("stamp" in draft)
		)
			return;
		const previous = HlcSchema.safeParse(draft.stamp);
		if (previous.success) begin(previous.data);
	}, [entry, entryId, activeId, stamp, vaultOpen, takeInitialDraft, begin]);
	useEffect(() => {
		if (change && (change.owner !== dispatch || change.task.opened.data.id !== entryId)) close();
	}, [change, dispatch, entryId, close]);
	const { status, retry } = useContext(BreachSweepContext);
	const [check, setCheck] = useState<{
		id: string;
		session: typeof retry;
		state: "checking" | "failed";
	} | null>(null);
	const attempted = useRef<{ id: string; session: typeof retry } | null>(null);
	// Archived logins are checked when opened (what-you-can-store.mdx), not by the sweep.
	const due =
		entry?.type === "login" &&
		typeof entry.password === "string" &&
		!!entry.password &&
		isBreachCheckDue(entry.breach, Date.now());
	const runCheck = useCallback(async () => {
		if (!retry || !due || entry?.type !== "login") return;
		const request = { id: entryId, session: retry, state: "checking" as const };
		setCheck(request);
		const result = await retry(entryId, entry.password).catch(() => "failed" as const);
		setCheck((previous) =>
			previous !== request
				? previous
				: result === "failed"
					? { ...request, state: "failed" }
					: null,
		);
		return result;
	}, [retry, due, entry, entryId]);
	// A due login may be checked but unsaved in the sweep's batch; never race it automatically.
	useEffect(() => {
		if (
			!retry ||
			!due ||
			status !== "idle" ||
			(attempted.current?.id === entryId && attempted.current.session === retry)
		)
			return;
		const attempt = { id: entryId, session: retry };
		attempted.current = attempt;
		// A sweep that started first defers this one; check again once it ends.
		void runCheck().then((result) => {
			if (result === "deferred" && attempted.current === attempt) attempted.current = null;
		});
	}, [retry, entryId, due, status, runCheck]);
	const breachCheck =
		!due || !retry
			? undefined
			: status === "running" && entry?.archivedAt === undefined
				? "checking"
				: check?.id === entryId && check.session === retry
					? check.state
					: status === "halted"
						? "failed"
						: undefined;

	if (change?.owner === dispatch && change.task.opened.data.id === entryId)
		return <PasswordChange task={change.task} close={close} />;
	if (!entry) return null;

	// Hide a stored breach result while breach checking is off.
	const viewEntry =
		report.enabled || entry.type !== "login" ? entry : { ...entry, breach: undefined };

	return (
		<div className="flex-1 overflow-y-auto">
			<EntryDetail
				entry={viewEntry}
				onBack={twoPane && !fromHealth ? undefined : (back ?? undefined)}
				onPopOut={canPopOut ? popOut : undefined}
				onEdit={() => navigate({ to: "/vault/$entryId/edit", params: { entryId }, search: true })}
				onDelete={async () => {
					await deleteEntry(entryId);
					// Back, not a push: the list reopens where it was.
					if (back) back();
					else navigate({ to: "/vault" });
				}}
				onSetArchived={(archived) => setEntriesArchived([entryId], archived)}
				onDuplicate={() => duplicate(entry)}
				onMove={vaults.length > 1 ? () => setMoving(true) : undefined}
				// The tag filter lives in `q`, so picking a tag is just a search: one source of
				// truth, and the resulting URL is the same one typing `#tag` would produce.
				onSelectTag={(tag) => navigate({ to: "/vault", search: { q: `#${tag}` } })}
				onUse={() => void touchEntry(entryId)}
				onSetCustomFields={async (customFields) => {
					const { id: _id, ...data } = entry;
					await updateEntry(entryId, { ...data, customFields }, openVersion(entryId));
				}}
				conflict={conflicts.get(entryId)}
				onReadConflictVersions={() => readConflictVersions(entryId)}
				onResolveConflict={(choice) => resolveConflict(entryId, choice)}
				passwordReport={
					entry.type === "login"
						? {
								breachChecks: report.enabled,
								breachCheck,
								onRetryBreachCheck: runCheck,
								reusedBy,
								onShowReused: () => navigate({ to: "/vault", search: { samePassword: entryId } }),
								onSetAcceptedRisks: (kinds) =>
									void setEntriesAcceptedRisks([
										{ id: entry.id, password: entry.password, kinds },
									]).catch(() =>
										show({ message: t`Couldn't write to the vault.`, variant: "error" }),
									),
								onChangePassword:
									report.atRiskIds.has(entryId) && !conflicts.has(entryId) && (!canPopOut || stamp)
										? () =>
												canPopOut
													? popOutWith({ changeLogin: entryId, vaultId: activeId, stamp })
													: begin()
										: undefined,
								httpIndexes: new Set(
									report.http.filter((site) => site.id === entryId).map((site) => site.index),
								),
								onReviewWebsite: (index) => {
									const stamp = entryStamps.get(entryId);
									void navigate({
										to: "/vault/$entryId/edit",
										params: { entryId },
										search: true,
										state: { website: stamp && { index, stamp } },
									});
								},
							}
						: undefined
				}
			/>
			{moving && (
				<MoveEntriesDialog
					open
					entries={[entry]}
					onClose={() => setMoving(false)}
					onDone={() => setMoving(false)}
				/>
			)}
		</div>
	);
}
