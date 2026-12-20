import { useLingui } from "@lingui/react/macro";
import { Globe } from "lucide-react";
import { Button } from "../../components/ui/button";

/** A saved HTTP address in a login's detail: opens the edit form on that address. */
export function HttpWarning({ url, onReview }: { url: string; onReview: () => void }) {
	const { t } = useLingui();
	return (
		<Button
			variant="link"
			size="none"
			className="w-full min-w-0 justify-start gap-2 text-left text-sm text-warning hover:text-warning/80"
			aria-label={t`Unsecured website: ${url}. Review address`}
			title={t`Unsecured website`}
			onClick={onReview}
		>
			<Globe className="size-4 shrink-0" />
			<span className="truncate underline decoration-dotted underline-offset-4">{url}</span>
		</Button>
	);
}
