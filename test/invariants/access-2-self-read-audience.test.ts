import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer, dmToken, channelToken } from "../support/invariants-access-2.ts";

test("I4: self reads from a shared room do not return the actor's private-scope crons or projects", async () => {
  const { built, call, close } = await startServer(["U1", "U2"]);
  try {
    const created = await call("POST", "/v1/crons", await dmToken("U1"), {
      schedule: { everyMs: 3_600_000 },
      action: "PRIVATE: summarize my medical appointments",
    });
    assert.equal(created.status, 200);
    const cronId = ((await created.json()) as { cron: { id: string } }).cron.id;
    await built.app.createProject("U1", "Private project");

    const inRoom = await channelToken("U1", ["U1", "U2"]);
    const leaks: string[] = [];
    const list = (await (await call("GET", "/v1/crons", inRoom)).json()) as { crons: { id: string }[] };
    if (list.crons.some((c) => c.id === cronId)) leaks.push("GET /v1/crons lists the personal-scope cron");
    const one = await call("GET", `/v1/crons/${cronId}`, inRoom);
    if (one.status === 200 && JSON.stringify(await one.json()).includes("PRIVATE"))
      leaks.push("GET /v1/crons/:id returns the personal-scope cron's task");
    if ((await call("GET", `/v1/crons/${cronId}/runs`, inRoom)).status === 200)
      leaks.push("GET /v1/crons/:id/runs answers for the personal-scope cron");
    const projects = (await (await call("GET", "/v1/projects", inRoom)).json()) as { projects?: unknown[] };
    if (JSON.stringify(projects).includes("Private project")) leaks.push("GET /v1/projects lists a private project");
    assert.deepEqual(leaks, []);
  } finally {
    await close();
  }
});
