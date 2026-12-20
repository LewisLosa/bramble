import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { Check, Copy, Eye, EyeOff, GripVertical, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useFieldArray, useFormContext, useWatch } from "react-hook-form";
import type { CustomField, EntryType } from "../../hooks/useVault";
import { linkTarget } from "../../util/url";
import {
	type CustomFieldKind,
	codesOf,
	fieldKind,
	nextUnusedCode,
	parseRecoveryCodes,
	setCodeUsed,
} from "../../vault/custom-fields";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import { ClickToCopy } from "../components/ui/click-to-copy";
import { FieldAction } from "../components/ui/field-action";
import { FormSectionAdd, FormSectionHeading } from "../components/ui/form-section";
import { SelectField } from "../components/ui/select-field";
import { TextArea } from "../components/ui/text-area";
import { TextField } from "../components/ui/text-field";
import { cn } from "../components/ui/utils";
import { useDragReorder } from "../hooks/useDragReorder";
import { useRevealState } from "../hooks/useRevealState";
import { DetailField, DetailValue, LargeTypeButton, NumberedChars } from "./DetailField";

/** Form-side shape of a custom field. See docs/custom-fields.md. */
export interface CustomFieldFormValue {
	key: string;
	value: string;
	type: CustomFieldKind;
	/** Recovery codes: the codes marked used. */
	used?: string[];
	/** Recovery codes being pasted; absent while the saved codes show as a list. */
	paste?: string;
	/** Properties this build doesn't know (a newer build's), carried through an edit. */
	extra?: Record<string, unknown>;
}

/** Top-level form-values key for custom fields, shared by the editor and every mode host. */
export const CUSTOM_FIELDS_NAME = "customFields";

/** Map persisted custom fields to their form-side shape. */
export function customFieldsToForm(fields: CustomField[] | undefined): CustomFieldFormValue[] {
	return (fields ?? []).map((f) => {
		const { key, value, hidden: _hidden, type, used, ...rest } = f;
		const kind = fieldKind(f);
		// A type a newer build made shows as text or password here, and stays what it was.
		const extra: Record<string, unknown> = type && type !== kind ? { ...rest, type } : rest;
		return {
			key,
			value,
			type: kind,
			...(used ? { used } : {}),
			...(Object.keys(extra).length > 0 ? { extra } : {}),
		};
	});
}

/** The codes a paste saves: what parseRecoveryCodes finds, or every line when it finds none. */
function pastedCodes(text: string): { codes: string[]; skipped: string[] } {
	const found = parseRecoveryCodes(text);
	if (found.codes.length > 0) return found;
	return { codes: found.skipped, skipped: [] };
}

/** Collapse form values to persisted custom fields, dropping unnamed rows. Returns undefined when empty. */
export function formToCustomFields(
	values: CustomFieldFormValue[] | undefined,
): CustomField[] | undefined {
	const out: CustomField[] = [];
	for (const f of values ?? []) {
		const key = f.key.trim();
		if (!key) continue;
		let value = f.value;
		let used: string[] | undefined;
		if (f.type === "codes") {
			if (f.paste !== undefined) value = pastedCodes(f.paste).codes.join("\n");
			else {
				const kept = new Set(codesOf({ key, value }));
				used = f.used?.filter((c) => kept.has(c));
			}
		}
		const hidden = f.type === "password" || f.type === "codes";
		const typed = f.type === "link" || f.type === "codes" || f.type === "login-id";
		out.push({
			...f.extra,
			key,
			value,
			...(hidden ? { hidden: true } : {}),
			...(typed ? { type: f.type } : {}),
			...(used?.length ? { used } : {}),
		});
	}
	return out.length > 0 ? out : undefined;
}

/** Quick-copy actions for a vault-list row (fields with a value only). Recovery codes copy the next
 *  unused one. */
export function customFieldsCopyItems(
	fields: CustomField[] | undefined,
): { label: string; value: string }[] {
	return (fields ?? []).flatMap((f) => {
		const value = fieldKind(f) === "codes" ? nextUnusedCode(f) : f.value;
		return value ? [{ label: f.key, value }] : [];
	});
}

/** Searchable text contributed by custom fields (keys + values). */
export function customFieldsSearchText(fields: CustomField[] | undefined): string {
	return (fields ?? []).map((f) => `${f.key} ${f.value}`).join(" ");
}

