import { describe, expect, it, vi } from "vitest";
import type { RosterPayload } from "../roster";
import { wantedFromPayload } from "../transport/blob-sync";
import type { MailboxContext } from "./context";
import { collectBlobs, syncWants, uploadWanted } from "./files";
import { freshState } from "./state";

// A key the roster accepts as a signing key (SIG_KEY_RE): 42 characters, then one of the allowed
// last ones, then "=".
const WANTER = `${"B".repeat(42)}A=`;
const HASH = "a".repeat(64);
const roster: RosterPayload = {
	devices: [
		{
			id: "late",
			publicKey: "pk-late",
			label: "Late",
			addedAt: 1,
			hlc: { wall: 1, counter: 0, node: "late" },
			sigKey: WANTER,
		},
	],
	revoked: [],
};

function context(deliver: () => Promise<unknown>) {
	const upload = vi.fn(async () => ({ stored: true, recipients: 1 }));
	const ctx = {
		api: {
			deliver: vi.fn(deliver),
			blobRequest: vi.fn(async () => ({ method: "PUT", url: "u", headers: {} })),
		},
		blobs: { store: { has: async () => true }, mover: { upload } },
	} as unknown as MailboxContext;
	return { ctx, upload };
}

describe("sending a wanted file", () => {
	it("asks the server to deliver a copy it holds, and sends no bytes", async () => {
		const { ctx, upload } = context(async () => ({ stored: true, recipients: 1 }));
		await uploadWanted(ctx, [{ hash: HASH, by: [WANTER] }], roster);
		expect(ctx.api.deliver).toHaveBeenCalledWith(HASH, [WANTER]);
		expect(upload).not.toHaveBeenCalled();
	});

	it("sends the bytes when the server won't deliver (it lacks the file, or is older)", async () => {
		const { ctx, upload } = context(async () => {
			throw new Error("not_found");
		});
		await uploadWanted(ctx, [{ hash: HASH, by: [WANTER] }], roster);
		expect(upload).toHaveBeenCalledOnce();
	});
});

describe("a device that keeps no files", () => {
	const ctx = {
		api: {
			deliver: vi.fn(),
			blobRequest: vi.fn(),
			wants: vi.fn(async () => {}),
		},
	} as unknown as MailboxContext;
	const local = {
		entries: [],
		tombstones: [],
		files: [
			{
				id: "f1",
				hlc: { wall: 1, counter: 0, node: "laptop" },
				hash: HASH,
				size: 10,
				wrappedFek: "x",
				fekIv: "x",
				noncePrefix: "x",
				metaBlob: "x",
				metaIv: "x",
			},
		],
	};

	it("acknowledges every delivery without downloading it", async () => {
		expect(await collectBlobs(ctx, [{ hash: HASH }] as never)).toEqual([HASH]);
		expect(ctx.api.blobRequest).not.toHaveBeenCalled();
	});

	it("wants nothing, even for a file its vault names", async () => {
		expect(wantedFromPayload(local as never).map((w) => w.hash)).toEqual([HASH]);
		const state = { ...freshState((n) => new Uint8Array(n)), wants: [HASH] };
		await syncWants(ctx, state, local as never);
		expect(ctx.api.wants).toHaveBeenCalledWith([]);
		expect(state.wants).toEqual([]);
		expect(ctx.api.blobRequest).not.toHaveBeenCalled();
	});

	it("uploads nothing another device wants", async () => {
		await uploadWanted(ctx, [{ hash: HASH, by: [WANTER] }], roster);
		expect(ctx.api.deliver).not.toHaveBeenCalled();
		expect(ctx.api.blobRequest).not.toHaveBeenCalled();
	});
});
