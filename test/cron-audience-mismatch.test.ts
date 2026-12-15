import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { runNowSettled } from "./support/settle.ts";
import { selectDefaultSandbox } from "./support/default-sandbox.ts";
import { createServer } from "../src/api/server.ts";
import { principalDestination } from "../src/reach/reach.ts";
import { scopeId } from "../src/types.ts";

test("a channel-homed cron delivering to its owner's DM is told why internal-only APIs refuse it, and the refusal names both", async (t) => {
  const inputs: string[] = [];
  const built = buildApp(
    testConfig({ signingSecret: "cron-audience-mismatch".repeat(2), apiBaseUrl: "http://core.test" }),
    {
      agent: {
        async runTurn(turn) {
          inputs.push(turn.input);
          await turn.tools.execute("true");
          return { reply: "done", modelCalls: 1 };
        },
      },
    },
  );
  let token = "";
  const provision = built.sandbox.provision.bind(built.sandbox);
  built.sandbox.provision = (owner, opts) => {
    token = opts?.env?.AGENT_API_TOKEN ?? token;
    return provision(owner, opts);
  };
  const server = createServer(built.app, built);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const home = scopeId("channel", "C1");
  await built.app.upsertDirectory([{ principalId: "U1", displayName: "Ann", type: "internal" }]);
  await built.app.upsertChannels(
    [{ channelId: "C1", name: "eng", isPrivate: false }],
    [{ channelId: "C1", principalId: "U1" }],
  );
  await selectDefaultSandbox(built, "U1", home);
  const cron = await built.crons.create({
    schedule: { everyMs: 3_600_000 },
    action: "summarize the launch",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: home,
    destination: principalDestination("U1", "U1"),
  });
  await runNowSettled(built.scheduler, cron.id);
  const mismatch = "delivers to principal:U1 but lives in channel:C1";
  assert.ok(inputs[0]?.includes(`This fire ${mismatch}, so it has no all-internal audience`), inputs[0]);
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/crons`, {
    headers: { "x-agent-capability": token },
  });
  const body = (await res.json()) as { error: string; message: string };
  assert.deepEqual([res.status, body.error], [403, "internal_audience_required"]);
  assert.ok(body.message.includes(`this run ${mismatch}, so it has none`), body.message);
});
