import { Outlet, useMatches, useParams } from "@tanstack/react-router";
import { type CSSProperties, useId, useRef, useState } from "react";
import { cn } from "../components/ui/utils";
import { VaultKeysBar } from "../components/VaultKeyHints";
import { useTwoPane } from "../hooks/useTwoPane";
import { VaultHomeRoute } from "../routes/VaultHomeRoute";
import { AppHeader } from "./AppLayout";
import { ListSplitter, listWidthCss, readListWidth, writeListWidth } from "./ListSplitter";

/** The index route under /vault: the list alone, or the overview beside it at two-pane widths. */
export const VAULT_INDEX_ROUTE_ID = "/_app/vault/";

const FORM_ROUTE_IDS = ["/_app/vault/$entryId/edit", "/_app/vault/new/$type"];
/** Draws its own bar: the dashboard's says how far the checks are. */
const HEALTH_ROUTE_ID = "/_app/vault/health";

/**
 * The vault's screens. In one pane, as on a phone or the extension's popup, the list and an
 * entry's screens take turns. From TWO_PANE_MIN_WIDTH the list stays on the left with the app's
 * header over it, and the right pane shows what is open: the overview with nothing open, an
 * entry, or its form for editing or creating, in place rather than over the list. The line
 * between them moves (ListSplitter). On a foldable opened out like a book the panes meet at the
 * fold instead, as far as each keeps its narrowest width.
 *
 * What is open keeps one place in the tree either way, or a form would lose what's typed in it
 * when the window crosses that width.
 */
export function VaultLayout() {
	const twoPane = useTwoPane();
	const leaf = useMatches({ select: (matches) => matches.at(-1)?.routeId }) ?? "";
	const form = FORM_ROUTE_IDS.includes(leaf);
	const { entryId } = useParams({ strict: false }) as { entryId?: string };
	const list = useRef<HTMLElement>(null);
	const listId = useId();
	const [listWidth, setListWidth] = useState(readListWidth);

	if (!twoPane && leaf === VAULT_INDEX_ROUTE_ID) return <VaultHomeRoute />;

	const resize = (width: number | null) => {
		setListWidth(width);
		writeListWidth(width);
	};

	return (
		<div className="flex-1 min-h-0 flex">
			{twoPane && (
				<aside
					ref={list}
					id={listId}
					style={
						listWidth === null
							? undefined
							: ({ "--list-w": listWidthCss(listWidth) } as CSSProperties)
					}
					className="w-[var(--list-w,clamp(300px,45%,400px))] fold:w-[clamp(300px,var(--fold-x),calc(100%-360px))] shrink-0 min-h-0 flex flex-col border-e border-border"
				>
					<AppHeader withBack={false} />
					<VaultHomeRoute currentId={entryId} />
				</aside>
			)}
			{twoPane && <ListSplitter list={list} listId={listId} onResize={resize} />}
			<section className="flex-1 min-w-0 min-h-0 flex flex-col">
				<div
					className={cn("flex-1 min-h-0 w-full flex flex-col", twoPane && "max-w-[37rem] mx-auto")}
				>
					<Outlet />
				</div>
				{((twoPane && leaf !== HEALTH_ROUTE_ID) || form) && <VaultKeysBar save={form} />}
			</section>
		</div>
	);
}
