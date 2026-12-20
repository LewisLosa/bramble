import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Check, Copy, Eye, EyeOff, KeyRound, Plus, Server, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useFieldArray, useFormContext } from "react-hook-form";
import type { SshKeyEntry, SshKeyEntryData } from "../../hooks/useVault";
import { deriveKeyType, normalizeHost, sshFingerprint } from "../../util/ssh";
import { Button } from "../components/ui/button";
import { ClickToCopy } from "../components/ui/click-to-copy";
import { FieldAction } from "../components/ui/field-action";
import { NotesField } from "../components/ui/notes-field";
import { SecretArea } from "../components/ui/secret-area";
import { TextArea } from "../components/ui/text-area";
import { TextField } from "../components/ui/text-field";
import { useRevealState } from "../hooks/useRevealState";
import { DetailField, DetailNotes, DetailValue } from "./DetailField";
import { NameRow } from "./icon";
import { ToggleRow } from "./toggle-row";
import type { EntryDetailBodyProps, EntryMode } from "./types";

/** OpenSSH SHA-256 fingerprint of `publicKey`. undefined until derived (async) and on parse failure. */
function useSshFingerprint(publicKey: string): string | undefined {
	const [fingerprint, setFingerprint] = useState<string | undefined>(undefined);
	useEffect(() => {
		let cancelled = false;
		setFingerprint(undefined);
		if (!publicKey) return;
		void sshFingerprint(publicKey).then((fp) => {
			if (!cancelled) setFingerprint(fp);
		});
		return () => {
			cancelled = true;
		};
	}, [publicKey]);
	return fingerprint;
}

interface SshKeyFormValues {
	name: string;
	publicKey: string;
	privateKey: string;
	passphrase: string;
	/** Wrapped as `{ value }[]` so useFieldArray has stable per-row identity, as a login's URLs. */
	hosts: { value: string }[];
	useAgent: boolean;
	notes: string;
}

/** A stored host list, or none when it isn't one (an older or hand-made entry). */
export const hostList = (hosts: unknown): string[] =>
	Array.isArray(hosts) ? hosts.filter((h): h is string => typeof h === "string") : [];

