import { describe, expect, it } from "vitest";
import { jsonSecureStore } from "./device-keys";

function strings(held: Record<string, string> = {}) {
	const map = new Map(Object.entries(held));
	const store = jsonSecureStore({
		get: async (key) => map.get(key) ?? null,
		set: async (key, value) => {
			map.set(key, value);
		},
		remove: async (key) => {
			map.delete(key);
		},
	});
	return { map, store };
}

describe("a credential store of JSON strings", () => {
	it("keeps each value as JSON, the desktop app's form, and reads it back", async () => {
		const { map, store } = strings();
		await store.set("sync.signingKey", { secretKey: "s", publicKey: "P" });
		expect(map.get("sync.signingKey")).toBe('{"secretKey":"s","publicKey":"P"}');
		expect(await store.get("sync.signingKey")).toEqual({ secretKey: "s", publicKey: "P" });
		await store.remove("sync.signingKey");
		expect(await store.get("sync.signingKey")).toBeNull();
	});

	it("says a damaged value is unreadable rather than absent, which would mint a new identity", async () => {
		const { store } = strings({ "sync.deviceKeypair": "{not json" });
		await expect(store.get("sync.deviceKeypair")).rejects.toThrow(
			"Stored sync.deviceKeypair is unreadable.",
		);
	});
});
