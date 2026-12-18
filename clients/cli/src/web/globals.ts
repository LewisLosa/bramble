// Installs the web platform core expects, where QuickJS doesn't already have it. Imported first by
// main.ts, so these exist before any core module's top-level code runs. See docs/cli.md.

import { atob, btoa } from "./base64";
import { cliConsole } from "./console";
import { cliCrypto } from "./crypto";
import { CliTextDecoder, CliTextEncoder } from "./encoding";
import { CliAbortController, CliAbortSignal, CliEvent, CliEventTarget } from "./events";
import { cliIntl } from "./intl";
import { clearInterval, clearTimeout, setInterval, setTimeout } from "./timers";
import { CliURL, CliURLSearchParams } from "./url";
import { CliCloseEvent, CliMessageEvent, CliWebSocket } from "./websocket";

const web: Record<string, unknown> = {
	console: cliConsole,
	crypto: cliCrypto,
	TextEncoder: CliTextEncoder,
	TextDecoder: CliTextDecoder,
	URL: CliURL,
	URLSearchParams: CliURLSearchParams,
	Event: CliEvent,
	EventTarget: CliEventTarget,
	AbortController: CliAbortController,
	AbortSignal: CliAbortSignal,
	WebSocket: CliWebSocket,
	MessageEvent: CliMessageEvent,
	CloseEvent: CliCloseEvent,
	setTimeout,
	clearTimeout,
	setInterval,
	clearInterval,
	queueMicrotask: (callback: () => void) => {
		void Promise.resolve().then(callback);
	},
	btoa,
	atob,
	Intl: cliIntl,
};

const g = globalThis as Record<string, unknown>;
for (const [name, value] of Object.entries(web)) {
	if (g[name] === undefined) {
		Object.defineProperty(g, name, {
			value,
			writable: true,
			configurable: true,
			enumerable: false,
		});
	}
}
