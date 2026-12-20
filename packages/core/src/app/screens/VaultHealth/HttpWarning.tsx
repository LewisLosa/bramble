import { useLingui } from "@lingui/react/macro";
import { Globe } from "lucide-react";
import { Button } from "../../components/ui/button";

/** A saved HTTP address in a login's detail: opens the edit form on that address. */
export function HttpWarning({
	site,
	rest,
	onReview,
}: {
	site: string;
	rest: string;
	onReview: () => void;
}) {
	const { t } = useLingui();
	const url = site + rest;
	return (
		<Button
			variant="link"
			size="none"
			className="flex-1 min-w-0 justify-start gap-2 text-start text-sm text-warning hover:text-warning/80"
			aria-label={t`Unsecured website: ${url}. Review address`}
			title={t`Unsecured website`}
			onClick={onReview}
		>
			<Globe className="size-4 shrink-0" />
			<span className="flex min-w-0 underline decoration-dotted underline-offset-4" dir="ltr">
				<span className="shrink-0 max-w-full break-all">{site}</span>
				{rest && <span className="truncate whitespace-nowrap">{rest}</span>}
			</span>
		</Button>
	);
}
