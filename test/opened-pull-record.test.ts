import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { CapabilityClaims } from "../src/auth/capability-token.ts";
import { openPull } from "../src/auto-pilot/opened-pull.ts";
import { openedKey } from "../src/auto-pilot/merge-questions.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { scopeId } from "../src/types.ts";
import { buildApp, signedConfig } from "./support/orchestrator-app.ts";
import { testTenant } from "./support/test-tenant.ts";

test("each pull request QM opens is recorded with the request that asked for it", async () => {
  const config = signedConfig();
  const built = buildApp(config);
  const db = createPgPool(config.databaseUrl!).forTenant(testTenant);
  const sha = "c".repeat(40);
  const person = (id: string) => ({ id, type: "internal" as const });
  const queue = async (extra: object = {}, sessionId: string = randomUUID()) => {
    const conversation = { kind: "dm" as const, threadRef: sessionId, audience: [person("U1")] };
    const request = {
      actor: person("U1"),
      surface: "web",
      origin: { kind: "human" as const },
      conversation,
      text: "Go",
    };
    return (await built.runs.enqueue({ sessionId, request: { ...request, ...extra } })).run;
  };
  let number = 0;
  const open = async (
    extra: object = {},
    { gitlab = false, ended = false, status = 201, lost = false, again = false } = {},
  ) => {
    if (!again) number++;
    const run = await queue(extra);
    const runLeaseToken = (await built.runs.claimById(run.id, "test", 60_000))!.leaseToken!;
    if (ended) await built.runs.complete(run.id, runLeaseToken, { status: "ok", reply: "done" });
    const claims = {
      actorId: run.request.actor.id,
      scopeId: scopeId("personal", "U1"),
      autoPilot: true,
      personAuthority: true,
      threadRef: run.sessionId,
      runId: run.id,
      runLeaseToken,
      ...(run.request.origin.kind === "human" ? { chatReplyRunId: run.id } : {}),
    } as CapabilityClaims;
    const url = gitlab
      ? "https://gitlab.com/api/v4/projects/g%2Fr/merge_requests"
      : "https://api.github.com/repos/o/r/pulls";
    const branch = `b${number}`;
    const sent = { method: "POST", url, body: JSON.stringify({ [gitlab ? "source_branch" : "head"]: branch }) };
    const repo = { full_name: "O/R" };
    const answer = gitlab
      ? {
          iid: number,
          sha,
          state: "opened",
          draft: false,
          target_branch: "main",
          source_project_id: 4,
          target_project_id: 3,
          references: { full: `g/r!${number}` },
        }
      : { number, state: "open", draft: true, base: { repo }, head: { repo, sha } };
    const opening = await openPull(testTenant, built, claims, sent);
    const body = JSON.stringify(answer);
    const answered = await opening?.answered(status, { status: 200, json: { status, body, truncated: lost } });
    const target = gitlab
      ? { host: "gitlab.com" as const, owner: "g", repo: "r", number }
      : { host: "github.com" as const, owner: "o", repo: "r", number };
    const [recorded] = await db.q("SELECT json FROM idempotency WHERE tenant_id = $1 AND id = $2", [
      testTenant.id,
      openedKey(target),
    ]);
    const rows = await db.q("SELECT id FROM idempotency WHERE tenant_id = $1 AND id LIKE 'chat-pr-opening:%'", [
      testTenant.id,
    ]);
    const { replyRunId: by } = (recorded?.json ?? {}) as { replyRunId?: string };
    return { run, by, answered, unlinked: rows.some(({ id }) => String(id).includes(branch)) };
  };

  const asked = await open();
  assert.equal(asked.by, asked.run.id, "a draft counts too");
  assert.equal(asked.unlinked, false);
  const forked = await open({}, { gitlab: true });
  assert.equal(forked.by, forked.run.id, "so does a GitLab merge request from a fork");
  const late = await open({}, { ended: true });
  assert.equal(late.by, late.run.id, "one opened by a command that outlived its turn is recorded");

  const request = await queue();
  const automation = { origin: { kind: "automation" as const } };
  const woken = await open({ ...automation, continuesRunId: request.id });
  assert.equal(woken.by, request.id, "background work is traced to its request");
  const other = await queue();
  const both = await open({ ...automation, continuesRunId: request.id, delegatingRunId: other.id });
  assert.equal(both.answered, "ambiguous", "two possible requests are not guessed between");
  const repeated = await open({}, { again: true });
  assert.equal(repeated.answered, "ambiguous", "a pull request already on record is not claimed twice");
  const stranger = await open({ ...automation, actor: person("U2"), continuesRunId: request.id });
  assert.equal(stranger.by, undefined, "someone else's work elsewhere borrows no request");

  const refused = await open({}, { status: 422 });
  assert.deepEqual([refused.by, refused.unlinked], [undefined, false], "a refused create leaves nothing behind");
  const lost = await open({}, { lost: true });
  assert.deepEqual(
    [lost.by, lost.answered, lost.unlinked],
    [undefined, "unrecorded", true],
    "a create with no readable answer stays on record",
  );
});
