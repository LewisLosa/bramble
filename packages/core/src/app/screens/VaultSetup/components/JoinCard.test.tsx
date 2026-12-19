/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../../context/PlatformContext";
import { SyncKeysLostError } from "../../../../sync/host/device-keys";
import { JoinCard } from "./JoinCard";

const h = vi.hoisted(() => ({
	removeMeta: vi.fn(async (_k: string) => {}),
	stopSyncSpike: vi.fn(async () => {}),
}));
vi.mock("../../../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({ vaults: [{ id: "old", label: "Family", createdAt: 1 }] }),
}));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(() => {
	cleanup();
	h.removeMeta.mockClear();
	h.stopSyncSpike.mockClear();
});

function mount(onJoin: () => Promise<void>, error: string | null = null) {
	const platform = {
		target: "extension",
		shell: { stopSyncSpike: h.stopSyncSpike },
		storage: { removeMeta: h.removeMeta },
	} as unknown as Platform;
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>
				<JoinCard onJoin={onJoin} busy={false} error={error} />
			</PlatformProvider>
		</I18nProvider>,
	);
}

async function join() {
	fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "code" } });
	fireEvent.change(screen.getByLabelText(/Master password/), { target: { value: "pw" } });
	fireEvent.click(screen.getByRole("button", { name: /^Join/ }));
}

describe("joining on a device whose sync keys are gone", () => {
	it("says so, and offers to set sync up again rather than showing the raw error", async () => {
		const lost = new SyncKeysLostError("this device's sync key can't be read", ["old"]);
		mount(async () => {
			throw lost;
		}, lost.message);
		await join();
		expect(await screen.findByText(/can't join yet/)).toBeTruthy();
		expect(screen.queryByText(lost.message)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Set up sync again" }));
		expect(screen.getByText("Family")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Stop syncing them" }));
		await waitFor(() => expect(h.removeMeta).toHaveBeenCalledWith("sync.group:old"));
		expect(h.stopSyncSpike).toHaveBeenCalled();
		expect(await screen.findByText(/Join again now/)).toBeTruthy();
		expect(screen.queryByText(/can't join yet/)).toBeNull();
	});

	it("still shows any other join error as it is", async () => {
		mount(async () => {
			throw new Error("That pairing code has expired.");
		});
		await join();
		expect(await screen.findByText("That pairing code has expired.")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Set up sync again" })).toBeNull();
	});
});