/** Custom-fields editor, shared by every mode's form. Must render inside the host's <FormProvider>. */
export function CustomFieldsEditor({ entryType }: { entryType: EntryType }) {
	const { control } = useFormContext();
	const { t } = useLingui();
	const { fields, append, remove, move } = useFieldArray({ control, name: CUSTOM_FIELDS_NAME });
	const values = (useWatch({ control, name: CUSTOM_FIELDS_NAME }) ?? []) as CustomFieldFormValue[];
	const sort = useDragReorder(fields.length, move);

	return (
		<div>
			<FormSectionHeading
				title={<Trans>Custom fields</Trans>}
				action={
					<FormSectionAdd onClick={() => append({ key: "", value: "", type: "text" })}>
						<Trans>Add field</Trans>
					</FormSectionAdd>
				}
			/>

			{fields.length > 0 ? (
				<div ref={sort.listRef} className="relative -mb-3 divide-y divide-border/50">
					{fields.map((field, index) => {
						const name = values[index]?.key.trim() || t`Field ${index + 1}`;
						const lifted = sort.lifted === index;
						return (
							<div
								key={field.id}
								data-sort-row
								style={
									sort.dragging ? { transform: `translateY(${sort.offsetOf(index)}px)` } : undefined
								}
								className={cn(
									"flex gap-1.5 py-3 bg-background",
									lifted && "relative z-10 rounded-xl shadow-lg ring-1 ring-border px-2 -mx-2",
									sort.dragging &&
										!lifted &&
										"opacity-60 transition-transform duration-150 ease-out",
								)}
							>
								<button
									type="button"
									{...sort.handleProps(index, name)}
									aria-label={t`Move ${name}`}
									className={cn(
										"icon-sized shrink-0 self-start mt-3 -ml-1 p-0.5 rounded touch-none cursor-grab",
										"text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
										lifted && "text-tint-ink cursor-grabbing",
									)}
								>
									<GripVertical className="w-4 h-4" />
								</button>
								<CustomFieldRow
									index={index}
									entryType={entryType}
									savedCodes={(field as unknown as CustomFieldFormValue).type === "codes"}
									onRemove={() => remove(index)}
								/>
							</div>
						);
					})}
				</div>
			) : (
				<p className="text-xs text-muted-foreground">
					<Trans>Store extra details, like security questions or account numbers.</Trans>
				</p>
			)}
			<p aria-live="polite" className="sr-only">
				{sort.announcement}
			</p>
		</div>
	);
}

