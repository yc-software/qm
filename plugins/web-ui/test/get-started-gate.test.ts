import assert from "node:assert/strict";
import test from "node:test";
import { harness, runtimeConfig, settle } from "./deep-link-boot-fixture.ts";

const getStarted = () => document.querySelector('[aria-label="Get started"]');
const api = (path: string) => {
  if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
  return path === "/api/turn" ? Response.json({ status: "queued" }) : undefined;
};

test("Get started greets only people who have never sent a web message, and leaves once they do", async () => {
  const fresh = await harness({ path: "/", api });
  try {
    fresh.releaseSessions();
    await fresh.boot();
    await settle(() => document.querySelector(".send-btn") !== null);
    assert.ok(getStarted());
    assert.ok(fresh.visibleConversation().state.threadRef?.startsWith("web:tester:welcome:"));
    const input = fresh.visibleConversation().state.host!.querySelector<HTMLTextAreaElement>("textarea")!;
    input.value = "hello";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle(() => !getStarted());
    assert.ok(fresh.requests.includes("/api/turn"));
    assert.equal(getStarted(), null);
  } finally {
    await fresh.close();
  }
  const returning = await harness({ path: "/", api, sentWebMessage: true });
  try {
    returning.releaseSessions();
    await returning.boot();
    await settle(() => document.querySelector(".send-btn") !== null);
    assert.equal(getStarted(), null);
    assert.ok(!returning.visibleConversation().state.threadRef?.includes(":welcome:"));
  } finally {
    await returning.close();
  }
});
