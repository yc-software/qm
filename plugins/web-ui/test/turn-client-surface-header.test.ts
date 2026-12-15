import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { Agent } from "@earendil-works/pi-agent-core";
import { queueTurn } from "../src/core-bridge.ts";
import { primeDesktop } from "../src/desktop-computer.ts";

const MODEL = { id: "m", api: "anthropic", provider: "anthropic" } as unknown as Model<Api>;
const agent = { state: { model: MODEL, messages: [], isStreaming: false } } as unknown as Agent;

const realFetch = globalThis.fetch;
const realWindow = (globalThis as { window?: unknown }).window;
afterEach(() => {
  globalThis.fetch = realFetch;
  (globalThis as { window?: unknown }).window = realWindow;
});

async function declaredSurface(): Promise<string | null> {
  let declared: string | null = null;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    declared = new Headers(init?.headers).get("x-qm-client");
    return Response.json({ status: "queued", runId: "run-1" }, { status: 202 });
  }) as typeof fetch;
  (globalThis as { window?: unknown }).window ??= new EventTarget();
  await queueTurn("web:u:t", "hello", agent);
  return declared;
}

test("the browser declares itself as the client surface of a turn", async () => {
  assert.equal(await declaredSurface(), "browser");
});

test("the desktop app declares itself as the client surface of a turn", async () => {
  (globalThis as { window?: unknown }).window = { qmDesktop: { platform: "linux" }, dispatchEvent: () => true };
  assert.equal(await declaredSurface(), "desktop");
});

test("a Mac's desktop app names the machine and its installation alongside its window id on every turn", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ status: "queued", runId: "run-1" }, { status: 202 });
  }) as typeof fetch;
  const installation = crypto.randomUUID();
  const computer = {
    call: async () => ({ content: "" }),
    name: async () => "Ada's Mac Studio",
    installation: async () => installation,
    prove: async (message: string) => `proof of ${message.split(":")[0]}`,
  };
  (globalThis as { window?: unknown }).window = {
    qmDesktop: { platform: "darwin", computer },
    dispatchEvent: () => true,
  };
  await primeDesktop();
  await queueTurn("web:u:t", "one", agent);
  await queueTurn("web:u:t", "two", agent);
  assert.deepEqual(
    bodies.map((body) => [body.desktopName, body.desktopInstallationKey, body.desktopInstallationProof]),
    [
      ["Ada's Mac Studio", installation, "proof of window"],
      ["Ada's Mac Studio", installation, "proof of window"],
    ],
  );
});
