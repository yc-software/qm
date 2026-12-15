import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./deep-link-boot-fixture.ts";
import { until } from "./until.ts";

test("real connection return survives router normalization and retires after verification", async () => {
  const h = await harness({
    path: "/s/sess-deep?composioReturn=return-nonce&status=success&connectedAccountId=ca_test",
    welcome: true,
    connectionReturn: true,
  });
  try {
    await h.boot();
    await until(() => h.mainText().includes("Gmail connected"), h.mainText);
    assert.equal(new URLSearchParams(location.search).has("composioReturn"), false);
    assert.equal(sessionStorage.getItem("qm-connection-return:test:tester"), null);
    assert.equal(document.querySelector("qm-onboarding-welcome.welcome-rolling"), null);
    assert.equal((document.querySelector('input[type="search"]') as HTMLInputElement)?.value, "mail");
    const original = document.querySelector("qm-onboarding-welcome")!;
    const replacement = document.createElement("qm-onboarding-welcome");
    Object.assign(replacement, { me: { org: "test", user: "tester" }, base: "/", animateWelcome: true });
    original.replaceWith(replacement);
    await until(() => h.mainText().includes("Gmail connected"), h.mainText);
    assert.equal((document.querySelector('input[type="search"]') as HTMLInputElement)?.value, "mail");
    h.setConnections([]);
    const remounted = document.createElement("qm-onboarding-welcome");
    Object.assign(remounted, { me: { org: "test", user: "tester" }, base: "/", animateWelcome: true });
    replacement.replaceWith(remounted);
    const checks = () => h.requests.filter((path) => path.startsWith("/api/composio/connections")).length;
    const before = checks();
    window.dispatchEvent(new Event("focus"));
    await until(() => checks() > before && !h.mainText().includes("Gmail connected"), h.mainText);
    assert.doesNotMatch(h.mainText(), /Gmail connected|Couldn’t connect/);
  } finally {
    await h.close();
  }
});
