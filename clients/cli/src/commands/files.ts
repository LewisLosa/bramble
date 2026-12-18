// The files a command named: the agent lets JavaScript reach these and no others (docs/cli.md,
// Vaults), a piece at a time.

import type { RandomAccessSource } from "@core/backup/zip";
import { invoke } from "../host";

/** A file the client named for this one request, read on demand. */
export async function openFile(path: string): Promise<RandomAccessSource> {
	const { size } = await invoke<{ size: number }>("fs_stat", { path });
	return {
		size,
		read: (offset, length) => invoke<Uint8Array>("fs_read", { path, offset, length }),
	};
}

/** Pieces the agent hands over at once; it caps a read at 16 MiB. */
const PIECE = 8 * 1024 * 1024;

/** The whole of `source`, for a file small enough to hold: an export from another manager. */
export async function readWhole(source: RandomAccessSource): Promise<Uint8Array> {
	const out = new Uint8Array(source.size);
	for (let at = 0; at < source.size; at += PIECE) {
		out.set(await source.read(at, Math.min(PIECE, source.size - at)), at);
	}
	return out;
}