function CustomFieldRow({
	index,
	entryType,
	savedCodes,
	onRemove,
}: {
	index: number;
	entryType: EntryType;
	/** The field opened as recovery codes, so it has saved codes to go back to. */
	savedCodes: boolean;
	onRemove: () => void;
}) {
	const { register, control, getValues, setValue } = useFormContext();
	const { t } = useLingui();
	const path = `${CUSTOM_FIELDS_NAME}.${index}`;
	const type = useWatch({ control, name: `${path}.type` }) as CustomFieldKind;
	const value = (useWatch({ control, name: `${path}.value` }) ?? "") as string;
	const username = (useWatch({ control, name: "username" }) ?? "") as string;
	const [shown, setShown] = useState(false);

	const onTypeChange = (next: CustomFieldKind) => {
		const all = getValues(CUSTOM_FIELDS_NAME) as CustomFieldFormValue[];
		if (next === "login-id") {
			// One Login ID a login: the field that had it goes back to Text.
			all.forEach((f, i) => {
				if (i !== index && f.type === "login-id")
					setValue(`${CUSTOM_FIELDS_NAME}.${i}.type`, "text");
			});
		}
		if (next === "codes") {
			setValue(`${path}.paste`, all[index]?.value ?? "");
			setValue(`${path}.used`, undefined);
			if (!all[index]?.key.trim()) setValue(`${path}.key`, t`Recovery codes`);
		} else if (all[index]?.paste !== undefined) {
			setValue(`${path}.value`, pastedCodes(all[index].paste ?? "").codes.join("\n"));
			setValue(`${path}.paste`, undefined);
		}
	};

	let valueField: ReactNode;
	if (type === "codes") {
		valueField = <CodesEditor path={path} saved={savedCodes} />;
	} else {
		const masked = type === "password" && !shown;
		valueField = (
			<TextField
				label={t`Value`}
				type={masked ? "password" : "text"}
				autoComplete="off"
				endAdornment={
					type === "password" ? (
						<FieldAction
							onClick={() => setShown((s) => !s)}
							aria-label={shown ? t`Hide value` : t`Show value`}
						>
							{shown ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
						</FieldAction>
					) : undefined
				}
				{...register(`${path}.value`)}
			/>
		);
	}

	return (
		<div className="flex-1 min-w-0 space-y-3">
			<div className="flex gap-2 items-start">
				<div className="flex-1 min-w-0">
					<TextField label={t`Field name`} type="text" {...register(`${path}.key`)} />
				</div>
				<div className="w-40 shrink-0">
					<SelectField
						label={t`Type`}
						{...register(`${path}.type`, {
							onChange: (e) => onTypeChange(e.target.value as CustomFieldKind),
						})}
					>
						<option value="text">{t`Text`}</option>
						<option value="password">{t`Password`}</option>
						<option value="link">{t({ message: "Link", context: "custom field type" })}</option>
						<option value="codes">{t`Recovery codes`}</option>
						{(entryType === "login" || type === "login-id") && (
							<option value="login-id">{t`Login ID`}</option>
						)}
					</SelectField>
				</div>
				<Button
					variant="ghost"
					size="none"
					onClick={onRemove}
					className="mt-2.5 shrink-0 p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
					aria-label={t`Remove field`}
				>
					<X className="w-4 h-4" />
				</Button>
			</div>
			{valueField}
			{type === "link" && value.trim() && <LinkHint value={value} />}
			{type === "login-id" && (
				<p className="-mt-1.5 px-1 text-xs text-muted-foreground">
					{username.trim() ? (
						<Trans>
							Fills the username box instead of <span className="font-mono">{username}</span>
						</Trans>
					) : (
						<Trans>Fills the username box</Trans>
					)}
				</p>
			)}
		</div>
	);
}

/** What a Link field opens, under its value. */
function LinkHint({ value }: { value: string }) {
	const target = linkTarget(value);
	if (target) {
		return (
			<p className="-mt-1.5 px-1 text-xs text-muted-foreground truncate">
				<Trans>
					Opens <span className="font-mono text-foreground">{target}</span>
				</Trans>
			</p>
		);
	}
	const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(value.trim())?.[1]?.toLowerCase();
	return (
		<p className="-mt-1.5 px-1 text-xs text-warning">
			{scheme ? (
				<Trans>Saved as text. Bramble doesn't open {scheme}: links</Trans>
			) : (
				<Trans>Saved as text</Trans>
			)}
		</p>
	);
}

/** Recovery codes in the editor: a paste box with what it found, or the saved codes to tick. */
function CodesEditor({ path, saved }: { path: string; saved: boolean }) {
	const { register, control, setValue } = useFormContext();
	const { t } = useLingui();
	const value = (useWatch({ control, name: `${path}.value` }) ?? "") as string;
	const used = (useWatch({ control, name: `${path}.used` }) ?? []) as string[];
	const paste = useWatch({ control, name: `${path}.paste` }) as string | undefined;

	if (paste === undefined) {
		const codes = codesOf({ key: "", value });
		return (
			<div>
				{codes.length > 0 && (
					<ul className="divide-y divide-border/50">
						{codes.map((code, i) => (
							<CodeRow key={code} n={i + 1} code={code} shown used={used.includes(code)}>
								<Checkbox
									checked={used.includes(code)}
									onChange={(on) =>
										setValue(
											`${path}.used`,
											on ? [...used, code] : used.filter((c) => c !== code),
											{ shouldDirty: true },
										)
									}
									ariaLabel={t`Code ${i + 1} used`}
								/>
							</CodeRow>
						))}
					</ul>
				)}
				<Button
					variant="text"
					size="none"
					onClick={() => setValue(`${path}.paste`, "", { shouldDirty: true })}
					className="mt-2 text-sm"
				>
					<Trans>Replace with new codes</Trans>
				</Button>
			</div>
		);
	}

	const found = pastedCodes(paste ?? "");
	return (
		<div className="space-y-2.5">
			<TextArea
				label={t`Paste your codes`}
				rows={4}
				autoGrow
				spellCheck={false}
				autoComplete="off"
				className="font-mono"
				{...register(`${path}.paste`)}
			/>
			{(paste ?? "").trim() && (
				<div className="rounded-xl bg-tint/10 px-3 py-2.5 text-sm" role="status">
					<p className="font-medium">
						{plural(found.codes.length, { one: "# code found", other: "# codes found" })}
					</p>
					{found.codes.length > 0 && (
						<ol className="mt-1.5 grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-x-3 gap-y-1">
							{found.codes.map((code, i) => (
								<li key={code} className="flex gap-1.5 font-mono text-xs">
									<span className="w-4 shrink-0 text-right font-sans text-muted-foreground tabular-nums">
										{i + 1}
									</span>
									<span className="break-all">{code}</span>
								</li>
							))}
						</ol>
					)}
					{found.skipped.length > 0 && (
						<p className="mt-2 text-xs text-warning">
							<Trans>Removed:</Trans>{" "}
							<span className="font-mono text-foreground">{found.skipped.join(", ")}</span>
						</p>
					)}
				</div>
			)}
			{saved && (
				<Button
					variant="text"
					size="none"
					onClick={() => setValue(`${path}.paste`, undefined, { shouldDirty: true })}
					className="text-sm"
				>
					<Trans>Keep the saved codes</Trans>
				</Button>
			)}
		</div>
	);
}

/** One recovery code: its number, the code, then its controls. */
function CodeRow({
	n,
	code,
	shown,
	used,
	onCopy,
	children,
}: {
	n: number;
	code: string;
	shown: boolean;
	used: boolean;
	/** In the details, where a click on the code copies it; the editor has nothing to copy. */
	onCopy?: () => void;
	children: ReactNode;
}) {
	const className = cn(
		"flex-1 min-w-0 font-mono text-sm break-all",
		used && "line-through text-muted-foreground",
	);
	const text = shown ? code : "•".repeat(Math.min(code.length, 12));
	return (
		<li className="flex items-center gap-2.5 py-1.5">
			<span className="w-5 shrink-0 text-right text-2xs text-muted-foreground tabular-nums">
				{n}
			</span>
			{onCopy ? (
				<ClickToCopy onCopy={onCopy} className={className}>
					{text}
				</ClickToCopy>
			) : (
				<span className={className}>{text}</span>
			)}
			<span className="flex items-center gap-1 -mr-1.5">{children}</span>
		</li>
	);
}

interface CustomFieldsDetailProps {
	fields: CustomField[];
	copied: string | null;
	copy: (label: string, value: string) => void;
	/** Saves the fields straight away (a recovery code marked used); absent where they can't be. */
	onChange?: (fields: CustomField[]) => Promise<void>;
}

/** Read-only render of an entry's custom fields in its detail view. */
export function CustomFieldsDetail({ fields, copied, copy, onChange }: CustomFieldsDetailProps) {
	const { t } = useLingui();
	const [shown, setShown] = useRevealState<Record<number, boolean>>({});
	return (
		<>
			{fields.map((field, index) => {
				const kind = fieldKind(field);
				const key = `${field.key}-${index}`;
				if (kind === "codes") {
					return (
						<CodesDetail
							key={key}
							field={field}
							copied={copied}
							copy={copy}
							onSetUsed={
								onChange && ((code, used) => onChange(setCodeUsed(fields, index, code, used)))
							}
						/>
					);
				}
				const isShown = shown[index] ?? false;
				const masked = field.hidden && !isShown;
				const target = kind === "link" ? linkTarget(field.value) : null;
				return (
					<DetailField
						key={key}
						label={field.key}
						badge={kind === "login-id" ? t`Login ID` : undefined}
						copied={copied}
						copyName={field.key}
						onCopy={() => copy(field.key, field.value)}
						extraAction={
							field.hidden ? (
								<>
									<LargeTypeButton label={field.key} value={field.value} />
									<Button
										variant="ghost"
										size="none"
										onClick={() => setShown((s) => ({ ...s, [index]: !isShown }))}
										className="p-1.5"
										aria-label={isShown ? t`Hide value` : t`Show value`}
									>
										{isShown ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
									</Button>
								</>
							) : undefined
						}
					>
						<DetailValue mono={field.hidden} wrap={field.hidden && !masked}>
							{masked ? (
								"•".repeat(Math.min(field.value.length, 16))
							) : field.hidden && field.value ? (
								<NumberedChars value={field.value} />
							) : target ? (
								<a
									href={target}
									target="_blank"
									rel="noreferrer noopener"
									className="text-tint-ink underline underline-offset-2 decoration-1"
								>
									{field.value}
								</a>
							) : (
								field.value || "-"
							)}
						</DetailValue>
					</DetailField>
				);
			})}
		</>
	);
}

/** How many unused codes count as running low: 2, or a fifth of the set when that's more. */
const lowAt = (total: number) => Math.max(2, Math.ceil(total / 5));

/** How many unused codes show before "more". */
const FIRST_CODES = 3;

/** A recovery codes field in the details: Copy next, then the unused codes, the used ones folded. */
function CodesDetail({
	field,
	copied,
	copy,
	onSetUsed,
}: {
	field: CustomField;
	copied: string | null;
	copy: (label: string, value: string) => void;
	onSetUsed?: (code: string, used: boolean) => Promise<void>;
}) {
	const { t } = useLingui();
	const [shown, setShown] = useRevealState(false);
	const [open, setOpen] = useState(false);
	const [justCopied, setJustCopied] = useState<string | null>(null);
	const codes = codesOf(field);
	const used = new Set(field.used);
	const unused = codes.filter((c) => !used.has(c));
	const usedCodes = codes.filter((c) => used.has(c));
	const next = unused[0];
	const low = unused.length <= lowAt(codes.length);
	const visible = open ? unused : unused.slice(0, FIRST_CODES);
	const hidden = unused.length - visible.length;

	const copyCode = (code: string) => {
		copy(field.key, code);
		setJustCopied(code);
	};
	const mark = (code: string, on: boolean) => {
		if (code === justCopied) setJustCopied(null);
		void onSetUsed?.(code, on);
	};
	const row = (code: string) => (
		<CodeRow
			key={code}
			n={codes.indexOf(code) + 1}
			code={code}
			shown={shown || code === justCopied}
			used={used.has(code)}
			onCopy={() => copyCode(code)}
		>
			<Button
				variant="ghost"
				size="none"
				onClick={() => copyCode(code)}
				className="p-1.5"
				aria-label={t`Copy code ${codes.indexOf(code) + 1}`}
			>
				{copied === field.key && code === justCopied ? (
					<Check className="w-4 h-4 text-tint-ink" />
				) : (
					<Copy className="w-4 h-4" />
				)}
			</Button>
			{onSetUsed && (
				<Checkbox
					checked={used.has(code)}
					onChange={(on) => mark(code, on)}
					ariaLabel={t`Code ${codes.indexOf(code) + 1} used`}
					className="p-1"
				/>
			)}
		</CodeRow>
	);

	return (
		<div>
			<p className="text-xs text-muted-foreground">
				{field.key}
				<span className={cn("ml-1.5 font-medium", low && "text-warning")}>
					{t`${unused.length} of ${codes.length} left`}
				</span>
			</p>
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 mt-2">
				{next && (
					<Button
						variant="primary"
						size="sm"
						onClick={() => copyCode(next)}
						className="gap-1 font-semibold"
					>
						<Copy className="w-3.5 h-3.5" />
						<Trans>Copy next</Trans>
					</Button>
				)}
				<Button variant="text" size="none" onClick={() => setShown(!shown)} className="text-sm">
					{shown ? <Trans>Hide all</Trans> : <Trans>Show all</Trans>}
				</Button>
			</div>
			{justCopied && !used.has(justCopied) && (
				<div
					role="status"
					className="flex items-center gap-2 mt-2 rounded-lg bg-tint/10 px-3 py-1.5 text-sm"
				>
					<span>{t`Copied code ${codes.indexOf(justCopied) + 1}`}</span>
					{onSetUsed && (
						<Button
							variant="text"
							size="none"
							onClick={() => mark(justCopied, true)}
							className="ml-auto text-sm"
						>
							<Trans>Mark used</Trans>
						</Button>
					)}
				</div>
			)}
			<ul className="mt-1 divide-y divide-border/50">{visible.map(row)}</ul>
			{(hidden > 0 || usedCodes.length > 0) && (
				<Button
					variant="text"
					size="none"
					onClick={() => setOpen(!open)}
					aria-expanded={open}
					className="mt-1 text-xs text-muted-foreground"
				>
					{open
						? t`Fewer`
						: hidden > 0 && usedCodes.length > 0
							? t`${hidden} more, ${usedCodes.length} used`
							: hidden > 0
								? t`${hidden} more`
								: t`${usedCodes.length} used`}
				</Button>
			)}
			{open && usedCodes.length > 0 && (
				<ul className="divide-y divide-border/50">{usedCodes.map(row)}</ul>
			)}
			{low && (
				<p className="mt-1.5 text-xs text-warning">
					<Trans>Get new codes from the site</Trans>
				</p>
			)}
		</div>
	);
}
