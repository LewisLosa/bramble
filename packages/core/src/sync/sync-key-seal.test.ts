import { describe, expect, it } from "vitest";
import {
	openSyncKeyCopies,
	openSyncKeyRecord,
	parseSyncKeyRecord,
	sealSyncKey,
	syncKeyRecordKey,
} from "./sync-key-seal";

const vek = (fill: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(fill)));
const key = { publicKey: "pub-A", secret: "secret-A" };

describe("sync keys at rest", () => {
	it("opens a key under the VEK it was sealed with, and under no other", async () => {
		const sealed = await sealSyncKey("device", "v1", key, [vek(1)]);
		const record = { publicKey: key.publicKey, sealed };
		expect(await openSyncKeyRecord(vek(1), "device", "v1", record)).toBe("secret-A");
		expect(await openSyncKeyRecord(vek(2), "device", "v1", record)).toBeNull();
	});

	it("binds a copy to its kind, its vault and its public key", async () => {
		const sealed = await sealSyncKey("device", "v1", key, [vek(1)]);
		expect(await openSyncKeyRecord(vek(1), "signing", "v1", { ...key, sealed })).toBeNull();
		expect(await openSyncKeyRecord(vek(1), "device", "v2", { ...key, sealed })).toBeNull();
		expect(
			await openSyncKeyRecord(vek(1), "device", "v1", { publicKey: "pub-B", sealed }),
		).toBeNull();
	});

	it("keeps a copy per VEK, each opening under its own", async () => {
		const sealed = await sealSyncKey("signing", "v1", key, [vek(1), vek(2)]);
		const record = { publicKey: key.publicKey, sealed };
		expect(await openSyncKeyCopies(vek(1), "signing", "v1", record)).toEqual(["secret-A", null]);
		expect(await openSyncKeyCopies(vek(2), "signing", "v1", record)).toEqual([null, "secret-A"]);
	});

	it("reads a sealed record, an older version's plain one, and nothing else", () => {
		expect(parseSyncKeyRecord("device", { publicKey: "p", sealed: ["c"] })).toEqual({
			sealed: { publicKey: "p", sealed: ["c"] },
		});
		expect(parseSyncKeyRecord("device", { publicKey: "p", privateKey: "s" })).toEqual({
			plain: { publicKey: "p", secret: "s" },
		});
		expect(parseSyncKeyRecord("signing", { publicKey: "p", secretKey: "s" })).toEqual({
			plain: { publicKey: "p", secret: "s" },
		});
		expect(parseSyncKeyRecord("signing", { publicKey: "p", privateKey: "s" })).toBeNull();
		expect(parseSyncKeyRecord("device", "nope")).toBeNull();
	});

	it("names each vault's record apart", () => {
		expect(syncKeyRecordKey("device", "v1")).not.toBe(syncKeyRecordKey("device", "v2"));
		expect(syncKeyRecordKey("device", "v1")).not.toBe(syncKeyRecordKey("signing", "v1"));
	});
});
