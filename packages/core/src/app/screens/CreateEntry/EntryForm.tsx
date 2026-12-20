import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useMemo, useRef, useState } from "react";
import { type FieldValues, FormProvider, useForm, useWatch } from "react-hook-form";
import { usePlatform } from "../../../context/PlatformContext";
import type { BreachStatus, EntryData, EntryType } from "../../../hooks/useVault";
import { useVaultState } from "../../../hooks/useVault";
import { errorMessage } from "../../../util/error-message";
import { allTags } from "../../../vault/tags";
import { Button } from "../../components/ui/button";
import { getEntryMode } from "../../entry-modes";
import {
	CUSTOM_FIELDS_NAME,
	CustomFieldsEditor,
	customFieldsToForm,
	formToCustomFields,
} from "../../entry-modes/custom-fields";
import {
	formToIcon,
	ICON_NAME,
	IconButton,
	IconSlotProvider,
	iconToForm,
} from "../../entry-modes/icon";
import { formToTags, TAGS_NAME, TagsEditor, tagsToForm } from "../../entry-modes/tags";
import { holdLock, setPressSave } from "../../entry-save";
import { useTitleWithKeys } from "../../hooks/useVaultShortcuts";

/**
 * Serializable snapshot of the live form, carried verbatim through a pop-out
 * handoff. Loosely typed: its shape depends on the active mode.
 */
export type EntryFormDraft = FieldValues;

/** A save still running after this is stuck behind something, not merely slow. */
const STALLED_SAVE_MS = 15_000;

interface EntryFormProps {
	// Keep stable for the host's lifetime: callers key the host by type, so a
	// type change remounts it.
	type: EntryType;
	defaultUrl?: string;
	initialEntry?: EntryData;
	/** Creating, even though `initialEntry` seeds the form (a duplicate, a captured login). */
	isNew?: boolean;
	initialBreach?: BreachStatus;
	focusWebsite?: number;
	// Restored pop-out snapshot; wins over initialEntry / defaultUrl when present.
	draftValues?: EntryFormDraft;
	registerDraft?: (getter: (() => EntryFormDraft) | null) => void;
	submitLabel?: string;
	onBack: () => void;
	/** Where a successful save leaves to; onBack when absent. */
	onSaved?: () => void;
	onSave: (data: EntryData) => Promise<void>;
}

