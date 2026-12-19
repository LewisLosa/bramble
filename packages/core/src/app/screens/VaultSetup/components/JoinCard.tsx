import { Trans, useLingui } from "@lingui/react/macro";
import { Check, LockIcon, QrCode } from "lucide-react";
import { type FormEvent, useState } from "react";
import { useCan, usePlatform } from "../../../../context/PlatformContext";
import type { JoinUnlock } from "../../../../hooks/useVault";
import { SyncKeysLostError } from "../../../../sync/host/device-keys";
import { SyncKeysLost } from "../../../components/SyncKeysLost";
import { Button } from "../../../components/ui/button";
import { FIELD_BOX } from "../../../components/ui/field-outline";
import { PasswordField } from "../../../components/ui/password-field";
import { cn } from "../../../components/ui/utils";

interface JoinCardProps {
	/** Create a new vault by joining the group behind this pairing code. Rejects on a bad code /
	 * password mismatch (surfaced inline). */
	onJoin: (pairingCode: string, unlock: JoinUnlock) => Promise<void>;
	busy: boolean;
	/** A join failure reported by the async join effect (password mismatch, transfer error). */
	error: string | null;
	/** Pairing a vault here again after its key was changed, rather than joining as a new one. */
	again?: boolean;
	/** In a dialog: a Cancel beside the button, which then sits at the end, not across. */
	onCancel?: () => void;
}

/** Pairing-code + master-password form: creates a NEW vault on this device by pairing to an
 * existing one and syncing its vault over. See docs/multiple-vaults.md. */
export function JoinCard({ onJoin, busy, error, again, onCancel }: JoinCardProps) {
	const { t } = useLingui();
	const { shell } = usePlatform();
	// Camera scan of the pairing QR (mobile only; extension pastes).
	const canScan = useCan("cameraScan");
	const [code, setCode] = useState("");
	const [password, setPassword] = useState("");
	const [localError, setLocalError] = useState<string | null>(null);
	// The join stopped because this device's sync keys are gone: the vaults still in a group.
	const [keysLost, setKeysLost] = useState<string[] | null>(null);
	// And they have left them since, so the device can join now.
	const [keysLeft, setKeysLeft] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const [scanning, setScanning] = useState(false);
	// Scan-first on mobile, paste-only on the extension (no camera).
	const [showPaste, setShowPaste] = useState(!canScan);

	const scan = async () => {
		setLocalError(null);
		setScanning(true);
		try {
			const scanned = await shell.scanQrFromActiveTab();
			if (scanned) setCode(scanned);
			else setLocalError(t`No QR code detected. Try again, or paste the code.`);
		} catch (err) {
			setLocalError((err as Error).message);
		} finally {
			setScanning(false);
		}
	};

	const submit = async (e: FormEvent) => {
		e.preventDefault();
		setLocalError(null);
		setKeysLost(null);
		setKeysLeft(false);
		if (!code.trim()) {
			setLocalError(t`Enter the pairing code from your other device.`);
			return;
		}
		if (!password) {
			setLocalError(t`Enter the master password shared with your other device.`);
			return;
		}
		setSubmitting(true);
		try {
			await onJoin(code.trim(), { kind: "password", password });
		} catch (err) {
			if (err instanceof SyncKeysLostError) setKeysLost(err.vaultIds);
			else setLocalError((err as Error).message);
		} finally {
			setSubmitting(false);
		}
	};

	const disabled = busy || submitting || scanning;
	// The join's own report of lost keys says less than the way out below, so it isn't shown too.
	const shownError = keysLost ? null : (error ?? localError);

	return (
		<form onSubmit={submit} className="space-y-3">
			{canScan && !showPaste ? (
				<div className="space-y-1.5">
					<Button
						variant="secondary"
						size="none"
						fullWidth
						onClick={() => void scan()}
						disabled={disabled}
						className="gap-2 py-2.5 text-base font-semibold"
					>
						{code ? <Check className="w-5 h-5 text-success" /> : <QrCode className="w-5 h-5" />}
						{scanning ? (
							<Trans>Scanning…</Trans>
						) : code ? (
							<Trans>Code scanned</Trans>
						) : (
							<Trans>Scan QR code</Trans>
						)}
					</Button>
					<p className="text-xs text-muted-foreground text-center">
						{code ? (
							<Trans>Tap to scan again</Trans>
						) : (
							<Trans>Point your camera at the code on your other device</Trans>
						)}
					</p>
					<div className="flex justify-center">
						<Button
							variant="text"
							size="none"
							onClick={() => setShowPaste(true)}
							className="px-2 py-1 text-sm"
						>
							<Trans>Enter code instead</Trans>
						</Button>
					</div>
				</div>
			) : (
				<div className="space-y-1.5">
					<label htmlFor="pairing-code" className="block text-xs text-muted-foreground">
						<Trans>Pairing code</Trans>
					</label>
					<textarea
						id="pairing-code"
						value={code}
						onChange={(e) => setCode(e.target.value)}
						placeholder={t`Type the 16-digit code, or paste the full code`}
						rows={3}
						autoComplete="off"
						spellCheck={false}
						className={cn(FIELD_BOX, "font-mono break-all resize-none placeholder:font-sans")}
					/>
					{canScan && (
						<div className="flex justify-center">
							<Button
								variant="text"
								size="none"
								onClick={() => setShowPaste(false)}
								className="gap-1.5 px-2 py-1 text-sm"
							>
								<QrCode className="w-3.5 h-3.5" /> <Trans>Scan QR code instead</Trans>
							</Button>
						</div>
					)}
				</div>
			)}
			<PasswordField
				label={t`Master password`}
				startAdornment={<LockIcon className="w-4 h-4" />}
				value={password}
				onChange={(e) => setPassword(e.target.value)}
			/>
			<p className="text-xs text-muted-foreground">
				{again ? (
					<Trans>
						Use a code from a device that has this vault's new key. What changed here comes along.
					</Trans>
				) : (
					<Trans>Use the same master password as your other device.</Trans>
				)}
			</p>
			{shownError && (
				<p role="alert" className="text-sm text-destructive">
					{shownError}
				</p>
			)}
			{keysLost && (
				<div className="space-y-2">
					{!keysLeft && (
						<p role="alert" className="text-sm text-destructive">
							<Trans>This device can't join yet: its sync keys are gone.</Trans>
						</p>
					)}
					<SyncKeysLost vaultIds={keysLost} onDone={() => setKeysLeft(true)} />
				</div>
			)}
			{onCancel ? (
				// In a dialog (Pair again): its footer, as the app's other dialogs have.
				<div className="flex items-center justify-end gap-2 pt-1">
					<Button
						variant="text"
						size="none"
						onClick={onCancel}
						disabled={busy || submitting}
						className="px-2 py-1 text-base"
					>
						<Trans>Cancel</Trans>
					</Button>
					<Button
						type="submit"
						variant="primary"
						size="none"
						disabled={disabled}
						className="px-4 py-1.5 text-sm font-semibold"
					>
						{disabled ? <Trans>Connecting…</Trans> : <Trans>Pair again</Trans>}
					</Button>
				</div>
			) : (
				<Button
					type="submit"
					variant="primary"
					size="none"
					fullWidth
					disabled={disabled}
					className="mt-1 py-2.5 text-base font-semibold"
				>
					{disabled ? (
						<Trans>Connecting…</Trans>
					) : again ? (
						<Trans>Pair again</Trans>
					) : (
						<Trans>Join vault</Trans>
					)}
				</Button>
			)}
		</form>
	);
}
