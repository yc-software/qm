import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { createInsecureTestServer } from "../src/api/server.ts";
import { buildApp } from "../src/wiring.ts";
import type { Principal, Session } from "../src/types.ts";
import { testConfig } from "./support/test-config.ts";
import { personalScope } from "../src/types.ts";
import { cronIdOf } from "../src/sessions/session-store.ts";
import { fullAutonomyTurn } from "../src/auto-pilot/full-autonomy.ts";
import { testCore } from "./support/build-app.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

const refs = (sessions: Session[]) => sessions.map((s) => s.threadRef);

async function queriesOf(run: () => Promise<void>): Promise<number> {
  let count = 0;
  const query = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: Parameters<typeof query>) {
    count++;
    return query.apply(this, args);
  } as typeof query;
  try {
    await run();
  } finally {
    pg.Client.prototype.query = query;
  }
  return count;
}

async function childrenQueries(children: number, busyTrees: number, busyEvery = 5): Promise<number> {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "children-")), seedSkills: false }));
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const principal: Principal = { id: "internal:U1", type: "internal" };
  const session = async (threadRef: string, parent?: Session) => {
    const s = await built.sessions.getOrCreateByThread(threadRef, "dm", personalScope("U1"), undefined, "web");
    await built.sessions.addParticipant(s.id, "U1", threadRef);
    if (parent) await built.sessions.setParentSession(s.id, parent.id);
    return s;
  };
  const busy = (s: Session) =>
    built.runs.enqueue({
      sessionId: s.threadRef,
      request: {
        actor: principal,
        conversation: { kind: "dm", threadRef: s.threadRef, audience: [principal] },
        origin: { kind: "direct" },
        text: "working",
      },
    });
  try {
    const root = await session("web:U1:root");
    const all: Session[] = [];
    const live = new Set<Session>();
    for (let i = 0; i < children; i++) {
      const chain = i < children - 90 ? [] : all.slice(i - (i % 3));
      const child = await session(`subagent:root:${i}`, chain.at(-1) ?? root);
      all.push(child);
      if (i % busyEvery === 0) await busy(child);
      const request = {
        surface: "web",
        actor: { externalId: "U1" },
        conversation: { kind: "dm" as const, threadRef: child.threadRef },
        text: "",
      };
      if (i === children - 1) await built.approvals.put("asking", { sessionId: child.id, command: "echo", request });
      if (i % busyEvery === 0 || i === children - 1) for (const s of [...chain, child]) live.add(s);
    }
    for (let t = 0; t < busyTrees; t++) {
      let leaf = await session(`web:U1:other${t}`);
      for (let d = 0; d < 3; d++) leaf = await session(`subagent:other${t}:${d}`, leaf);
      await busy(leaf);
    }
    const list = async () => {
      const res = await fetch(`${base}/v1/sessions/${root.id}/children?principalId=U1`);
      const body = (await res.json()) as { sessions: Session[] };
      return new Map(body.sessions.map((s) => [s.threadRef, s]));
    };
    await list();
    return await queriesOf(async () => {
      const rows = await list();
      const absent = all.filter((s) => !rows.has(s.threadRef));
      assert.deepEqual(refs(absent.filter((s) => live.has(s))), []);
      assert.ok(absent.length <= Math.max(0, children - 500));
      assert.equal(rows.get(all.at(-1)!.threadRef)?.approvals?.pending, 1);
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await built.runtime.stop();
  }
}

test("listing a root's children returns every working or asking one with its ancestors past the first 500, at the same number of queries for 3 children or 600, however busy the org is", async () => {
  const large = await childrenQueries(600, 0);
  const small = await childrenQueries(3, 0);
  const busy = await childrenQueries(3, 20);
  assert.equal(large, small);
  assert.equal(busy, small);
  await childrenQueries(600, 0, 1);
});

test("a session's same-scope ancestors come back nearest first, skipping ancestors in another scope", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "ancestors-")), seedSkills: false }));
  try {
    const session = async (threadRef: string, scope: string, parent?: Session) => {
      const s = await built.sessions.getOrCreateByThread(threadRef, "dm", scope, undefined, "web");
      if (parent) await built.sessions.setParentSession(s.id, parent.id);
      return s;
    };
    const root = await session("web:U1:root", personalScope("U1"));
    const elsewhere = await session("subagent:root:1", "channel:C1", root);
    const mid = await session("subagent:root:2", personalScope("U1"), elsewhere);
    const leaf = await session("subagent:root:3", personalScope("U1"), mid);
    const ancestors = await built.sessions.sameScopeAncestors([leaf.threadRef, "web:U1:missing"]);
    assert.deepEqual(
      ancestors.map((a) => a.threadRef),
      [mid.threadRef, root.threadRef],
      "nearest ancestor first",
    );
    assert.deepEqual(await built.sessions.sameScopeAncestors([root.threadRef]), []);
  } finally {
    await built.runtime.stop();
  }
});

