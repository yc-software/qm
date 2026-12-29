import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./deep-link-boot-fixture.ts";
import { until } from "./until.ts";

const session = {
  id: "slack-chat",
  threadRef: "ch:C123:123.456",
  surface: "slack",
  scopeId: "channel:C123",
  type: "channel" as const,
  createdAt: Date.now(),
  title: "Slack discussion",
};
test("Slack replies use the normal composer, show at once, and keep a rejected send in place to retry or edit", async () => {
  const messages: Array<{ clientMessageId: string }> = [];
  let succeed = false;
  let recorded = true;
  const h = await harness({
    path: "/",
    api: (path, init) => {
      if (path.endsWith("/slack/reply-status")) return Response.json({ connected: true, user: "Alice" });
      if (path.includes("/directory/resolve"))
        return Response.json({ matches: [{ principalId: "tester", avatarUrl: "/a.png" }] });
      if (path.endsWith("/slack/reply")) {
        messages.push(JSON.parse(String(init?.body)));
        if (!recorded) return Response.json({ error: "transcript_unavailable", ts: "1.3" }, { status: 502 });
        if (messages.length === 1)
          return Response.json(
            { error: "slack_files_scope", message: "Reconnect Slack to attach files.", reconnect: true },
            { status: 409 },
          );
        return succeed
          ? Response.json({ sent: true, ts: "1.2" })
          : Response.json({ message: "Slack denied this message." }, { status: 403 });
      }
      return undefined;
    },
  });
  const originalCustomEvent = globalThis.CustomEvent;
  globalThis.CustomEvent = window.CustomEvent;
  try {
    h.releaseSessions();
    await h.boot();
    h.releaseTranscript();
    await h.openSession(session);
    await until(() => !!document.querySelector("qm-slack-reply textarea"));
    const widget = document.querySelector("qm-slack-reply")!;
    const field = widget.querySelector("textarea")!;
    assert.match(widget.querySelector(".composer-wrap")!.textContent!, /Posts to Slack as Alice/);
    assert.ok(widget.querySelector('[aria-label="Attach files"]'));
    field.value = "Hello Slack";
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
    await h.openSession(session);
    assert.equal(document.querySelector("qm-slack-reply"), widget);
    assert.equal(field.value, "Hello Slack");
    field.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", shiftKey: true, cancelable: true }));
    field.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", isComposing: true, cancelable: true }));
    assert.equal(messages.length, 0);
    field.focus();
    field.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
    const sent = () => document.querySelector(".sending-row");
    await until(() => /Hello Slack/.test(sent()?.textContent ?? ""));
    await until(() => field.value === "" && widget.querySelector<HTMLButtonElement>(".send-btn")!.disabled);
    await until(() => /Reconnect Slack to attach files\./.test(sent()?.textContent ?? ""));
    const reconnect = () => sent()!.querySelector<HTMLAnchorElement>("a.btn");
    assert.equal(reconnect()!.getAttribute("href"), "/settings/connections?connect=slack");
    assert.deepEqual(Object.keys(messages[0]!).sort(), ["clientMessageId", "sessionId", "text"]);
    const press = (label: RegExp) =>
      [...sent()!.querySelectorAll("button")].find((button) => label.test(button.textContent!))!.click();
    press(/Retry/);
    await until(() => messages.length === 2 && /Slack denied/.test(sent()?.textContent ?? ""));
    assert.equal(reconnect(), null);
    assert.equal(messages[1]!.clientMessageId, messages[0]!.clientMessageId);
    press(/Edit/);
    await until(() => !sent() && widget.querySelector("textarea")!.value === "Hello Slack");
    const transcriptReads = () => h.requests.filter((path) => path.startsWith("/api/sessions/slack-chat")).length;
    const beforeSend = transcriptReads();
    succeed = true;
    widget.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await until(() => transcriptReads() > beforeSend);
    await until(() => document.activeElement === widget.querySelector("textarea"));
    assert.doesNotMatch(sent()!.textContent!, /Slack denied/);
    assert.equal(messages.length, 3);
    recorded = false;
    const again = widget.querySelector("textarea")!;
    again.value = "Once more";
    again.dispatchEvent(new window.Event("input", { bubbles: true }));
    const beforeUnrecorded = transcriptReads();
    widget.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await until(() => messages.length === 4 && transcriptReads() > beforeUnrecorded);
    assert.equal(document.querySelector(".send-failure"), null);
    assert.equal(document.querySelectorAll("textarea, .empty-chat").length, 1);
    [recorded, succeed] = [true, false];
    const last = widget.querySelector("textarea")!;
    last.value = "Left behind";
    last.dispatchEvent(new window.Event("input", { bubbles: true }));
    widget.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await until(() => !!document.querySelector(".send-failure"));
    window.dispatchEvent(new window.Event("pagehide"));
    window.dispatchEvent(new window.Event("pagehide"));
    await until(() => !document.querySelector(".send-failure"));
    assert.equal(widget.querySelector("textarea")!.value, "Left behind");
    assert.match(localStorage.getItem("web-ui:drafts")!, /"Left behind"\]/);
    widget.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await until(() => !!document.querySelector(".send-failure"));
    await h.openSession({ ...session, id: "elsewhere", threadRef: "ch:C123:789.000" });
    await h.openSession(session);
    await until(() => document.querySelector<HTMLTextAreaElement>("qm-slack-reply textarea")?.value === "Left behind");
    assert.equal(document.querySelector(".send-failure"), null);
    assert.equal(
      h.requests.some((path) => path === "/api/turn"),
      false,
    );
  } finally {
    globalThis.CustomEvent = originalCustomEvent;
    await h.close();
  }
});
