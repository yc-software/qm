import "./support/auto-fake-sprites.ts";

import { mock, test } from "node:test";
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
import { testCore } from "./support/build-app.ts";

const refs = (sessions: Session[]) => sessions.map((s) => s.threadRef);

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
    mock.timers.enable({ apis: ["Date"], now: Date.now() - 3_600_000 });
    const failedLately = await session("subagent:root:old", root);
    mock.timers.reset();
    const all: Session[] = [];
    const live = new Set<Session>();
    for (let i = 0; i < children; i++) {
      const chain = all.slice(i - (i % 3));
      const child = await session(`subagent:root:${i}`, chain.at(-1) ?? root);
      all.push(child);
      if (i % busyEvery === 0) await busy(child);
      const request = {
        surface: "web",
        actor: { externalId: "U1" },
        conversation: { kind: "dm" as const, threadRef: child.threadRef },
        text: "",
      };
      if (i === 2) await built.approvals.put("asking", { sessionId: child.id, command: "echo", request });
      if (i % busyEvery === 0 || i === 2) for (const s of [...chain, child]) live.add(s);
    }
    for (let t = 0; t < busyTrees; t++) {
      let leaf = await session(`web:U1:other${t}`);
      for (let d = 0; d < 3; d++) leaf = await session(`subagent:other${t}:${d}`, leaf);
      await busy(leaf);
    }
    const failure = { kind: "Error", errorCode: "turn_failure", text: "x" } as const;
    await built.sessions.append({ sessionId: failedLately.id }, failure);
    const leastRecentFirst = [...all.filter((s) => !live.has(s)), failedLately];
    const cut = Math.max(0, children + 1 - Math.max(500, live.size));
    const sharedWith = leastRecentFirst.slice(0, 1);
    for (const s of [root, ...sharedWith]) await built.sessions.addParticipant(s.id, "U2", s.threadRef);
    const list = async (viewer: string) => {
      const res = await fetch(`${base}/v1/sessions/${root.id}/children?principalId=${viewer}`);
      const body = (await res.json()) as { sessions: Session[]; hasMore: boolean };
      return { rows: new Map(body.sessions.map((s) => [s.threadRef, s])), hasMore: body.hasMore };
    };
    await list("U1");
    let count = 0;
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: Parameters<typeof query>) {
      count++;
      return query.apply(this, args);
    } as typeof query;
    try {
      const { rows, hasMore } = await list("U1");
      const absent = [...all, failedLately].filter((s) => !rows.has(s.threadRef));
      assert.deepEqual(refs(absent), refs(leastRecentFirst.slice(0, cut)));
      assert.equal(rows.get(failedLately.threadRef)?.lastTurnFailed, cut < leastRecentFirst.length || undefined);
      assert.equal(rows.get(all[2]!.threadRef)?.approvals?.pending, 1);
      assert.equal(hasMore, cut > 0);
    } finally {
      pg.Client.prototype.query = query;
    }
    const other = await list("U2");
    assert.deepEqual([[...other.rows.keys()], other.hasMore], [refs(sharedWith), false]);
    return count;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await built.runtime.stop();
  }
}

test("listing a root's children returns every working or asking one with its ancestors, then the most recently active, at the same number of queries for 3 children or 600, however busy the org is", async () => {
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
