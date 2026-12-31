/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ShellAdapter, TrayIcon } from "../../../../adapters/shell";
import { type Platform, PlatformProvider } from "../../../../context/PlatformContext";
import { TrayIconRow } from "./TrayIconRow";

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(cleanup);

function mount(trayIcon?: ShellAdapter["trayIcon"]) {
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider
				platform={{ target: "desktop", shell: { trayIcon } } as unknown as Platform}
			>
				<TrayIconRow />
			</PlatformProvider>
		</I18nProvider>,
	);
}

const colour = async () => (await screen.findByLabelText("Color")) as HTMLSelectElement;

describe("Tray icon colour (#404)", () => {
	it("is absent where the system picks the colour", async () => {
		mount();
		await act(async () => {});
		expect(screen.queryByText("Tray icon")).toBeNull();
	});

	it("shows the colour in use and changes it", async () => {
		const set = vi.fn(async (_icon: TrayIcon) => {});
		mount({ get: async () => "black", set });
		const select = await colour();
		expect(select.value).toBe("black");
		fireEvent.change(select, { target: { value: "white" } });
		await waitFor(() => expect(select.value).toBe("white"));
		expect(set).toHaveBeenCalledExactlyOnceWith("white");
	});

	it("says so and keeps the old colour when the new one can't be saved", async () => {
		const set = vi.fn(async (_icon: TrayIcon) => {}).mockRejectedValueOnce(new Error("disk full"));
		mount({ get: async () => "auto", set });
		const select = await colour();
		fireEvent.change(select, { target: { value: "white" } });
		await screen.findByText("The setting didn't change. Try again.");
		expect(select.value).toBe("auto");

		fireEvent.change(select, { target: { value: "white" } });
		await waitFor(() => expect(select.value).toBe("white"));
		expect(screen.queryByText("The setting didn't change. Try again.")).toBeNull();
	});
});
