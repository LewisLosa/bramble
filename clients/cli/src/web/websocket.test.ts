import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useTestHost } from "../testing/node-host";
import { startRelay, type TestRelay } from "../testing/relay";
import { type CliCloseEvent, type CliMessageEvent, CliWebSocket } from "./websocket";

useTestHost();

let relay: TestRelay;
beforeAll(async () => {
	relay = await startRelay();
});
afterAll(() => relay.stop());

function next<T>(socket: CliWebSocket, type: string): Promise<T> {
	return new Promise((resolve) =>
		socket.addEventListener(type, (e) => resolve(e as unknown as T), { once: true }),
	);
}

describe("WebSocket", () => {
	it("opens, sends and receives text in order, and closes cleanly", async () => {
		const socket = new CliWebSocket(relay.url);
		expect(socket.readyState).toBe(CliWebSocket.CONNECTING);
		expect(() => socket.send("too early")).toThrow(/isn't open/);
		const opened: string[] = [];
		socket.onopen = () => opened.push("on");
		await next(socket, "open");
		expect(opened).toEqual(["on"]);
		expect(socket.readyState).toBe(CliWebSocket.OPEN);

		const reply = next<CliMessageEvent>(socket, "message");
		socket.send(JSON.stringify(["REQ", "s1", { kinds: [20000] }]));
		expect(JSON.parse((await reply).data as string)).toEqual(["EOSE", "s1"]);

		const closed = next<CliCloseEvent>(socket, "close");
		socket.close(1000, "done");
		expect(socket.readyState).toBe(CliWebSocket.CLOSING);
		const event = await closed;
		expect(event.wasClean).toBe(true);
		expect(socket.readyState).toBe(CliWebSocket.CLOSED);
		socket.send("after close is ignored");
	});

	it("fails to reach a relay with an error, then a close as a browser does", async () => {
		const socket = new CliWebSocket("ws://127.0.0.1:1");
		const order: string[] = [];
		socket.onerror = () => order.push("error");
		const closed = new Promise<CliCloseEvent>((resolve) => {
			socket.onclose = (e) => {
				order.push("close");
				resolve(e as unknown as CliCloseEvent);
			};
		});
		const event = await closed;
		expect(order).toEqual(["error", "close"]);
		expect(event.code).toBe(1006);
		expect(event.wasClean).toBe(false);
	});

	it("refuses subprotocols it can't offer", () => {
		expect(() => new CliWebSocket(relay.url, ["chat"])).toThrow(SyntaxError);
	});
});