test("full autonomy eligibility takes the same queries across 2 or 12 children or automated chats", async (t) => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "autonomy-")), seedSkills: false }));
  try {
    const own = personalScope("U1");
    const under = async (rootRef: string, leaf: string) => {
      let session = await built.sessions.getOrCreateByThread(rootRef, "dm", own, undefined, "web");
      for (const ref of [`subagent:${leaf}:1`, `subagent:${leaf}:2`]) {
        const child = await built.sessions.getOrCreateByThread(ref, "dm", own, undefined, "web");
        await built.sessions.setParentSession(child.id, session.id);
        session = (await built.sessions.get(child.id))!;
      }
      return session;
    };
    const schedule = async (action: string, fullAutonomy?: true) => {
      const cron = await built.crons.create({
        owner: "U1",
        ownerScopeId: own,
        createdBy: "U1",
        schedule: { everyMs: 3_600_000 },
        action,
        ...(fullAutonomy ? { fullAutonomy } : {}),
      });
      return `cron:${cron.id}:fire:1`;
    };
    const eligible = (chain: Session[]) =>
      fullAutonomyTurn(
        tenant,
        {
          personAuthority: true,
          automated: true,
          readOnly: false,
          posture: "auto",
          actorId: "U1",
          session: chain[0]!,
          startedBy: chain.slice(1),
        },
        built,
      );
    const queries = (chain: Session[]) => queriesOf(async () => assert.equal(await eligible(chain), true));
    const wake = async (session: Session) =>
      (
        await built.runs.enqueue({
          sessionId: session.threadRef,
          request: {
            surface: "web",
            actor: { id: "U1", type: "internal" },
            conversation: { kind: "dm", threadRef: session.threadRef, audience: [] },
            origin: { kind: "automation" },
            text: "continue",
          },
        })
      ).run;
    const shared = await schedule("shared", true);
    const distinct: Session[] = [];
    const repeated: Session[] = [];
    for (let i = 0; i < 12; i++) {
      distinct.push(await under(await schedule(`check ${i}`, true), `distinct${i}`));
      repeated.push(await under(shared, `shared${i}`));
    }
    assert.equal(new Set((await built.crons.list()).map(({ id }) => id)).size, 13);
    await eligible(distinct);
    const short = await queries(distinct.slice(0, 2));
    assert.ok(short > 0);
    assert.deepEqual([await queries(distinct), await queries(repeated)], [short, short]);
    assert.equal(await eligible([...distinct, await under(await schedule("unmarked"), "unmarked")]), false);
    const fire = await built.sessions.getOrCreateByThread(shared, "dm", own, undefined, "web");
    let sender = fire;
    const counts: number[] = [];
    for (let depth = 1; depth <= 12; depth++) {
      const source = await wake(sender);
      const chat = await built.sessions.getOrCreateByThread(`web:U1:${depth}`, "dm", own, undefined, "web");
      await built.runs.enqueue({
        sessionId: chat.threadRef,
        request: {
          ...source.request,
          conversation: { ...source.request.conversation, threadRef: chat.threadRef },
          sessionSenderId: sender.id,
          delegatingRunId: source.id,
        },
      });
      if (depth === 2 || depth === 12) counts.push(await queries([chat]));
      sender = chat;
    }
    t.diagnostic(`Queries across 2 and 12 automated chats: ${counts.join(", ")}`);
    assert.equal(counts[0], counts[1]);
    for (const restricted of [true, false]) {
      const origin = { kind: "automation" as const, ...(restricted ? { requireCronApprovals: true as const } : {}) };
      const conversation = { kind: "dm" as const, threadRef: shared, audience: [] };
      await built.sessions.setSpawnMeta(fire.id, {
        surface: "cron",
        actor: { id: "U1", type: "internal" },
        conversation,
        origin,
      });
      assert.equal(await eligible([sender]), !restricted);
    }
    const id = cronIdOf(shared);
    assert.ok(id);
    await built.crons.delete(id);
    assert.equal(await eligible([sender]), false);
  } finally {
    await built.runtime.stop();
  }
});
