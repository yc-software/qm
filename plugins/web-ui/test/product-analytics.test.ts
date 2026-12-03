import { test } from "node:test";
import assert from "node:assert/strict";
import {
  initializeAnalytics,
  captureConnection,
  captureWelcomeIdea,
  captureWelcomeShown,
  stopAnalytics,
} from "../src/product-analytics.ts";
import type { Me } from "../src/shell-state.ts";

test("welcome and connection events wait for the analytics module and carry only labels", async () => {
  const tracked: Array<[string, Record<string, unknown>]> = [];
  let resolve!: () => void;
  const loaded = new Promise<void>((done) => (resolve = done));
  const me = { org: "acme", user: "alex", analytics: { module: "/analytics/web.js" } } as Me;
  const ready = initializeAnalytics(me, "chats", async () => {
    await loaded;
    return { createAnalytics: () => ({ track: (event, properties) => tracked.push([event, properties]) }) };
  });
  captureWelcomeShown("web:alex:welcome:1", "seeded", "onboard");
  captureWelcomeShown("web:alex:welcome:1", "seeded", "onboard");
  resolve();
  await ready;
  captureWelcomeIdea(2, "app");
  const attempt = { state: "s1", service: { id: "gmail", name: "Gmail" }, widget: "card:call_1" };
  captureConnection("connect_started", attempt);
  captureConnection("connect_failed", attempt, "cancelled");
  stopAnalytics();
  captureWelcomeIdea(0, "seed");
  assert.deepEqual(
    tracked.map(([event, { insertId: _insertId, ...properties }]) => [event, properties]),
    [
      ["welcome_shown", { variant: "seeded", entry: "onboard" }],
      ["welcome_idea_clicked", { index: 2, source: "app" }],
      ["connect_started", { toolkit: "gmail", origin: "card" }],
      ["connect_failed", { toolkit: "gmail", origin: "card", reason: "cancelled" }],
    ],
  );
  assert.deepEqual(
    tracked.slice(2).map(([, properties]) => properties.insertId),
    ["s1:connect_started", "s1:connect_failed"],
  );
});
