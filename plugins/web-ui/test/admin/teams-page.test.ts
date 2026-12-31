import assert from "node:assert/strict";
import test from "node:test";
import { mountPage } from "./fixture.ts";

test("an outranked owner can download the app but cannot change the connection", async () => {
  const admin = await mountPage("/settings/teams-settings", { "/teams": { configured: true, canConnect: false } });
  await admin.settle();
  assert.equal(admin.document.getElementById("teams-state")!.textContent, "Connected");
  assert.equal(admin.document.querySelector("#teams-edit, #teams-delete, #teams-save"), null);
  assert.doesNotMatch(admin.document.getElementById("teams-guide")!.textContent!, /Verify and connect/);
  assert.equal((admin.document.getElementById("teams-download") as HTMLButtonElement).disabled, false);
  admin.close();
});

test("an org admin can verify the connected bot without replacing its secret", async () => {
  const bot = { tenantId: "t-1", appId: "bot-1" };
  const status = { ...bot, configured: true, canConnect: true };
  let saved: unknown;
  const admin = await mountPage("/settings/teams-settings", {
    "/teams": { ...status, needsAdminVerification: true },
    "PUT /teams": ({ body }: { body: unknown }) => ((saved = body), status),
  });
  await admin.settle();
  const doc = admin.document;
  assert.match(doc.body.textContent!, /enable Teams for org admins/);
  doc.getElementById("teams-verify")!.click();
  await admin.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), bot);
  assert.doesNotMatch(doc.body.textContent!, /enable Teams for org admins/);
  assert.equal(doc.getElementById("st-teams")!.textContent, "Existing Teams bot verified.");
  admin.close();
});

test("Teams settings show this deployment's endpoint, connect a bot and offer its app package", async () => {
  const saves: unknown[] = [];
  const endpoint = "https://qm.example/v1/surfaces/teams/activities";
  const admin = await mountPage("/settings/teams-settings", {
    "/teams": { configured: false, canConnect: true, endpoint, signInRedirect: "https://qm.example/auth/callback" },
    "PUT /teams": ({ body }: { body: unknown }) => (
      saves.push(body),
      { configured: true, canConnect: true, tenantId: "t-1", appId: "bot-1", endpoint }
    ),
  });
  await admin.settle();
  const doc = admin.document;
  assert.equal(doc.getElementById("teams-state")!.textContent, "Not connected");
  assert.equal(doc.getElementById("teams-endpoint")!.textContent, endpoint);
  assert.equal((doc.getElementById("teams-download") as HTMLButtonElement).disabled, true);
  for (const [id, value] of [
    ["teams-tenant-id", " t-1 "],
    ["teams-app-id", "bot-1"],
    ["teams-app-secret", "s3cret"],
  ]) {
    const input = doc.getElementById(id) as HTMLInputElement;
    input.value = value!;
    input.dispatchEvent(new admin.window.Event("input", { bubbles: true }));
  }
  (doc.getElementById("teams-save") as HTMLButtonElement).click();
  await admin.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(saves)), [{ tenantId: "t-1", appId: "bot-1", appSecret: "s3cret" }]);
  assert.equal(doc.getElementById("teams-state")!.textContent, "Connected");
  assert.equal((doc.getElementById("teams-download") as HTMLButtonElement).disabled, false);
  admin.close();
});
