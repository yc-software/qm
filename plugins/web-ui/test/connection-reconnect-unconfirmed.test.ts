import assert from "node:assert/strict";
import test from "node:test";
import { connectWidget, harness, settle } from "./deep-link-boot-fixture.ts";

test("a reconnect that could not be confirmed says so and retries the same reconnect", async () => {
  const sent: unknown[] = [];
  const h = await harness({
    path: "/s/sess-deep?composioReturn=return-nonce&status=failed&connectedAccountId=ca_test",
    connectionReturn: true,
    returnWidget: "reply:1:0:0",
    returnReplaces: "ca_old",
    api: (path, init) => {
      if (path === "/api/composio/authorize") sent.push(JSON.parse(String(init?.body)).replaces);
      return path.startsWith("/api/composio/connections")
        ? Response.json({ items: [{ id: "ca_old", toolkit: "gmail", missingScopes: [] }], nextCursor: null })
        : undefined;
    },
  });
  try {
    await h.boot();
    const widget = connectWidget();
    const status = () => widget.querySelector(".connection-card-status")?.textContent?.trim();
    await settle(() => status() === "Couldn’t confirm the connection");
    const buttons = [...widget.querySelectorAll<HTMLButtonElement>(".connection-card button")];
    assert.deepEqual(
      buttons.map((button) => button.getAttribute("aria-label")),
      ["Reconnect Gmail", "Disconnect Gmail", "Check Gmail again"],
    );
    buttons[0]!.click();
    await settle(() => sent.length > 0);
    assert.deepEqual(sent, ["ca_old"]);
  } finally {
    await h.close();
  }
});