function SshKeyFields() {
	const {
		control,
		register,
		watch,
		setValue,
		formState: { errors },
	} = useFormContext<SshKeyFormValues>();
	const { t } = useLingui();
	const [showPassphrase, setShowPassphrase] = useRevealState(false);
	const {
		fields: hostFields,
		append: appendHost,
		remove: removeHost,
	} = useFieldArray({
		control,
		name: "hosts",
	});

	return (
		<>
			<NameRow>
				<TextField label={t`Name`} type="text" {...register("name")} />
			</NameRow>
			<div>
				<div className="flex items-center justify-between mb-2">
					<span className="block text-sm">{t`Hosts`}</span>
					<Button
						variant="secondary"
						size="none"
						onClick={() => appendHost({ value: "" })}
						className="flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-md"
					>
						<Plus className="w-3 h-3" />
						{t`Add host`}
					</Button>
				</div>

				{hostFields.length > 0 ? (
					<div className="space-y-2">
						{hostFields.map((field, index) => (
							<div key={field.id} className="flex gap-2 items-start">
								<div className="flex-1">
									<TextField
										label={t`Host`}
										type="text"
										autoComplete="off"
										className="font-mono"
										error={errors.hosts?.[index]?.value?.message}
										{...register(`hosts.${index}.value`, {
											validate: (host) =>
												!host.trim() ||
												normalizeHost(host) !== null ||
												t`Use only the host, like github.com or 10.0.0.5`,
										})}
									/>
								</div>
								<Button
									variant="ghost"
									size="icon"
									onClick={() => removeHost(index)}
									className="mt-2 shrink-0 hover:bg-destructive/10 hover:text-destructive hover:border-destructive/30"
									aria-label={t`Remove host`}
								>
									<X className="w-4 h-4" />
								</Button>
							</div>
						))}
					</div>
				) : (
					<p className="text-xs text-muted-foreground">
						{t`Add the servers ssh uses this key for, like github.com or 10.0.0.5.`}
					</p>
				)}
			</div>
			<TextArea label={t`Public key`} rows={2} className="font-mono" {...register("publicKey")} />
			<SecretArea label={t`Private key`} rows={6} autoComplete="off" {...register("privateKey")} />
			<TextField
				label={t`Passphrase (optional)`}
				type={showPassphrase ? "text" : "password"}
				autoComplete="off"
				endAdornment={
					<FieldAction
						onClick={() => setShowPassphrase((v) => !v)}
						aria-label={showPassphrase ? t`Hide passphrase` : t`Show passphrase`}
					>
						{showPassphrase ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
					</FieldAction>
				}
				{...register("passphrase")}
			/>
			<ToggleRow
				title={t`Use with the SSH agent`}
				subtitle={t`Off: Bramble never offers or signs with this key.`}
				checked={watch("useAgent")}
				onChange={(v) => setValue("useAgent", v, { shouldDirty: true })}
			/>
			<NotesField label={t`Notes (optional)`} rows={2} autoGrow {...register("notes")} />
		</>
	);
}

interface KeyBlockProps {
	label: string;
	value: string;
	copyName: string;
	copied: string | null;
	onCopy: () => void;
	/** Secret blocks start masked with a reveal toggle; public ones are shown. */
	secret?: boolean;
}

/** Multi-line key display with copy and (for secrets) reveal controls. */
function KeyBlock({ label, value, copyName, copied, onCopy, secret }: KeyBlockProps) {
	const { t } = useLingui();
	const [revealed, setRevealed] = useRevealState(false);
	const masked = secret && !revealed;
	return (
		<div className="space-y-1.5">
			<div className="flex items-center justify-between">
				<p className="text-xs text-muted-foreground">{label}</p>
				<div className="flex items-center gap-1">
					{secret && (
						<Button
							variant="ghost"
							size="none"
							onClick={() => setRevealed((v) => !v)}
							className="p-1.5 rounded-md"
							aria-label={revealed ? t`Hide private key` : t`Show private key`}
						>
							{revealed ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
						</Button>
					)}
					<Button
						variant="ghost"
						size="none"
						onClick={onCopy}
						className="p-1.5 rounded-md"
						aria-label={t`Copy ${label.toLowerCase()}`}
					>
						{copied === copyName ? (
							<Check className="w-3.5 h-3.5 text-primary" />
						) : (
							<Copy className="w-3.5 h-3.5" />
						)}
					</Button>
				</div>
			</div>
			<ClickToCopy onCopy={onCopy}>
				<pre className="text-xs font-mono whitespace-pre-wrap break-all rounded-md border border-border/50 p-3 max-h-48 overflow-auto">
					{masked ? "•".repeat(48) : value || "-"}
				</pre>
			</ClickToCopy>
		</div>
	);
}

function SshKeyDetail({ entry, copied, copy }: EntryDetailBodyProps) {
	const key = entry as SshKeyEntry;
	const { t } = useLingui();
	const [showPassphrase, setShowPassphrase] = useRevealState(false);
	const fingerprint = useSshFingerprint(key.publicKey);
	const hosts = hostList(key.hosts);
	return (
		<>
			{hosts.length > 0 && (
				<DetailField.Group label={hosts.length > 1 ? t`Hosts` : t`Host`}>
					{hosts.map((host, i) => {
						const copyName = hosts.length === 1 ? "host" : `host-${i}`;
						return (
							<DetailField.Item
								// biome-ignore lint/suspicious/noArrayIndexKey: index disambiguates a host listed twice
								key={`${host}-${i}`}
								label={t`Host`}
								copied={copied}
								copyName={copyName}
								onCopy={() => copy(copyName, host)}
							>
								<div className="flex items-center gap-2 text-sm">
									<Server className="w-4 h-4 text-muted-foreground shrink-0" />
									<span className="truncate font-mono">{host}</span>
								</div>
							</DetailField.Item>
						);
					})}
				</DetailField.Group>
			)}

			{fingerprint && (
				<DetailField
					label={t`Fingerprint`}
					copied={copied}
					copyName="fingerprint"
					onCopy={() => copy("fingerprint", fingerprint)}
				>
					<DetailValue mono>{fingerprint}</DetailValue>
				</DetailField>
			)}

			{key.publicKey && (
				<KeyBlock
					label={t`Public key`}
					value={key.publicKey}
					copyName="public key"
					copied={copied}
					onCopy={() => copy("public key", key.publicKey)}
				/>
			)}

			<KeyBlock
				label={t`Private key`}
				value={key.privateKey}
				copyName="private key"
				copied={copied}
				onCopy={() => copy("private key", key.privateKey)}
				secret
			/>

			{key.passphrase && (
				<DetailField
					label={t`Passphrase`}
					copied={copied}
					copyName="passphrase"
					onCopy={() => copy("passphrase", key.passphrase ?? "")}
					extraAction={
						<Button
							variant="ghost"
							size="none"
							onClick={() => setShowPassphrase((v) => !v)}
							className="p-1.5"
							aria-label={showPassphrase ? t`Hide passphrase` : t`Show passphrase`}
						>
							{showPassphrase ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
						</Button>
					}
				>
					<DetailValue mono wrap={showPassphrase}>
						{showPassphrase ? key.passphrase : "•".repeat(Math.min(key.passphrase.length, 16))}
					</DetailValue>
				</DetailField>
			)}

			{key.agentDisabled && (
				<p className="text-xs text-muted-foreground">{t`Not used by the SSH agent`}</p>
			)}

			{key.notes && <DetailNotes label={t`Notes`} value={key.notes} copied={copied} copy={copy} />}
		</>
	);
}

export const sshKeyMode: EntryMode = {
	type: "ssh-key",
	get label() {
		return i18n._(msg`SSH key`);
	},
	get description() {
		return i18n._(msg`Public / private key pair`);
	},
	icon: KeyRound,

	emptyForm: () => ({
		name: "",
		publicKey: "",
		privateKey: "",
		passphrase: "",
		hosts: [],
		useAgent: true,
		notes: "",
	}),

	toForm: (entry) => {
		const key = entry as SshKeyEntryData;
		return {
			name: key.name,
			publicKey: key.publicKey,
			privateKey: key.privateKey,
			passphrase: key.passphrase ?? "",
			hosts: hostList(key.hosts).map((value) => ({ value })),
			useAgent: key.agentDisabled !== true,
			notes: key.notes ?? "",
		};
	},

	toEntry: (values) => {
		const v = values as SshKeyFormValues;
		return {
			type: "ssh-key",
			name: v.name,
			publicKey: v.publicKey,
			privateKey: v.privateKey,
			passphrase: v.passphrase || undefined,
			keyType: deriveKeyType(v.publicKey, v.privateKey),
			// Named even when empty, so clearing the list clears it (the edit keeps unnamed fields).
			hosts: (() => {
				const hosts = (v.hosts ?? [])
					.map((h) => h.value.trim())
					.filter((h) => h.length > 0)
					.map(normalizeHost)
					.filter((h): h is string => h !== null);
				return hosts.length > 0 ? hosts : undefined;
			})(),
			agentDisabled: v.useAgent === false ? true : undefined,
			notes: v.notes || undefined,
		};
	},

	Fields: SshKeyFields,
	Detail: SshKeyDetail,

	detailSubtitle: (entry) => (entry as SshKeyEntry).keyType || undefined,

	row: (entry) => {
		const key = entry as SshKeyEntry;
		return {
			icon: KeyRound,
			secondary: key.keyType ? i18n._(msg`SSH key · ${key.keyType}`) : i18n._(msg`SSH key`),
			copyItems: [
				...(key.publicKey ? [{ label: i18n._(msg`public key`), value: key.publicKey }] : []),
				...(key.privateKey ? [{ label: i18n._(msg`private key`), value: key.privateKey }] : []),
			],
		};
	},

	searchText: (entry) => {
		const key = entry as SshKeyEntry;
		return `${key.keyType ?? ""} ${key.publicKey} ${hostList(key.hosts).join(" ")}`.toLowerCase();
	},
};
