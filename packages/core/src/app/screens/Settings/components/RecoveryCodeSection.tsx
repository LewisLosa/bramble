import { Trans, useLingui } from "@lingui/react/macro";
import { LifeBuoy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useVault } from "../../../../hooks/useVault";
import { RecoveryCodeDisplay } from "../../../components/RecoveryCodeDisplay";
import { Button } from "../../../components/ui/button";
import { Modal } from "../../../components/ui/modal";
import { PasswordField } from "../../../components/ui/password-field";
import { cn } from "../../../components/ui/utils";
import { useWebauthnHandoff } from "../../../hooks/useWebauthnHandoff";
import { useSettingsHighlight } from "../settings-search";
import { Row } from "./primitives";

/** Settings row to generate or reset the vault's recovery code. */
export function RecoveryCodeSection() {
	const {
		hasPasswordSlot,
		hasRecoveryCode,
		verifyMasterPassword,
		verifyWithWebauthnKey,
		generateRecoveryCode,
	} = useVault();
	const { t } = useLingui();
	// A tap here would close Firefox's popup mid-ceremony, so a key confirms in a window instead.
	const { mustHandOff, openWindow } = useWebauthnHandoff();
	const tapsHere = !hasPasswordSlot && !mustHandOff;
	const [gating, setGating] = useState(false); // showing the password-confirm input
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [freshCode, setFreshCode] = useState<string | null>(null);
	// Highlighted after a password reset done with the recovery code: a suggestion, not a gate.
	const [highlight, setHighlight] = useSettingsHighlight();
	const highlighted = highlight === "recovery-code";
	const highlightRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (highlighted) highlightRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
	}, [highlighted]);

	const rotate = async () => {
		setFreshCode(await generateRecoveryCode());
		if (highlighted) setHighlight(undefined);
	};

	// Requires authorization: a master-password confirm if one is set, else a security-key tap.
	const begin = async () => {
		setError(null);
		if (hasPasswordSlot) {
			setPassword("");
			setGating(true);
			return;
		}
		if (mustHandOff) return openWindow();
		setBusy(true);
		try {
			const ok = await verifyWithWebauthnKey();
			if (!ok) {
				setError(t`Couldn't verify your key. Try again.`);
				return;
			}
			await rotate();
		} catch (e) {
			setError((e as Error).message);
		} finally {
			setBusy(false);
		}
	};

	const confirmWithPassword = async (e: React.SyntheticEvent) => {
		e.preventDefault();
		setError(null);
		setBusy(true);
		try {
			const ok = await verifyMasterPassword(password);
			if (!ok) {
				setError(t`Incorrect master password`);
				return;
			}
			await rotate();
			setGating(false);
			setPassword("");
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div ref={highlightRef} className={cn("space-y-4", highlighted && "rounded-xl bg-muted p-3")}>
			{highlighted && (
				<p className="text-xs text-primary">
					<Trans>You used your emergency code. You can reset it now.</Trans>
				</p>
			)}
			<div className="space-y-1">
				<Row
					icon={<LifeBuoy className="w-4 h-4 text-primary" />}
					title={t`Emergency code`}
					subtitle={
						hasRecoveryCode
							? t`A backup code that unlocks your vault if you're locked out.`
							: t`No emergency code yet.`
					}
				>
					{!gating && (
						<Button variant="secondary" size="sm" onClick={() => void begin()} disabled={busy}>
							{busy && tapsHere
								? t`Tap your key…`
								: !hasPasswordSlot && mustHandOff
									? t`Continue in a window`
									: hasRecoveryCode
										? t`Reset`
										: t`Generate`}
						</Button>
					)}
				</Row>

				{hasRecoveryCode && !gating && (
					<p className="text-xs text-muted-foreground">
						<Trans>Resetting invalidates your old code.</Trans>
					</p>
				)}
			</div>

			{gating && (
				<form className="mt-2 space-y-2" onSubmit={confirmWithPassword}>
					<p className="text-xs text-muted-foreground">
						{hasRecoveryCode ? (
							<Trans>Confirm your master password to reset the emergency code.</Trans>
						) : (
							<Trans>Confirm your master password to generate the emergency code.</Trans>
						)}
					</p>
					<PasswordField
						label={t`Master password`}
						autoFocus
						value={password}
						onChange={(e) => setPassword(e.target.value)}
						disabled={busy}
					/>
					<div className="flex gap-2">
						<Button type="submit" variant="primary" size="sm" disabled={busy || !password}>
							{busy ? t`Working…` : t`Confirm`}
						</Button>
						<Button
							variant="secondary"
							size="sm"
							onClick={() => {
								setGating(false);
								setPassword("");
								setError(null);
							}}
							disabled={busy}
						>
							<Trans>Cancel</Trans>
						</Button>
					</div>
				</form>
			)}

			{error && <p className="mt-2 text-xs text-destructive">{error}</p>}

			<Modal
				open={freshCode !== null}
				onClose={() => setFreshCode(null)}
				dismissable={false}
				className="max-w-lg"
			>
				<div className="p-6">
					{freshCode && (
						<RecoveryCodeDisplay
							code={freshCode}
							title={t`Your new emergency code`}
							continueLabel={t`Done`}
							onContinue={() => setFreshCode(null)}
						/>
					)}
				</div>
			</Modal>
		</div>
	);
}
