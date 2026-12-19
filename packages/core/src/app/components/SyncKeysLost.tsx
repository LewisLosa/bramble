import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { usePlatform } from "../../context/PlatformContext";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { leaveGroups } from "../../sync/sync-keys";
import { displayLabel } from "../../vault/vault-registry";
import { Button } from "./ui/button";
import { InlineConfirm } from "./ui/inline-confirm";

interface SyncKeysLostProps {
	/** The vaults on this device still in a group under the keys that are gone. */
	vaultIds: readonly string[];
	/** They have left their groups here, so this device can make new keys and join again. */
	onDone?: () => void;
}

/**
 * The way out for a device whose sync keys are gone: every vault still in a group under them
 * leaves it on this device, as Disconnect does for one, and keeps what is in it. Vaults that can't
 * be opened here are among them, which Disconnect, inside an open vault, can't reach.
 */
export function SyncKeysLost({ vaultIds, onDone }: SyncKeysLostProps) {
	const { shell, storage } = usePlatform();
	const { vaults } = useVaultRegistry();
	const [asking, setAsking] = useState(false);
	const [done, setDone] = useState(false);
	const named = vaultIds.flatMap((id) => {
		const i = vaults.findIndex((v) => v.id === id);
		const vault = vaults[i];
		return vault ? [{ id, name: displayLabel(vault, i) }] : [];
	});

	const leave = async () => {
		await shell.stopSyncSpike();
		await leaveGroups(storage, vaultIds);
		setDone(true);
		onDone?.();
	};

	if (done) {
		return (
			<p className="text-sm text-muted-foreground">
				<Trans>Done. Join again now with a code from another device.</Trans>
			</p>
		);
	}
	return (
		<div className="space-y-2 text-sm">
			<p className="text-muted-foreground">
				<Trans>
					That happens when a device is set up from another one's backup: each device's sync keys
					stay on it.
				</Trans>
			</p>
			{asking && (
				<div className="space-y-1">
					<p>
						<Trans>This device stops syncing these vaults, and keeps everything in them:</Trans>
					</p>
					<ul className="list-disc pl-5">
						{named.map((v) => (
							<li key={v.id}>{v.name}</li>
						))}
					</ul>
				</div>
			)}
			<InlineConfirm
				align="start"
				variant="destructiveOutline"
				armed={asking}
				onArmedChange={setAsking}
				confirmLabel={<Trans>Stop syncing them</Trans>}
				busyLabel={<Trans>Stopping…</Trans>}
				onConfirm={leave}
				note={
					<Trans>
						Then join each again with a code from another device, and remove this device's old entry
						there.
					</Trans>
				}
				trigger={(arm) => (
					<Button variant="secondary" size="sm" onClick={arm}>
						<Trans>Set up sync again</Trans>
					</Button>
				)}
			/>
		</div>
	);
}
