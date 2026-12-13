import { test } from "node:test";
import assert from "node:assert/strict";
import { showsWelcome, welcomeThreadRef } from "../src/welcome-session.ts";

test("only an empty Get started thread of the signed-in person shows the welcome", () => {
  const me = { user: "alex", org: "acme", personalScope: "personal:alex" };
  const view = { me, empty: true };
  assert.equal(showsWelcome({ ...view, threadRef: welcomeThreadRef("alex") }), true);
  assert.equal(showsWelcome({ ...view, threadRef: welcomeThreadRef("alex"), empty: false }), false);
  assert.equal(showsWelcome({ ...view, threadRef: welcomeThreadRef("sam") }), false);
  assert.equal(showsWelcome({ ...view, me: null, threadRef: welcomeThreadRef("alex") }), false);
  assert.equal(showsWelcome({ ...view, threadRef: "web:alex:new" }), false);
});