/** Shared create/edit form chrome for any entry mode; inputs and form-entry mapping come from the mode descriptor. */
export function EntryForm({
	type,
	defaultUrl = "",
	initialEntry,
	isNew = false,
	initialBreach,
	focusWebsite,
	draftValues,
	registerDraft,
	submitLabel,
	onBack,
	onSaved = onBack,
	onSave,
}: EntryFormProps) {
	const { t } = useLingui();
	const titleWithKeys = useTitleWithKeys();
	const mode = getEntryMode(type);
	const [busy, setBusy] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);
	// Set once a save outlives STALLED_SAVE_MS: what it waits on, as far as the host can tell.
	const [stalledOn, setStalledOn] = useState<string[] | null>(null);
	const { shell } = usePlatform();
	// The vault's existing tags, so the editor can suggest them rather than let the user
	// invent a second spelling of one they already have.
	const { entries } = useVaultState();
	const tagSuggestions = useMemo(() => allTags(entries), [entries]);

	const methods = useForm<FieldValues>({
		// A restored draft wins (it already carries custom fields); otherwise seed
		// from the stored entry (edit) or a blank form (create), plus shared custom fields.
		defaultValues: draftValues ?? {
			...(initialEntry ? mode.toForm(initialEntry) : mode.emptyForm({ defaultUrl })),
			[CUSTOM_FIELDS_NAME]: customFieldsToForm(initialEntry?.customFields),
			[TAGS_NAME]: tagsToForm(initialEntry?.tags),
			[ICON_NAME]: iconToForm(initialEntry?.icon),
		},
	});
	const { handleSubmit, getValues } = methods;

	useEffect(() => {
		if (!registerDraft) return;
		registerDraft(() => getValues());
		return () => registerDraft(null);
	}, [registerDraft, getValues]);

	const saveRef = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		setPressSave(() => {
			// Focus first, as a click moves it: leaving the tag field is what adds a tag typed there.
			saveRef.current?.focus();
			saveRef.current?.click();
		});
		return () => setPressSave(null);
	}, []);

	const onSubmit = async (values: FieldValues) => {
		setSaveError(null);
		setBusy(true);
		const releaseLock = holdLock();
		const watchdog = setTimeout(() => {
			const waiting = shell.pendingNativeCalls?.() ?? [];
			console.warn("[vault] a save is still running, waiting on:", waiting.join(", ") || "unknown");
			setStalledOn(waiting);
			releaseLock(true);
		}, STALLED_SAVE_MS);
		try {
			await onSave({
				...mode.toEntry(values),
				customFields: formToCustomFields(values[CUSTOM_FIELDS_NAME]),
				tags: formToTags(values[TAGS_NAME]),
				icon: formToIcon(values[ICON_NAME]),
			});
			onSaved();
			releaseLock(true);
		} catch (e) {
			setSaveError(errorMessage(e));
			releaseLock(false);
		} finally {
			clearTimeout(watchdog);
			setStalledOn(null);
			setBusy(false);
		}
	};

	const Fields = mode.Fields;
	// Label verbatim so acronyms keep their case (e.g. "SSH key").
	const modeLabel = mode.label;
	const heading =
		initialEntry && !isNew ? <Trans>Edit {modeLabel}</Trans> : <Trans>New {modeLabel}</Trans>;
	const label = submitLabel ?? t`Save ${modeLabel}`;

	return (
		<main className="max-w-5xl mx-auto w-full flex-1 min-h-0 flex flex-col">
			<FormProvider {...methods}>
				{/* data-form-type="other" marks this as an entry editor, not a login form, so
				    browsers/peer managers don't save/autofill. Chrome ignores autoComplete="off"
				    on bare login forms, hence the hint. noValidate: a field the browser refuses
				    stops the save with a bubble that extension popups may not show, so each field
				    says what's wrong itself. */}
				<form
					onSubmit={handleSubmit(onSubmit)}
					noValidate
					autoComplete="off"
					data-form-type="other"
					className="flex-1 min-h-0 flex flex-col"
				>
					{/* Cancel and Save never scroll away: only the fields do. */}
					<div className="shrink-0 grid grid-cols-[1fr_auto_1fr] items-center gap-2 px-3 pt-2.5 pb-2">
						<Button
							variant="text"
							size="none"
							onClick={onBack}
							disabled={busy}
							className="justify-self-start px-1.5 py-1 text-sm"
						>
							<Trans>Cancel</Trans>
						</Button>
						<h2 className="font-heading text-lg leading-tight text-center truncate">{heading}</h2>
						<Button
							ref={saveRef}
							type="submit"
							variant="primary"
							size="none"
							disabled={busy}
							// "Save" on the button, the whole label ("Save Login") in its name: the word on
							// screen is part of what a screen reader says.
							aria-label={busy ? undefined : label}
							title={busy ? undefined : titleWithKeys(label, "S")}
							className="justify-self-end px-4 py-1 text-sm font-semibold"
						>
							{busy ? t`Saving…` : t`Save`}
						</Button>
					</div>
					{(saveError || (busy && stalledOn)) && (
						<div className="shrink-0 px-4 pb-2">
							{saveError && (
								<p className="text-xs text-destructive" title={saveError}>
									{saveError}
								</p>
							)}
							{busy && stalledOn && (
								<p className="text-xs text-muted-foreground">
									<Trans>Still saving. This is taking longer than it should.</Trans>
									{stalledOn.length > 0 && (
										<span className="block truncate" title={stalledOn.join(", ")}>
											{stalledOn.join(", ")}
										</span>
									)}
								</p>
							)}
						</div>
					)}

					<div className="flex-1 min-h-0 overflow-y-auto px-4 pt-1 pb-8 space-y-3">
						{/* Each mode's name field takes the icon at its left (NameRow). */}
						<IconSlotProvider value={<EntryIconButton mode={mode} />}>
							<Fields initialBreach={initialBreach} focusWebsite={focusWebsite} />
						</IconSlotProvider>
						<TagsEditor suggestions={tagSuggestions} />
						<CustomFieldsEditor entryType={type} />
					</div>
				</form>
			</FormProvider>
		</main>
	);
}

/** The icon button, its tile drawn from the entry as the form has it now. */
function EntryIconButton({ mode }: { mode: ReturnType<typeof getEntryMode> }) {
	const values = useWatch();
	let row: ReturnType<typeof mode.row> | null = null;
	try {
		row = mode.row({ ...mode.toEntry(values), id: "" });
	} catch {
		// A half-filled form a mode can't read yet: the tile falls back to the type icon.
	}
	const Icon = row?.icon ?? mode.icon;
	return (
		<IconButton
			name={typeof values.name === "string" ? values.name : ""}
			site={row?.site}
			fallback={
				row?.initials ? (
					<span className="text-xs font-semibold">{row.initials}</span>
				) : (
					<Icon className="w-4 h-4" />
				)
			}
		/>
	);
}
