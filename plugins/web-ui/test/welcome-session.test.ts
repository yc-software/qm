import { test } from "node:test";
import assert from "node:assert/strict";
import { isFirstWebVisit, welcomeLayout, welcomeThreadRef } from "../src/welcome-session.ts";
import type { CoreSession } from "../src/core-bridge.ts";

const ALEX = { user: "alex", personalScope: "personal:alex" };

const first: CoreSession = {
  id: "first",
  type: "dm",
  scopeId: "personal:alex",
  threadRef: "web:alex:first",
  createdAt: 1,
};

test("a first web visit ignores Slack, Bookface, shared and ideas chats", () => {
  assert.equal(isFirstWebVisit([], ALEX), true);
  const bookface = { ...first, threadRef: "bookface:alex:1" };
  const shared = { ...first, scopeId: "group:team", threadRef: "web:alex:shared" };
  const ideas = { ...first, threadRef: "web:alex:ideas:12345678-1234-4123-8123-123456789abc" };
  assert.equal(isFirstWebVisit([bookface, shared, ideas], ALEX), true);
  assert.equal(isFirstWebVisit([bookface, first], ALEX), false);
  assert.equal(isFirstWebVisit([{ ...first, archived: true }], ALEX), false);
});

test("only a Get started thread shows the welcome; New chat always keeps its composer", () => {
  const me = { user: "alex", org: "acme", personalScope: "personal:alex" };
  const seeds = { activities: [{ id: "a", title: "A", prompt: "A", icon: "yc" }], apps: {} };
  const view = { me, empty: true, draft: false };
  assert.deepEqual(welcomeLayout({ ...view, threadRef: welcomeThreadRef("alex") }), {
    show: true,
    hideSuggestions: true,
    hideComposer: false,
  });
  assert.equal(welcomeLayout({ ...view, threadRef: welcomeThreadRef("alex"), empty: false }).show, false);
  assert.equal(welcomeLayout({ ...view, threadRef: welcomeThreadRef("sam") }).show, false);
  assert.equal(welcomeLayout({ ...view, me: null, threadRef: welcomeThreadRef("alex") }).show, false);
  const plain = welcomeLayout({ ...view, me: { ...me, welcome: seeds }, threadRef: "web:alex:new" });
  assert.deepEqual(plain, { show: false, hideSuggestions: false, hideComposer: false });
  const seeded = welcomeLayout({ ...view, me: { ...me, welcome: seeds }, threadRef: welcomeThreadRef("alex") });
  assert.deepEqual(seeded, { show: true, hideSuggestions: true, hideComposer: true });
});
