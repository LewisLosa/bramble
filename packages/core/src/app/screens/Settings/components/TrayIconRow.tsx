import { useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import type { TrayIcon } from "../../../../adapters/shell";
import { usePlatform } from "../../../../context/PlatformContext";
import { SelectField } from "../../../components/ui/select-field";
import { Row } from "./primitives";

/** Linux desktop: the tray icon's colour, where the panel doesn't match Bramble's theme (#404). */
export function TrayIconRow() {
	const { shell } = usePlatform();
	const api = shell.trayIcon;
	const { t } = useLingui();
	const [icon, setIcon] = useState<TrayIcon | null>(null);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		if (!api) return;
		let live = true;
		api
			.get()
			.then((current) => live && setIcon(current))
			.catch(() => {});
		return () => {
			live = false;
		};
	}, [api]);

	if (!api || !icon) return null;

	return (
		<Row title={t`Tray icon`} subtitle={t`Automatic follows Bramble's theme`}>
			<div className="w-40">
				<SelectField
					label={t`Color`}
					value={icon}
					error={failed ? t`The setting didn't change. Try again.` : undefined}
					onChange={(e) => {
						const next = e.target.value as TrayIcon;
						setFailed(false);
						// One that can't be saved leaves the select, like the icon, as it was.
						api.set(next).then(
							() => setIcon(next),
							() => setFailed(true),
						);
					}}
				>
					<option value="auto">{t`Automatic`}</option>
					<option value="white">{t`White`}</option>
					<option value="black">{t`Black`}</option>
				</SelectField>
			</div>
		</Row>
	);
}
