/// <reference types="chrome" />

// The extension pages' HttpTransport: `fetch`, plus where a redirect points for a request that asks
// (`redirectTarget`). The browser's fetch hides that, answering a redirect with an opaque reply and
// no Location, but the extension's own webRequest sees the reply's headers. Nothing is followed or
// blocked here; the caller checks the address before asking for it (entry-icons/fetch.ts).

import { fetchTransport, type HttpTransport } from "@core/adapters/http";
import { api } from "./platform-api";

/** How long to wait for the event after the reply: Firefox can fire it a few ms late. */
const EVENT_WAIT_MS = 1000;

type Details = chrome.webRequest.WebResponseHeadersDetails & { originUrl?: string };

const withoutFragment = (url: string) => url.split("#")[0];

/** The `location` of the first redirect from `url` that this extension's own page asked for. */
export function watchRedirect(url: string, webRequest = api.webRequest) {
	const wanted = withoutFragment(url);
	let found: string | null = null;
	let wake = () => {};
	const listener = (d: Details) => {
		if (found !== null || d.statusCode < 300 || d.statusCode > 399) return;
		if (withoutFragment(d.url) !== wanted) return;
		if (!(d.initiator ?? d.originUrl ?? "").startsWith(globalThis.location.origin)) return;
		const location = d.responseHeaders?.find((h) => h.name.toLowerCase() === "location")?.value;
		if (!location) return;
		try {
			found = new URL(location, d.url).href;
		} catch {
			return;
		}
		wake();
	};
	// Only requests made with fetch to the icon's host reach the listener, not the rest of the
	// browser's traffic. The pattern names no port, which would never match in Firefox, so the
	// address itself is compared above.
	const { protocol, hostname } = new URL(url);
	webRequest.onHeadersReceived.addListener(
		listener,
		{ urls: [`${protocol}//${hostname}/*`], types: ["xmlhttprequest"] },
		["responseHeaders"],
	);
	return {
		async location(waitMs = EVENT_WAIT_MS): Promise<string | null> {
			if (found === null) {
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, waitMs);
					wake = () => {
						clearTimeout(timer);
						resolve();
					};
				});
			}
			return found;
		},
		stop: () => webRequest.onHeadersReceived.removeListener(listener),
	};
}

export const extensionHttp: HttpTransport = {
	async send(req) {
		if (!req.redirectTarget || !api.webRequest) return fetchTransport.send(req);
		const watch = watchRedirect(req.url);
		try {
			const res = await fetchTransport.send(req);
			if (res.status !== 0) return res;
			const location = await watch.location();
			return location ? { ...res, headers: { ...res.headers, location } } : res;
		} finally {
			watch.stop();
		}
	},
};
