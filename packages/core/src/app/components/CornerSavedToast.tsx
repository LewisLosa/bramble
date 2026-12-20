import { useLingui } from "@lingui/react/macro";
import { Check } from "lucide-react";
import { useEffect } from "react";
import { usePlatform } from "../../context/PlatformContext";
import { useToast } from "./ui/toast";

/**
 * The card is gone after "Unlock & save". Report the result in the view that unlocked,
 * even if the app layout hasn't mounted yet.
 */
export function CornerSavedToast() {
	const { shell } = usePlatform();
	const { show } = useToast();
	const { t } = useLingui();

	useEffect(() => {
		if (!shell.onCornerSaved) return;
		return shell.onCornerSaved((info) => {
			if (info.kind === "not-updated" || info.kind === "not-saved") {
				show({
					message: info.kind === "not-saved" ? t`Login not saved` : t`Login not updated`,
					variant: "error",
					// Must be read, like other refusals: the card it replaces is gone.
					durationMs: 8000,
				});
				return;
			}
			show({
				message:
					info.kind === "update"
						? t`Password updated for ${info.hostname}`
						: t`Login saved for ${info.hostname}`,
				variant: "success",
				icon: Check,
			});
		});
	}, [shell, show, t]);

	return null;
}
