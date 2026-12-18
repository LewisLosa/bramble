// The vault files are shared with the command-line app when it is installed (docs/cli.md, "Sharing
// the desktop app's vaults"). Two things follow:
//  - core's write lock also takes the shell's lock across processes, for the whole
//    read-merge-write, so neither app writes over a change the other just made;
//  - when this window comes forward, the open vault is reloaded if the command-line app changed
//    it meanwhile, as it is after a sync merge.

import { setProcessWriteLock } from "@core/vault/write-lock";
import { invoke } from "@tauri-apps/api/core";
import { notifyExternalChange } from "./adapters/vault-session";

export function shareVaultWrites(): void {
	setProcessWriteLock({
		acquire: async () => {
			const token = await invoke<number>("storage_hold_writes");
			return async () => {
				await invoke<void>("storage_release_writes", { token });
			};
		},
	});
}

/** Returns the unsubscribe. */
export function reloadOnOtherWrites(
	target: Pick<Window, "addEventListener" | "removeEventListener"> = window,
): () => void {
	const check = () => {
		void invoke<boolean>("storage_changed_elsewhere")
			.then((changed) => {
				if (changed) notifyExternalChange();
			})
			.catch((e: unknown) => console.warn("[vault] couldn't check for other writes:", e));
	};
	target.addEventListener("focus", check);
	return () => target.removeEventListener("focus", check);
}
