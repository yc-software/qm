import { test } from "node:test";
import assert from "node:assert/strict";
import { welcomeLayout, welcomeThreadRef } from "../src/welcome-session.ts";

test("only a Get started thread shows the welcome; a seeded welcome holds the composer", () => {
  const me = { user: "alex", org: "acme", personalScope: "personal:alex" };
  const seeds = { activities: [{ id: "a", title: "A", prompt: "A", icon: "yc" }], apps: {} };
  const view = { me, empty: true };
  assert.deepEqual(welcomeLayout({ ...view, threadRef: welcomeThreadRef("alex") }), {
    show: true,
    hideSuggestions: true,
    composerInWelcome: false,
  });
  assert.equal(welcomeLayout({ ...view, threadRef: welcomeThreadRef("alex"), empty: false }).show, false);
  assert.equal(welcomeLayout({ ...view, threadRef: welcomeThreadRef("sam") }).show, false);
  assert.equal(welcomeLayout({ ...view, me: null, threadRef: welcomeThreadRef("alex") }).show, false);
  const plain = welcomeLayout({ ...view, me: { ...me, welcome: seeds }, threadRef: "web:alex:new" });
  assert.deepEqual(plain, { show: false, hideSuggestions: false, composerInWelcome: false });
  const seeded = welcomeLayout({ ...view, me: { ...me, welcome: seeds }, threadRef: welcomeThreadRef("alex") });
  assert.deepEqual(seeded, { show: true, hideSuggestions: true, composerInWelcome: true });
});
