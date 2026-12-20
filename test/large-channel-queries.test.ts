import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { buildAppWithSandboxes, channel, signedConfig } from "./support/orchestrator-app.ts";

const PER_MEMBER_TABLES = ["soul_configs", "command_policies", "egress_policies", "user_links", "INTO users"];

async function perMemberQueries(size: number): Promise<number> {
  const { app } = buildAppWithSandboxes(signedConfig());
  const turn = async (thread: string, audience: { externalId: string }[]) => {
    const conversation = { kind: "channel" as const, threadRef: `ch:C${size}:${thread}`, channelRef: `C${size}` };
    const result = await app.turn(
      channel("!run echo hi", { conversation: { ...conversation, audience, publishMembers: audience } }),
    );
    assert.equal(result.status, "ok");
  };
  const speaker = { externalId: "U1" };
  await turn("speaker", [speaker]);
  const members = [speaker, ...Array.from({ length: size - 1 }, (_, i) => ({ externalId: `U${size}-${i}` }))];
  let count = 0;
  const query = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: Parameters<typeof query>) {
    const text = typeof args[0] === "string" ? args[0] : ((args[0] as { text?: string }).text ?? "");
    if (PER_MEMBER_TABLES.some((table) => text.includes(table))) count++;
    return query.apply(this, args);
  } as typeof query;
  try {
    await turn("first", members);
    await turn("again", members);
  } finally {
    pg.Client.prototype.query = query;
  }
  return count;
}

test("a channel turn reads policies and records new members with the same queries for 30 members or 300", async () => {
  assert.equal(await perMemberQueries(300), await perMemberQueries(30));
});
