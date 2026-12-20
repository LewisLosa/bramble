// What a vault hands its platform after every load and save: the autofill index, and the SSH
// keys where the platform has an agent. One function so the places that publish can't drift.

import type { AutofillAdapter } from "../adapters/autofill";
import type { Entry } from "../hooks/useVault";
import type { Hlc } from "../sync/hlc";
import { toAutofillIndex } from "./autofill-index";
import { credentialStamp } from "./parts";
import { toSshKeys } from "./ssh-keys";

export async function publishToPlatform(
	adapter: Pick<AutofillAdapter, "setIndex" | "setSshKeys">,
	entries: Entry[],
	lease: unknown,
	stamps: ReadonlyMap<string, Hlc>,
): Promise<void> {
	const byId = new Map(entries.map((e) => [e.id, e]));
	const index = toAutofillIndex(entries, stamps).map((e) => {
		const entry = byId.get(e.id);
		return e.type === "login" && e.revision && entry
			? { ...e, credentialAt: credentialStamp(entry, { hlc: e.revision }) }
			: e;
	});
	await adapter.setIndex(index, lease);
	await adapter.setSshKeys?.(toSshKeys(entries), lease);
}
