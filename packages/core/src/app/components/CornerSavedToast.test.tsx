/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it } from "vitest";
import type { ShellAdapter } from "../../adapters/shell";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import { CornerSavedToast } from "./CornerSavedToast";
import { ToastProvider } from "./ui/toast";

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(cleanup);

type Emit = Parameters<NonNullable<ShellAdapter["onCornerSaved"]>>[0];

it.each([
	["save", "Login saved for example.com"],
	["update", "Password updated for example.com"],
	["not-saved", "Login not saved"],
	["not-updated", "Login not updated"],
] as const)("says how an Unlock & save went: %s", (kind, message) => {
	let emit: Emit = () => {};
	const shell = {
		onCornerSaved: (cb: Emit) => {
			emit = cb;
			return () => {};
		},
	};
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={{ shell } as unknown as Platform}>
				<ToastProvider>
					<CornerSavedToast />
				</ToastProvider>
			</PlatformProvider>
		</I18nProvider>,
	);
	act(() => emit({ kind, hostname: "example.com" }));
	expect(screen.getByText(message)).toBeTruthy();
});
