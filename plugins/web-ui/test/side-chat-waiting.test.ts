import assert from "node:assert/strict";
import test from "node:test";
import { item } from "./item-fixture.ts";
import { harness, runtimeConfig } from "./deep-link-boot-fixture.ts";
import type { CoreSession } from "../src/core-bridge.ts";

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Side chat did not reach the expected state");
}

test("a sent side-chat comment stays a quiet comment until the reply arrives", async () => {
  const at = Date.now();
  const source: CoreSession = {
    id: "source",
    threadRef: "web:tester:source",
    scopeId: "personal:tester",
    canContinue: true,
    type: "dm",
    createdAt: at,
  };
  const side: CoreSession = { ...source, id: "side", threadRef: "web:tester:side", forkBoundarySeq: 0 };
  Object.assign(side, { forkedFrom: { sessionId: source.id } });
  side.sideChat = { entrySeq: 0, quote: "durable", occurrence: 0, expanded: false };
  const items = [item("UserMessage", { seq: 0, createdAt: at, text: "Use a durable queue" })];
  const sideItems = [...items];
  let run: Record<string, unknown> = { status: "running", alive: true, startedAt: at, activity: [], result: null };
  const h = await harness({
    path: "/s/source",
    session: source,
    listSessions: [source, side],
    items,
    api(path) {
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path === "/api/sessions/side" || path.startsWith("/api/sessions/side?"))
        return Response.json({ session: side, items: sideItems });
      if (path === "/api/turn") return Response.json({ status: "queued", runId: "r1" });
      if (path.startsWith("/api/runs/r1/events")) throw new TypeError("no sse");
      if (path === "/api/runs/r1") return Response.json(run);
      return undefined;
    },
  });
  const panel = () => document.querySelector<HTMLElement>(".side-chat-panel")!;
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    await until(() => Boolean(document.querySelector(".side-chat-card.collapsed .side-chat-marker")));
    document.querySelector<HTMLElement>(".side-chat-card.collapsed .side-chat-marker")!.click();
    await until(() => Boolean(panel()?.querySelector("textarea")));
    const box = panel().querySelector("textarea")!;
    box.focus();
    box.value = "Why?";
    box.dispatchEvent(new window.Event("input", { bubbles: true }));
    let foldedWithMessage: boolean | undefined;
    new window.MutationObserver(() => {
      if (panel().classList.contains("waiting")) foldedWithMessage ??= Boolean(panel().querySelector(".user-row"));
    }).observe(panel(), { attributes: true, attributeFilter: ["class"] });
    box.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await until(() => panel().classList.contains("waiting"));
    assert.equal(foldedWithMessage, true, "the comment folds in the same draw that shows the sent message");
    assert.match(panel().querySelector(":scope > .side-chat-working")!.textContent!, /Working/);
    assert.equal(document.activeElement, panel(), "Escape still reaches a comment whose composer is away");
    sideItems.push(
      item("UserMessage", { seq: 1, createdAt: at, text: "Why?" }),
      item("AgentMessage", { seq: 2, createdAt: at, text: "Restarts lose memory." }),
    );
    run = {
      status: "done",
      alive: false,
      startedAt: at,
      attempt: 1,
      result: { status: "ok", reply: "Restarts lose memory." },
    };
    await until(() => !panel().classList.contains("waiting"));
    await until(() => document.activeElement === panel().querySelector("textarea"));
    await until(() =>
      [...panel().querySelectorAll<Element & { content?: string }>("qm-markdown")].some((reply) =>
        reply.content?.includes("Restarts lose memory."),
      ),
    );
  } finally {
    await h.close();
  }
});
