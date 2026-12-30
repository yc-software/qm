import { fakeRes } from "./support/route-response.ts";
import { clearedReview, githubPull } from "./support/reviewed-pull.ts";
import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { installPrincipalLinks } from "../src/directory/person.ts";
import { chatBefore, unverifiedSender } from "../src/auto-pilot/merge-chat.ts";
import type { Run } from "../src/runs/run-store.ts";
import { readApprovalPolicy } from "../src/auto-pilot/approval-policy.ts";
import pg from "pg";
import { brokerChatRun } from "../src/auto-pilot/broker-chat-run.ts";
import { PARENT_INTERRUPT, USER_STOP } from "../src/sessions/session-syscalls.ts";
import assert from "node:assert/strict";
import { Readable, PassThrough } from "node:stream";
import { finished } from "node:stream/promises";
import { buildApp, signedConfig } from "./support/orchestrator-app.ts";
import { selectDefaultSandbox } from "./support/default-sandbox.ts";
import { TEST_CAPABILITY_SECRET } from "./support/test-config.ts";
import { testCore } from "./support/build-app.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { testMap, testPgPool } from "./support/test-database.ts";
import { deliverSubagentMail, wakeOwnParent } from "../src/sessions/subagent-mail.ts";
import { createSessionMailbox, type SessionMessage } from "../src/sessions/session-mailbox.ts";
import { createMergeQuestionStore, mergeClaimKey, openedKey } from "../src/auto-pilot/merge-questions.ts";
import { ReviewTooLarge } from "../src/auto-pilot/service.ts";
import { testTenant } from "./support/test-tenant.ts";
import { credentialHandle } from "../src/credentials/keychain.ts";
import { verifyCapabilityToken, type CapabilityClaims } from "../src/auth/capability-token.ts";
import { brokerGitHttp } from "../src/api/git-http-broker.ts";
import type { ApiCtx, BaseCtx } from "../src/api/routes/route.ts";
import { orgScope } from "../src/config.ts";
import { createControlService } from "../src/api/control-service.ts";
import { credentialRoutes } from "../src/api/routes/credentials.ts";
import { withoutGitHubTokens } from "../src/core/orchestrator/credential-catalog.ts";
import { personalCredentialId } from "../src/credentials/personal-git.ts";
import type { ServerDeps } from "../src/api/deps.ts";
import { newApprovalRecord } from "../src/core/orchestrator/approvals.ts";
import { scopeId, type TurnRequest } from "../src/types.ts";
import type { BrokerFetch, BrokerRequest } from "../src/api/credential-broker.ts";

const actor = { externalId: "U1" };

async function setup() {
  const config = signedConfig();
  const built = buildApp(config);
  const db = createPgPool(config.databaseUrl!).forTenant(testTenant);
  await selectDefaultSandbox(built, "U1", scopeId("personal", "U1"));
  const github = await built.keychain!.save({
    ownerId: "U1",
    service: "github",
    secret: "ghp-owner-token",
    envKey: "GITHUB_TOKEN",
  });
  const openai = await built.keychain!.save({ ownerId: "U1", service: "openai", secret: "sk-owner" });
  const seen: Array<Record<string, string>> = [];
  const run = built.sandbox.run.bind(built.sandbox);
  built.sandbox.run = (handle, command, opts) => {
    if (command === "echo git") seen.push({ ...handle.env });
    return run(handle, command, opts);
  };
  const execute = async (handle: string, surface = "test") => {
    seen.length = 0;
    const res = await built.app.turn({
      surface,
      ...(surface === "web" ? { origin: { kind: "human" } } : {}),
      actor,
      conversation: { kind: "dm", threadRef: "dm:U1:git" },
      text: `!execute ${JSON.stringify({ command: "echo git", credentials: [handle] })}`,
    } as TurnRequest);
    assert.equal(res.status, "ok", res.reason);
    assert.equal(seen.length, 1);
    return seen[0]!;
  };
  return { built, db, github: credentialHandle(github), openai: credentialHandle(openai), execute, seen };
}

async function call(path: string, claims: CapabilityClaims, deps: ServerDeps) {
  const url = new URL(path, "http://core.test");
  const req = Object.assign(Readable.from([]), { headers: { "git-protocol": "version=2" } });
  const res = Object.assign(new PassThrough(), { getHeader: () => undefined, statusCode: 0 });
  Object.assign(res, { writeHead: (status: number) => Object.assign(res, { statusCode: status }) });
  const chunks: Buffer[] = [];
  res.on("data", (chunk: Buffer) => chunks.push(chunk));
  await brokerGitHttp({
    req,
    res,
    deps,
    tenant: testTenant,
    url,
    pathname: url.pathname,
    method: "GET",
    capability: claims,
  } as unknown as BaseCtx);
  await finished(res);
  return { status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") };
}

async function mergeSession() {
  const built = buildApp(signedConfig());
  const threadRef = randomUUID();
  const scope = scopeId("personal", "U1");
  const { id: sessionId } = await built.sessions.getOrCreateByThread(threadRef, "dm", scope, undefined, "web");
  return { built, sessionId, threadRef };
}

test("a trusted worker's reviewed PR read grounds one explicit approval after handback", async () => {
  const { built, github } = await setup();
  const actor = { id: "U1", type: "internal" as const },
    scope = scopeId("personal", actor.id);
  const sha = "c".repeat(40),
    from = "a".repeat(40),
    url = "https://api.github.com/repos/o/r/pulls/7";
  const pull = {
    url,
    number: 7,
    state: "open",
    draft: false,
    head: { sha },
    base: { sha: from, repo: { full_name: "o/r" } },
  };
  const verified = githubPull(sha, from);
  const review = (await clearedReview(sha, from).get(sha))!;
  const writes: unknown[] = [];
  let reads = 0;
  const brokerFetch: BrokerFetch = async (path, init) => {
    if (init.method === "PUT") {
      writes.push([path, JSON.parse(init.body!)]);
      return { status: 200, text: async () => '{"merged":true}' };
    }
    if (path === url) return { status: 200, text: async () => JSON.stringify(pull) };
    assert.equal(path, "https://api.github.com/graphql");
    reads++;
    return { status: 200, text: async () => JSON.stringify(verified) };
  };
  let reconsidered = false;
  const autoPilotAsk = async (_: string, prompt: string) => {
    const consent = reconsidered || !prompt.includes('Wait for a reviewer?"],["person","Yes merge"');
    return { model: "test", answer: JSON.stringify({ consent, requests: ["o/r#7"] }) };
  };
  const auth = { actorId: actor.id, scopeId: scope, personAuthority: true, autoPilot: true, credentials: [github] };
  async function turn(
    threadRef: string,
    text: string,
    extra?: { sessionSenderId: string; delegatingRunId: string; readOnly?: boolean },
  ) {
    const { sessions, runs } = built;
    const session = await sessions.getOrCreateByThread(threadRef, "dm", scope, undefined, "web");
    const conversation = { kind: "dm" as const, threadRef, audience: [actor] };
    const { run } = await runs.enqueue({
      sessionId: threadRef,
      request: { actor, surface: "web", origin: { kind: "human" }, conversation, text, ...extra },
    });
    const lease = (await runs.claimById(run.id, "test", 60000))!.leaseToken!;
    const ref = { sessionId: session.id, turnId: run.id };
    const item = await sessions.append(ref, { kind: "UserMessage", text, body: { speakerId: actor.id } });
    await runs.noteTurnUserSeq(run.id, item.seq);
    const call = async (body: BrokerRequest, chatReplyRunId = run.id) => {
      const { res, out } = fakeRes();
      const exp = Date.now() + 60000;
      const capability = { ...auth, threadRef, runId: run.id, runLeaseToken: lease, chatReplyRunId, exp };
      await credentialRoutes[0]!.handle({
        tenant: testTenant,
        body: { credential: github, ...body },
        capability,
        res,
        req: {},
        app: built.app,
        deps: { ...built, brokerFetch, autoPilotAsk },
      } as unknown as ApiCtx);
      return out;
    };
    return { ref, call, finish: () => runs.complete(run.id, lease, { status: "ok", reply: "done" }) };
  }
  for (const mode of ["readonly", "stale", "base", "untiered", "needs-human", "withdrawn"]) {
    const thread = randomUUID(),
      parent = await turn(thread, "Check the PR");
    const delegatingRunId = parent.ref.turnId,
      readOnly = mode === "readonly";
    const worker = await turn(`agent:main:subagent:${randomUUID()}`, "Check", {
      sessionSenderId: parent.ref.sessionId,
      delegatingRunId,
      readOnly,
    });
    await built.sessions.setParentSession(worker.ref.sessionId, parent.ref.sessionId);
    const { tier, ...accepted } = review;
    await built.autoPilotReviews!.put(
      sha,
      mode === "untiered" ? accepted : { ...accepted, tier: { ...tier!, decision: "needs-human" } },
    );
    pull.head.sha = mode === "stale" ? from : sha;
    pull.base.sha = mode === "base" ? sha : from;
    const before = reads;
    const result = await worker.call({ method: "GET", url }, delegatingRunId);
    assert.equal((result.body as { body: string }).body, JSON.stringify(pull));
    if (readOnly) assert.equal(reads, before);
    await worker.finish();
    await parent.finish();
    const post = await turn(thread, "Worker finished", { sessionSenderId: worker.ref.sessionId, delegatingRunId });
    await built.sessions.append(post.ref, {
      kind: "AgentMessage",
      text: "[PR 7](https://github.com/o/r/pull/7) is ready for your merge approval.",
      body: {},
    });
    await post.finish();
    const reply = await turn(thread, "Yes merge");
    const put = { method: "PUT", url: `${url}/merge`, body: JSON.stringify({ sha }) };
    const held = readOnly || mode === "stale" || mode === "base";
    if (mode === "needs-human" || mode === "withdrawn") {
      const child = await turn(`agent:main:subagent:${randomUUID()}`, "Merge", {
        sessionSenderId: reply.ref.sessionId,
        delegatingRunId: reply.ref.turnId,
      });
      await built.sessions.setParentSession(child.ref.sessionId, reply.ref.sessionId);
      await reply.finish();
      const merge = async () => (await child.call(put, reply.ref.turnId)).status;
      const progress = await turn(thread, "How is it going?");
      assert.equal(await merge(), 403, "an unanswered message holds the merge");
      await built.sessions.append(progress.ref, { kind: "AgentMessage", text: "Wait for a reviewer?", body: {} });
      await progress.finish();
      if (mode === "withdrawn") {
        await (await turn(thread, "Yes merge")).finish();
        assert.equal(await merge(), 409, "the same words can answer a new question");
        reconsidered = true;
        const { status, body } = await child.call(put, reply.ref.turnId);
        assert.equal(status, 409, "a withdrawn approval stays withdrawn");
        assert.match(JSON.stringify(body), /may have withdrawn or changed this approval/);
      } else assert.equal(await merge(), 200, "an unrelated message keeps the approval");
      assert.equal(writes.splice(0).length, mode === "withdrawn" ? 0 : 1);
      continue;
    }
    assert.equal((await reply.call(put)).status, held ? 403 : 200, mode);
    if (!held) assert.equal((await reply.call(put)).status, 409);
    assert.deepEqual(writes.splice(0), held ? [] : [[put.url, { sha }]]);
    await reply.finish();
  }
});

test("a live personal PR creation arms one bounded watch only for the author's reviewed head", async (t) => {
  const { built, github, execute } = await setup();
  await execute(github, "web");
  const who = { id: "U1", type: "internal" as const };
  const threadRef = "dm:U1:git",
    scope = scopeId("personal", who.id),
    sha = "b".repeat(40);
  const { run } = await built.runs.enqueue({
    sessionId: threadRef,
    request: {
      actor: who,
      surface: "web",
      origin: { kind: "human" },
      conversation: { kind: "dm", threadRef, audience: [who] },
      text: "Deliver the change",
    },
  });
  const live = await built.runs.claimById(run.id, "worker", 60000);
  assert.ok(live?.leaseToken);
  const session = await built.sessions.getByThread(threadRef);
  assert.ok(session);
  const item = await built.sessions.append(
    { sessionId: session.id, turnId: run.id },
    { kind: "UserMessage", text: run.request.text, body: { speakerId: who.id } },
  );
  await built.runs.noteTurnUserSeq(run.id, item.seq);
  const capability: CapabilityClaims = {
    memory: { read: [scope, orgScope()] },
    actorId: who.id,
    scopeId: scope,
    audienceScopeId: scope,
    internalAudience: true,
    personAuthority: true,
    autoPilot: true,
    credentials: [github],
    threadRef,
    runId: run.id,
    chatReplyRunId: run.id,
    runLeaseToken: live.leaseToken,
    exp: Date.now() + 60000,
  };
  const repo = { full_name: "Acme/Repo" };
  const pull = { state: "open", draft: false, number: 42, base: { repo }, head: { repo, sha } };
  const body = { method: "POST", url: "https://api.github.com/repos/acme/repo/pulls", credential: github };
  let answer = "stop";
  let steer = false;
  let client = new AbortController();
  let calls = 0;
  let classified: unknown;
  const send = async (extra = {}, claims = {}, status = 201) => {
    const text = JSON.stringify({ ...pull, ...extra });
    let returned: { body: string; watchId?: string; watchUnavailable?: true } | undefined;
    await credentialRoutes[0]!.handle({
      tenant: testTenant,
      body,
      req: { signal: client.signal },
      capability: { ...capability, ...claims },
      app: built.app,
      deps: {
        ...built,
        control: createControlService(built.app, built.scheduler),
        autoPilotAsk:
          answer === "absent"
            ? undefined
            : async (_system: string, prompt: string) => {
                if (!prompt.startsWith("{")) return { answer: '{"consent":false}', model: "test" };
                calls++;
                classified = JSON.parse(prompt).target;
                if (answer === "offline")
                  throw new Error("private reviewer error", { cause: new Error("private nested cause") });
                if (answer === "disconnect") client.abort();
                if (steer) {
                  steer = false;
                  const request: TurnRequest = {
                    actor: { externalId: who.id },
                    conversation: { kind: "dm", threadRef, audience: [] },
                    surface: "web",
                    origin: { kind: "human" },
                    text: "Hold this PR",
                  };
                  await built.signals.send(run.id, { kind: "steer", text: request.text, ts: "hold", request });
                }
                return { answer, model: "test" };
              },
        brokerFetch: async () => ({ status, text: async () => text }),
      },
      res: { writeHead: () => {}, getHeader: () => undefined, end: (s: string) => (returned = JSON.parse(s)) },
    } as unknown as ApiCtx);
    assert.equal(returned?.body, text);
    assert.ok(!(returned.watchId && returned.watchUnavailable));
    return returned.watchId ?? returned.watchUnavailable;
  };
  const jobs = () => built.crons.ownedBy(scope);
  const review = async (by: string, revision = sha) =>
    built.autoPilotReviews!.put(revision, {
      id: revision,
      by,
      at: Date.now(),
      subject: { kind: "commit", repo: "acme/repo", base: "origin/main", from: "c".repeat(40) },
      verdict: "accept",
      findings: [],
      answer: "",
      model: "test",
    });
  await send();
  await review("other");
  assert.equal(await send(), undefined);
  await review(who.id);
  assert.equal(await send({ draft: true }), undefined);
  for (const missing of [{ draft: undefined }, { state: undefined }, { base: undefined }, { head: { sha } }])
    assert.equal(await send(missing), true);
  await send({ head: { sha, repo: { full_name: "someone/repo" } } });
  assert.equal(await send({}, { runLeaseToken: "stale" }), true);
  await send({}, { chatReplyRunId: "different" });
  await send({}, { autoPilot: undefined });
  await send({}, {}, 422);
  assert.equal(calls, 0);
  assert.equal(await send(), undefined);
  assert.equal(calls, 1);
  assert.equal((await jobs()).length, 0);
  answer = "submit";
  const ids = await Promise.all([send(), send()]);
  const watches = await jobs();
  assert.equal(watches.length, 1);
  const watch = watches[0]!;
  assert.deepEqual(ids, [watch.id, watch.id]);
  assert.equal(watch.sessionRef, threadRef);
  assert.equal(watch.watchKey, "github.com/acme/repo#42");
  assert.equal(watch.watchSubmitSha, sha);
  assert.equal(watch.nextFireAt, watch.createdAt + 600_000);
  const manual = await built.crons.create({
    ...watch,
    watchKey: "github.com/acme/repo#80",
    schedule: { firstFireAt: Date.now() + 60_000, everyMs: 600_000, until: Date.now() + 1260_000 },
  });
  assert.equal(await send({ number: 80 }), true);
  assert.deepEqual(await built.crons.get(manual.id), manual);
  await built.crons.delete(manual.id);
  assert.ok(watch.schedule.until! > watch.nextFireAt!);
  assert.ok(watch.schedule.until! <= watch.createdAt + 30 * 60_000);
  answer = "once";
  assert.equal(await send(), true);
  assert.deepEqual(await built.crons.get(watch.id), watch);
  answer = "submit";
  await built.crons.update(watch.id, { enabled: false });
  assert.equal(await send(), true);
  assert.equal((await jobs())[0]?.enabled, false);
  answer = "unknown";
  assert.equal(await send({ number: 43 }), true);
  answer = "unavailable";
  assert.equal(await send({ number: 43 }), true);
  assert.equal((await jobs()).length, 1);
  answer = "read";
  const readIds = await Promise.all([send({ number: 43 }), send({ number: 43 })]);
  const uncertain = (await jobs()).find((job) => job.watchKey === "github.com/acme/repo#43");
  assert.ok(uncertain);
  assert.equal(uncertain.watchSubmitSha, undefined);
  assert.equal(uncertain.schedule.everyMs, undefined);
  assert.equal(uncertain.watchedHeadSha, sha);
  assert.deepEqual(readIds, [uncertain.id, uncertain.id]);
  assert.equal(await send({ number: 43 }), uncertain.id);
  const otherHead = "d".repeat(40);
  await review(who.id, otherHead);
  assert.equal(await send({ number: 43, head: { sha: otherHead, repo } }), true);
  answer = "once";
  assert.equal(await send({ number: 43 }), true);
  assert.deepEqual(await built.crons.get(uncertain.id), uncertain);
  answer = "read";
  const edited = await built.crons.update(uncertain.id, { action: "Different task" });
  assert.equal(await send({ number: 43 }), true);
  assert.deepEqual(await built.crons.get(uncertain.id), edited);
  answer = "once";
  await send({ number: 44 });
  const once = (await jobs()).find((job) => job.watchKey === "github.com/acme/repo#44");
  assert.deepEqual(classified, { owner: "acme", repo: "repo", number: 44, sha });
  assert.equal(once?.watchSubmitSha, sha);
  assert.equal(once?.watchedHeadSha, undefined);
  assert.equal(once?.schedule.everyMs, undefined);
  const childRef = `agent:main:subagent:${randomUUID()}`;
  const child = await built.sessions.getOrCreateByThread(childRef, "dm", scope);
  const opened = await built.runs.enqueue({
    sessionId: childRef,
    request: {
      ...run.request,
      origin: { kind: "automation" },
      sessionSenderId: session.id,
      delegatingRunId: run.id,
      conversation: { ...run.request.conversation, threadRef: childRef },
    },
  });
  const worker = await built.runs.claimById(opened.run.id, "other-worker", 60000);
  assert.ok(worker?.leaseToken);
  const delegated = { threadRef: childRef, runId: opened.run.id, runLeaseToken: worker.leaseToken };
  answer = "monitor";
  await send({ number: 45 }, delegated);
  assert.equal((await jobs()).length, 3);
  await built.sessions.setParentSession(child.id, session.id);
  await send({ number: 45 }, delegated);
  const monitored = (await jobs()).find((job) => job.watchKey === "github.com/acme/repo#45");
  assert.equal(monitored?.sessionRef, threadRef);
  assert.equal(monitored?.watchSubmitSha, undefined);
  assert.equal(monitored?.schedule.everyMs, 600000);
  assert.ok(monitored);
  const childControl = createControlService(built.app, built.scheduler);
  const childClaims = { ...capability, ...delegated };
  const same = await childControl.getCron(monitored.id, childClaims);
  assert.ok(same.ok && same.watchHere);
  const stale = await childControl.getCron(monitored.id, { ...childClaims, runLeaseToken: "stale" });
  assert.ok(stale.ok && !stale.watchHere);
  const wrong = await childControl.getCron(monitored.id, { ...childClaims, chatReplyRunId: "other" });
  assert.ok(wrong.ok && !wrong.watchHere);
  const extraCheck = { action: "Check again", schedule: { firstFireAt: Date.now() + 600000 } };
  const unverified = await childControl.createCron(testTenant, extraCheck, { ...childClaims, chatReplyRunId: "other" });
  assert.ok(!unverified.ok && !unverified.message.includes(monitored.id));
  const collision = await childControl.createCron(testTenant, extraCheck, childClaims);
  assert.ok(!collision.ok && collision.message.includes(monitored.id));
  assert.equal(
    (await childControl.createCron(testTenant, { ...extraCheck, watchKey: "github.com/Acme/Repo#45" }, childClaims)).ok,
    false,
  );
  for (const independent of [
    { ...extraCheck, watchKey: "github.com/acme/repo#81" },
    { ...extraCheck, watchKey: monitored.watchKey, schedule: { firstFireAt: Date.now() + 3600000 } },
  ]) {
    const childJob = await childControl.createCron(testTenant, independent, childClaims);
    assert.ok(childJob.ok && childJob.cron.sessionRef === childRef);
    if (independent.watchKey !== monitored.watchKey) {
      const sibling = await built.sessions.getOrCreateByThread(`agent:main:subagent:${randomUUID()}`, "dm", scope);
      await built.sessions.setParentSession(sibling.id, session.id);
      const other = await built.crons.create({
        ...childJob.cron,
        sessionRef: sibling.threadRef,
        watchKey: "github.com/acme/repo#82",
      });
      const replay = await childControl.createCron(testTenant, independent, childClaims);
      assert.ok(replay.ok && replay.cron.id === childJob.cron.id);
      const duplicate = await childControl.createCron(
        testTenant,
        { ...extraCheck, action: "Inspect PR #81", session: false },
        childClaims,
      );
      const pending: string[] = [childJob.cron.id, monitored.id, uncertain.id, once.id];
      assert.ok(
        !duplicate.ok && pending.every((id) => duplicate.message.includes(id)) && !duplicate.message.includes(other.id),
      );
      const distinct = (distinctFromWatchIds: string[]) =>
        childControl.createCron(
          testTenant,
          { ...extraCheck, action: "Check a delivery", distinctFromWatchIds },
          childClaims,
        );
      assert.equal((await distinct(pending.slice(1))).ok, false);
      assert.equal((await distinct([...pending, other.id])).ok, false);
      const delivery = await distinct(pending);
      assert.ok(delivery.ok && delivery.cron.sessionRef === childRef && !delivery.cron.watchKey);
      await built.crons.delete(delivery.cron.id);
      await built.crons.delete(other.id);
    }
    await built.crons.delete(childJob.cron.id);
  }
  await built.crons.defer(monitored.id, monitored.createdAt + 31 * 60_000);
  assert.equal(await send({ number: 45 }, delegated), true);
  const deferred = await childControl.createCron(testTenant, extraCheck, childClaims);
  assert.ok(!deferred.ok && !deferred.message.includes(monitored.id) && deferred.message.includes(uncertain.id));
  answer = "offline";
  const warnings = t.mock.method(console, "warn", () => {});
  assert.equal(await send({ number: 47 }), true);
  const log = JSON.stringify(warnings.mock.calls.map((c) => c.arguments));
  warnings.mock.restore();
  assert.match(log, /classification: Error/);
  assert.doesNotMatch(log, /private reviewer|private nested/);
  assert.equal((await jobs()).length, 4);
  await built.sessions.appendMany(
    { sessionId: session.id, turnId: run.id },
    Array.from({ length: 101 }, () => ({ kind: "UserMessage" as const, hidden: true, text: "Tool receipt", body: {} })),
  );
  answer = "disconnect";
  assert.equal(await send({ number: 48 }), true);
  assert.ok(client.signal.aborted);
  assert.equal((await jobs()).length, 4);
  answer = "absent";
  await send({ number: 51 });
  assert.equal((await jobs()).length, 4);
  client = new AbortController();
  assert.equal(await send({ number: 49 }), true);
  await built.runs.complete(run.id, live.leaseToken, { status: "ok", reply: "Waiting" });
  const unanswered = await built.runs.enqueue({
    sessionId: threadRef,
    request: { ...run.request, actor: { id: "U2", type: "internal" }, text: "Hold this PR" },
  });
  const silent = await built.runs.claimById(unanswered.run.id, "worker", 60000);
  await built.runs.complete(unanswered.run.id, silent!.leaseToken!, { status: "silent" });
  await built.runs.complete(opened.run.id, worker.leaseToken, { status: "silent" });
  await built.sessions.setSpawnMeta(child.id, { ...run.request, surface: "web" });
  const { run: next } = await built.runs.enqueue({ sessionId: childRef, request: opened.run.request });
  const lease = (await built.runs.claimById(next.id, "worker", 60000))!.leaseToken!;
  const mail = { ...built, mailbox: createSessionMailbox(testMap<SessionMessage>()), maxAttempts: 3 };
  answer = "submit";
  let resumed = {};
  for (const finished of [false, true]) {
    if (finished) await built.runs.complete(next.id, lease, { status: "ok", reply: "Pushed" });
    if (finished) await deliverSubagentMail(mail, (await built.runs.get(next.id))!);
    else await wakeOwnParent(mail, child.id, session, { ...next.request, runId: next.id }, { id: "n", text: "Hi" });
    const wake = (await built.runs.claimById((await built.runs.inFlightForThread(threadRef))[0]!.id, "parent", 60000))!;
    resumed = { runId: wake.id, runLeaseToken: wake.leaseToken };
    assert.equal(await brokerChatRun(built, wake, run.id), undefined);
    assert.equal(await send({ number: 50 }, { ...resumed, chatReplyRunId: opened.run.id }), true);
    const id = await send({ number: finished ? 50 : 53 }, resumed);
    assert.equal((await jobs()).find((job) => job.id === id)?.watchSubmitSha, sha);
    if (!finished) await built.runs.complete(wake.id, wake.leaseToken!, { status: "ok", reply: "Opened" });
  }
  const before = calls;
  steer = true;
  await send({ number: 46 }, resumed);
  assert.equal(calls, before + 1);
  await built.signals.send(run.id, { kind: "abort", reason: USER_STOP });
  assert.equal(await send({ number: 51 }, resumed), undefined);
  await built.sessions.setParentSession(child.id, null);
  assert.equal(await send({ number: 52 }, resumed), true);
  assert.equal((await jobs()).length, 6);
  await built.sessions.setParentSession(child.id, session.id);
  const { runId, runLeaseToken } = resumed as { runId: string; runLeaseToken: string };
  await built.runs.complete(runId, runLeaseToken, { status: "ok", reply: "Opened" });
  const { run: again } = await built.runs.enqueue({ sessionId: threadRef, request: run.request });
  await built.runs.claimById(again.id, "worker", 60000);
  const said = { kind: "UserMessage" as const, text: run.request.text, body: { speakerId: who.id } };
  const { seq } = await built.sessions.append({ sessionId: session.id, turnId: again.id }, said);
  await built.runs.noteTurnUserSeq(again.id, seq);
  const request = { ...opened.run.request, delegatingRunId: again.id };
  const { run: last } = await built.runs.enqueue({ sessionId: childRef, request });
  const lastLease = (await built.runs.claimById(last.id, "worker", 60000))!.leaseToken!;
  const stopped = { threadRef: childRef, runId: last.id, runLeaseToken: lastLease, chatReplyRunId: again.id };
  assert.equal(typeof (await send({ number: 76 }, stopped)), "string", "an earlier Stop does not reach a new request");
  await built.signals.send(last.id, { kind: "abort", reason: USER_STOP });
  assert.equal(await send({ number: 77 }, stopped), undefined);
  assert.equal((await jobs()).length, 7);
  const channelRef = "ch:C1:git";
  const conversation = { kind: "channel" as const, threadRef: channelRef, audience: [who] };
  const asked = { ...run.request, conversation, text: "Open it" };
  const { id: room } = await built.sessions.getOrCreateByThread(channelRef, "channel", scope);
  await built.sessions.addParticipants([room], [who.id]);
  const { id: asking } = (await built.runs.enqueue({ sessionId: channelRef, request: asked })).run;
  const { leaseToken } = (await built.runs.claimById(asking, "worker", 60000))!;
  const typed = { kind: "UserMessage" as const, text: "Open it", body: { speakerId: who.id } };
  await built.runs.noteTurnUserSeq(
    asking,
    (await built.sessions.append({ sessionId: room, turnId: asking }, typed)).seq,
  );
  const there = { threadRef: channelRef, runId: asking, chatReplyRunId: asking, runLeaseToken: leaseToken! };
  assert.equal(typeof (await send({ number: 61 }, there)), "string");
  const remark = { ...asked, actor: { externalId: "U2" } } as never;
  await built.signals.send(asking, { kind: "steer", text: "Open it", ts: "remark", request: remark });
  assert.equal(await send({ number: 60 }, there), true);
});

test("an up-front merge request covers the PR it opened, from a wake or its watch, until a later message or Stop", async (t) => {
  const { built, db, github } = await setup();
  const actor = { id: "U1", type: "internal" as const },
    scope = scopeId("personal", actor.id),
    sha = "c".repeat(40),
    from = "a".repeat(40);
  const review = (await clearedReview(sha, from).get(sha))!;
  let within: unknown = true;
  let readable = true;
  let queued = false;
  let judged = 0;
  let reviewing: (() => Promise<unknown>) | undefined;
  let enrolled: unknown;
  let drafted = false;
  let claiming: (() => Promise<unknown>) | undefined;
  let lost = false;
  let createdAt = 0;
  const queries = t.mock.method(pg.Client.prototype, "query");
  const questions = built.mergeQuestions!;
  const claim: typeof questions.claim = async (...evidence) => {
    await claiming?.();
    return questions.claim(...evidence);
  };
  const link: typeof questions.link = async (tenant, key, target, source) => {
    if (lost && "attempt" in source) throw new Error("write failed");
    return questions.link(tenant, key, target, source);
  };
  let rival: number | undefined;
  let noting: string[] = [];
  let aged: string | undefined;
  let noted = true;
  const { getItems } = built.sessions;
  t.mock.method(built.sessions, "getItems", async (...read: Parameters<typeof getItems>) =>
    (await getItems(...read)).map((item) =>
      item.turnId === aged ? { ...item, createdAt: item.createdAt - 8 * 24 * 60 * 60_000 } : item,
    ),
  );
  let writes = 0;
  let number = 0;
  const upstream: BrokerFetch = async (url, init) => {
    if (init.method === "PUT") writes++;
    if (init.method === "POST" && url.endsWith("/pulls")) {
      const repo = { full_name: "o/r" };
      const pull = { number, state: "open", draft: drafted, base: { repo }, head: { repo, sha } };
      return { status: 201, text: async () => JSON.stringify(pull) };
    }
    if (String(init.body).includes("enqueuePullRequest(")) {
      writes++;
      const data = { enqueuePullRequest: { mergeQueueEntry: { id: "entry" } } };
      return { status: 200, text: async () => JSON.stringify({ data }) };
    }
    const files = [{ filename: "a.ts", status: "added", patch: "+1" }];
    const compared = { merge_base_commit: { sha: from }, files };
    const pull = githubPull(sha, from, queued);
    Object.assign(pull.data.repository.pullRequest, {
      createdAt: new Date(createdAt || Date.now()),
      headRefName: `b${number}`,
      headRepositoryOwner: { login: "O" },
      headRef: {
        associatedPullRequests: {
          nodes: [number, ...(rival ? [rival] : [])].map((pull) => ({
            number: pull,
            createdAt: new Date(createdAt || Date.now()),
            repository: { nameWithOwner: "O/r" },
          })),
          pageInfo: { hasPreviousPage: false },
        },
      },
    });
    return { status: 200, text: async () => JSON.stringify(url.endsWith("/graphql") ? pull : compared) };
  };
  const ask = async (_: string, prompt: string) => {
    judged++;
    if (!readable) return { model: "test", answer: "unclear" };
    if (prompt.startsWith("<selected>")) {
      const lines: [number, string, string][] = JSON.parse(prompt.split("\n").at(-2)!);
      if (lines.length > 150) throw new ReviewTooLarge();
      noting.push(...lines.map(([, , said]) => said));
      const found = lines.filter(([, , said]) => said.includes("merge it")).map(([seq]) => seq);
      return { model: "test", answer: noted ? JSON.stringify({ noted: found }) : "unclear" };
    }
    let answer: object = { consent: prompt.includes("merge it when green"), requests: [`o/r#${number}`] };
    if (prompt.includes("maybe merge")) answer = { consent: "ask" };
    if (prompt.includes("<revisions>")) await reviewing?.();
    if (prompt.includes("<revisions>")) answer = { routine: within, reason: "adds billing" };
    else if (prompt.includes("<pending>")) answer = { consent: !prompt.includes("hold off"), reason: "asked to hold" };
    if (prompt.startsWith("{")) enrolled = JSON.parse(prompt).mergeRequested;
    return { model: "test", answer: prompt.startsWith("{") ? "submit" : JSON.stringify(answer) };
  };
  async function kickoff(text: string, tier: "low-risk" | "needs-human" = "needs-human", ...earlier: string[]) {
    number++;
    const audience = { audienceScopeId: scope, internalAudience: true };
    const claims = { actorId: actor.id, scopeId: scope, personAuthority: true, autoPilot: true, ...audience };
    const memory = { read: [scope, orgScope()] };
    const { revision } = await readApprovalPolicy(
      testTenant,
      "o/r",
      claims as never,
      built.memory,
      built.config,
      memory,
    );
    const judged = { ...review, approvalRevision: revision, tier: { ...review.tier!, decision: tier } };
    await built.autoPilotReviews!.put(sha, judged);
    const threadRef = randomUUID();
    const session = await built.sessions.getOrCreateByThread(threadRef, "dm", scope, undefined, "web");
    await built.sessions.addParticipant(session.id, actor.id);
    const act = (run: Run, lease: string, inThread: string) => {
      const call = async (body: object, chatReplyRunId?: string) => {
        const { res, out } = fakeRes();
        const capability = {
          ...claims,
          chatReplyRunId,
          memory,
          credentials: [github],
          threadRef: inThread,
          runId: run.id,
          runLeaseToken: lease,
        };
        await credentialRoutes[0]!.handle({
          tenant: testTenant,
          body: { credential: github, ...body },
          capability: { ...capability, exp: Date.now() + 60000 },
          res,
          req: {},
          app: built.app,
          deps: {
            ...built,
            mergeQuestions: { ...questions, claim, link },
            brokerFetch: upstream,
            autoPilotAsk: ask,
            control: createControlService(built.app, built.scheduler),
          },
        } as unknown as ApiCtx);
        return out;
      };
      return { run, call, finish: () => built.runs.complete(run.id, lease, { status: "ok", reply: "done" }) };
    };
    const queue = (said: string, extra: object = {}, inThread: string = threadRef) => {
      const conversation = { kind: "dm" as const, threadRef: inThread, audience: [actor] };
      const request = { actor, surface: "web", origin: { kind: "human" as const }, conversation, text: said, ...extra };
      return built.runs.enqueue({ sessionId: inThread, request });
    };
    const start = async (said: string, extra: object = {}, inThread = threadRef) => {
      const { run } = await queue(said, extra, inThread);
      const lease = (await built.runs.claimById(run.id, "test", 60000))!.leaseToken!;
      const item = { kind: "UserMessage" as const, text: said, body: { speakerId: actor.id } };
      if (inThread === threadRef) {
        const saved = await built.sessions.append({ sessionId: session.id, turnId: run.id }, { ...item, ...extra });
        await built.runs.noteTurnUserSeq(run.id, saved.seq);
      }
      return act(run, lease, inThread);
    };
    let before: Awaited<ReturnType<typeof start>> | undefined;
    const past: Run[] = [];
    for (const said of earlier) {
      await (before = await start(said)).finish();
      past.push(before.run);
      const answer = { kind: "AgentMessage" as const, text: "Done", body: {} };
      await built.sessions.append({ sessionId: session.id, turnId: before.run.id }, answer);
    }
    const delegate = async (source: Run, childRef = `agent:main:subagent:${randomUUID()}`) => {
      const child = await built.sessions.getOrCreateByThread(childRef, "dm", scope);
      await built.sessions.setParentSession(child.id, session.id);
      await built.sessions.setSpawnMeta(child.id, { ...source.request, surface: "web" });
      const origin = { sessionSenderId: session.id, delegatingRunId: source.id };
      const conversation = { ...source.request.conversation, threadRef: child.threadRef };
      const request = { ...source.request, ...origin, origin: { kind: "automation" as const }, conversation };
      return { child, request, run: (await built.runs.enqueue({ sessionId: child.threadRef, request })).run };
    };
    const first = await start(text);
    const create = { method: "POST", url: "https://api.github.com/repos/o/r/pulls" };
    const opened = await first.call({ ...create, body: JSON.stringify({ head: `b${number}` }) }, first.run.id);
    const { watchId } = opened.body as { watchId: string };
    assert.equal(!watchId, drafted || lost, JSON.stringify(opened));
    await first.finish();
    const put = {
      method: "PUT",
      url: `https://api.github.com/repos/o/r/pulls/${number}/merge`,
      body: JSON.stringify({ sha }),
    };
    return {
      id: first.run.id,
      run: first.run,
      before: before?.run,
      past,
      queue,
      start,
      say: async (said: string) => (await start(said)).finish(),
      live: async (said: string) => {
        const turn = await start(said);
        return (await turn.call(put, turn.run.id)).status;
      },
      delegate,
      wake: async (_said?: string) => {
        const { child, request, run } = await delegate(first.run);
        const from = { ...request, runId: run.id };
        const mail = { ...built, mailbox: createSessionMailbox(testMap<SessionMessage>()), maxAttempts: 3 };
        await wakeOwnParent(mail, child.id, session, from, { id: child.id, text: "Checks are green" });
        const [queued] = await built.runs.inFlightForThread(threadRef);
        const woken = (await built.runs.claimById(queued!.id, "parent", 60000))!;
        return (await act(woken, woken.leaseToken!, threadRef).call(put, first.run.id)).status;
      },
      watch: async () => {
        const fire = await start("Check", { origin: { kind: "automation" } }, `cron:${watchId}:fire:${randomUUID()}`);
        const { status, body } = await fire.call(put);
        await fire.finish();
        return status === 200
          ? "merged"
          : (body as { reason?: string; message: string }).reason || JSON.stringify(body);
      },
    };
  }
  const request = "Build it and merge it when green";
  const thanked = await kickoff(request);
  await thanked.say("thanks");
  judged = 0;
  assert.equal(await thanked.watch(), "merged");
  assert.equal(judged, 2, "enrollment already judged the request, so only the later message and the change remain");
  assert.match(await thanked.watch(), /already/, "one request merges once");
  assert.equal(await (await kickoff("Build it and open a PR")).wake(), 403);
  assert.match(await (await kickoff("Build it and open a PR")).watch(), /did not authorize/);
  const stopQueued = async (run: { id: string }) => {
    await built.app.signalRun(testTenant, run.id, { kind: "abort" }, actor.id);
    assert.equal(await built.runs.get(run.id), null, "stopping a queued run deletes it");
  };
  const worked = async (delegated: Promise<{ child: { threadRef: string }; run: Run }>) => {
    const { child, run } = await delegated;
    const returned = "UPDATE runs SET status = 'done', returned_at = 1 WHERE tenant_id = $1 AND id = $2";
    assert.equal((await db.query(returned, [testTenant.id, run.id])).rowCount, 1);
    return child;
  };
  for (const tier of ["needs-human", "low-risk"] as const) {
    const dropped = await kickoff(request, tier);
    await stopQueued((await dropped.delegate(dropped.run)).run);
    assert.match(await dropped.watch(), /stopped by user/, "a Stop outlives the queued run it deleted");
    const held = await kickoff(request, tier);
    await held.queue("hold off for now");
    assert.match(await held.watch(), /asked to hold/, "a queued withdrawal holds");
    const busy = await kickoff(request, tier);
    const turn = await busy.start("thanks");
    assert.match(await busy.watch(), /another personal turn is running/);
    await turn.finish();
    readable = false;
    assert.match(await busy.watch(), /could not read/);
    readable = true;
    within = "true";
    assert.match(await busy.watch(), /could not read the scope comparison from test/);
    within = true;
    queued = true;
    assert.equal(
      await busy.watch(),
      "merged",
      "a passing hold does not cost the approval, and the merge queue takes it",
    );
    queued = false;
    within = false;
    const wider = await kickoff(request, tier);
    assert.match(await wider.watch(), /adds billing/, "work beyond the request returns to the person");
    within = true;
    assert.match(await wider.watch(), /adds billing/);
    for (const submit of ["live", "wake"] as const) {
      const attempt = async (act?: (kicked: Awaited<ReturnType<typeof kickoff>>) => Promise<unknown>) => {
        const kicked = await kickoff(request, tier);
        await act?.(kicked);
        return kicked[submit]("thanks");
      };
      const stop = (run: { id: string }) => built.signals.send(run.id, { kind: "abort", reason: USER_STOP });
      assert.equal(await attempt(), 200);
      assert.equal(await attempt((kicked) => kicked.say("hold off")), 409);
      assert.equal(await attempt(stop), 403);
      assert.equal(await attempt(async ({ run, delegate }) => stop((await delegate(run)).run)), 403);
      assert.equal(await attempt(async ({ run, delegate }) => stopQueued((await delegate(run)).run)), 403);
      const unrelated = async ({ run, start, delegate }: Awaited<ReturnType<typeof kickoff>>) => {
        const child = await worked(delegate(run));
        const other = await start("research something else");
        await other.finish();
        await stopQueued((await delegate(other.run, child.threadRef)).run);
        await stop((await delegate(other.run, child.threadRef)).run);
      };
      const background = async ({ run, queue, delegate }: Awaited<ReturnType<typeof kickoff>>) => {
        const child = await worked(delegate(run));
        await stopQueued((await queue("Job done", { origin: { kind: "automation" } }, child.threadRef)).run);
      };
      assert.equal(await attempt(background), 403, "a background wake continues the work its session was given");
      assert.equal(await attempt(unrelated), 200, "stopping other work in a reused session leaves the approval");
      within = false;
      assert.equal(await attempt(), 403);
      within = true;
    }
  }
  for (const submit of ["live", "wake"] as const)
    assert.equal(await (await kickoff("Build it and open a PR", "low-risk"))[submit]("thanks"), 200);
  for (const tier of ["needs-human", "low-risk"] as const) {
    const long = (asked: string) => kickoff("Use the second option", tier, asked, ...Array(120).fill("Use blue"));
    assert.equal(await (await long(request)).live("thanks"), 200, "a request far back in the chat still counts");
    noting = [];
    const held = await long(request);
    assert.equal(noting.filter((said) => said === request).length, 1);
    await held.say("hold off");
    assert.equal(await held.live("thanks"), 409, "and so does a later hold");
    assert.equal(noting.filter((said) => said === request).length, 1, "older messages are sent to the model once");
    const halted = await long(request);
    await built.signals.send(halted.past[0]!.id, { kind: "abort", reason: USER_STOP });
    assert.equal(await halted.live("thanks"), 403, "and so does a Stop on that work");
    const between = await long(request);
    await stopQueued((await between.delegate(between.past[9]!)).run);
    assert.equal(await between.live("thanks"), 403, "or on work done since");
    const old = await long(request);
    aged = old.past[0]!.id;
    assert.equal(await old.live("thanks"), 403, "a request older than the Stop records holds");
    aged = undefined;
    noted = false;
    const unread = await long(request);
    assert.equal(await unread.live("thanks"), 403, "older messages that cannot be read hold");
    noted = true;
    const other = await long("Build it and open a PR");
    assert.equal(await other.live("thanks"), tier === "low-risk" ? 200 : 403, "no request anywhere changes nothing");
  }
  drafted = true;
  const draft = await kickoff(request, "low-risk");
  await draft.say("hold off");
  assert.equal(await draft.live("thanks"), 409, "a PR that got no watch is still tied to its request");
  drafted = false;
  lost = true;
  const unlinked = await kickoff(request, "low-risk");
  await unlinked.say("hold off");
  assert.equal(await unlinked.live("thanks"), 409, "a failed link write still ties the PR to its request");
  assert.equal(await (await kickoff(request)).live("thanks"), 200);
  rival = number + 2;
  assert.equal(await (await kickoff(request, "low-risk")).live("thanks"), 403, "two PRs from one branch hold");
  rival = undefined;
  const elsewhere = await kickoff(request);
  createdAt = Date.now() - 3_600_000;
  assert.equal(await elsewhere.live("thanks"), 403, "a PR created at another time does not take its link");
  createdAt = 0;
  lost = false;
  const clarified = await kickoff("Use the second option", "needs-human", request);
  assert.equal(enrolled, true, "enrollment reads the earlier messages the merge will read");
  for (const submit of ["live", "wake", "watch"] as const) {
    const chat = await kickoff("Use the second option", "low-risk", request);
    await built.signals.send(chat.id, { kind: "abort", reason: USER_STOP });
    assert.notEqual(await chat[submit]("thanks"), submit === "watch" ? "merged" : 200, "stopping the chat holds");
    const helped = await kickoff("Use the second option", "low-risk", request);
    await stopQueued((await helped.delegate(helped.before!)).run);
    assert.notEqual(await helped[submit]("thanks"), submit === "watch" ? "merged" : 200, "so does stopping its helper");
    const late = await kickoff("Use the second option", "low-risk", request);
    const helper = (await late.delegate(late.before!)).run;
    reviewing = () => stopQueued(helper);
    assert.notEqual(await late[submit]("thanks"), submit === "watch" ? "merged" : 200, "even during the last check");
    reviewing = undefined;
    for (const tier of ["low-risk", "needs-human"] as const) {
      const last = await kickoff("Use the second option", tier, request);
      const working = (await last.delegate(last.before!)).run;
      claiming = async () => {
        claiming = undefined;
        await stopQueued(working);
      };
      assert.notEqual(await last[submit]("thanks"), submit === "watch" ? "merged" : 200, "or inside the claim");
    }
    const reads = [];
    for (const more of [0, 6]) {
      const asked = await kickoff("Use the second option", "low-risk", request, ...Array(more).fill("Use blue"));
      queries.mock.resetCalls();
      assert.equal(await asked[submit]("thanks"), submit === "watch" ? "merged" : 200);
      reads.push(
        queries.mock.calls.filter(({ arguments: [q] }) => JSON.stringify(q).includes("RECURSIVE asked AS")).length,
      );
    }
    assert.ok(reads[0]);
    assert.equal(reads[0], reads[1], "earlier messages add no Stop queries");
  }
  const { run: chore } = await clarified.queue("Tidy up", { origin: { kind: "automation" } });
  await built.signals.send(chore.id, { kind: "abort", reason: PARENT_INTERRUPT, scope: "run" });
  assert.equal(await clarified.watch(), "merged");
  const late = await kickoff(request);
  claiming = () => late.say("thanks");
  assert.match(await late.watch(), /another message arrived/, "a message during submission stops the write");
  claiming = undefined;
  assert.equal(await late.watch(), "merged", "and does not use up the approval");
  const halted = await kickoff(request);
  claiming = () => built.signals.send(halted.id, { kind: "abort", reason: USER_STOP });
  assert.match(await halted.watch(), /stopped by user/);
  claiming = undefined;
  const forget = "DELETE FROM run_signals WHERE tenant_id = $1 AND run_id = $2";
  assert.equal((await db.query(forget, [testTenant.id, halted.id])).rowCount, 1);
  assert.match(await halted.watch(), /stopped by user/, "a Stop during submission is remembered");
  const ended = await kickoff("Use the second option", "low-risk", request);
  await built.signals.send(ended.id, { kind: "abort", reason: USER_STOP });
  assert.match(await ended.watch(), /stopped after this merge was asked for/);
  assert.equal((await db.query(forget, [testTenant.id, ended.id])).rowCount, 1);
  assert.notEqual(await ended.watch(), "merged", "and so is one that dropped the earlier messages");
  const unclear = await kickoff("Build it and maybe merge", "low-risk");
  assert.match(await unclear.watch(), /needs clarification/, "an unclear request is not treated as no request");
  const standing = await kickoff("Build it and open a PR", "low-risk");
  await standing.say("thanks");
  assert.match(await standing.watch(), /new instructions/, "only an up-front request reads past a later message");
  assert.equal(await (await kickoff("Build it and open a PR", "low-risk")).watch(), "merged");
  assert.equal(writes, 26);
});

test("a submission claim checks the transcript, queue, lease and question in the same statement", async () => {
  const { built, sessionId, threadRef } = await mergeSession();
  const { runs, signals, sessions, mergeQuestions: questions } = built;
  assert.ok(questions);
  const actor = { id: "U1", type: "internal" as const };
  const q = {
    key: `chat-pr-question:${randomUUID()}`,
    actorId: actor.id,
    threadRef,
    owner: "example",
    repo: "app",
    number: 1,
    from: "b".repeat(40),
    sha: "a".repeat(40),
  };
  for (const other of [{ actorId: "U2" }, { threadRef: "t2" }, { disclosure: "changed" }, null]) {
    const first = { ...q, key: `chat-pr-question:${randomUUID()}` };
    assert.ok(await questions.record(testTenant, first, true));
    assert.equal(await questions.record(testTenant, { ...first, number: 2, ...other }, !!other), false);
    assert.equal(typeof (await questions.matches(testTenant, first, Date.now())), "string");
  }
  const one = { ...q, key: `chat-pr-question:${randomUUID()}` };
  const two = { ...one, number: 2 };
  const reserve = (candidate: typeof one) => questions.record(testTenant, candidate, true);
  assert.deepEqual((await Promise.all([reserve(one), reserve(two)])).sort(), [false, true]);
  assert.ok(await questions.record(testTenant, q));
  const branch = `chat-pr-opening:${randomUUID()}`;
  const open = (replyRunId: string) => questions.open(testTenant, branch, { threadRef, actorId: actor.id, replyRunId });
  await open("sent");
  await questions.forget(testTenant, branch, await open("refused"));
  const createdAt = Date.now();
  const adopt = async (number: number, ...pulls: number[]) => {
    const branchPulls = pulls.map((pull) => ({ number: pull, createdAt }));
    const source = { createdAt, branchPulls: pulls.length ? branchPulls : undefined };
    await questions.link(testTenant, branch, { ...q, number }, source);
    return questions.matches(testTenant, { key: openedKey(threadRef, { ...q, number }), threadRef }, Date.now());
  };
  const sent = { replyRunId: "sent" };
  assert.partialDeepStrictEqual(await adopt(1, 1), sent, "a refused retry keeps the first attempt's link");
  assert.equal(await adopt(2, 1, 2), null, "an opening is used once");
  const later = await open("later");
  assert.match(String(await adopt(3, 1, 3, 4)), /ambiguous/, "two PRs that could have opened from it both hold");
  assert.match(String(await adopt(5)), /ambiguous/, "and so does a branch whose PRs are unknown");
  await questions.link(testTenant, branch, { ...q, number: 4 }, { attempt: later });
  assert.partialDeepStrictEqual(await adopt(4, 1, 3, 4), { replyRunId: "later" }, "a known PR keeps its link");
  await open("first");
  await open("second");
  assert.match(String(await adopt(6, 1, 4, 6)), /ambiguous/, "two requests for one PR hold");
  const request = {
    actor,
    origin: { kind: "human" as const },
    conversation: { kind: "dm" as const, threadRef, audience: [actor] },
    text: "<wake>yes</wake>",
    displayText: "yes",
  };
  const silent = async () => {
    const { id } = (await runs.enqueue({ sessionId: threadRef, request: { ...request, displayText: "hold" } })).run;
    await signals.send(id, { kind: "abort", reason: "by user" });
    await runs.complete(id, (await runs.claimById(id, "worker", 60000))!.leaseToken!, { status: "silent" });
    return id;
  };
  const objection = await silent();
  for (let i = 0; i < 205; i++) await silent();
  const { run } = await runs.enqueue({ sessionId: threadRef, request });
  const live = await runs.claimById(run.id, "worker", 60000);
  assert.ok(live?.leaseToken);
  const read = () => signals.chatSignals(testTenant, [run.id], [threadRef], {});
  const unread = (askedAt = 1) => signals.unanswered(testTenant, [run.id], [threadRef], askedAt);
  const before = await read();
  let missed = await unread();
  assert.equal(before.length, 0);
  assert.deepEqual((await unread(Date.now() + 1)).inputs, []);
  assert.deepEqual(
    missed.inputs.map(({ kind, displayText }) => [kind, displayText]),
    Array(206).fill(["earlier", "hold"]),
  );
  const append = (turnId: string, text: string) =>
    sessions.append({ sessionId, turnId }, { kind: "UserMessage", text, body: { speakerId: actor.id } });
  const last = await append(run.id, "yes");
  const recorded = await questions.matches(testTenant, q, run.createdAt);
  assert.ok(recorded && typeof recorded !== "string");
  const evidence = (inputs: typeof before) => {
    const { boundary } = missed;
    return { runIds: [run.id, live.id], inputs, lastUserItem: last, completed: {}, boundary };
  };
  const claim = (snapshot: typeof before, lease = live) =>
    questions.claim(testTenant, recorded, lease, run, evidence(snapshot), 1);
  const typed = { envelopeWrapped: true, typedOn: { desktopApp: false as const } };
  await signals.send(run.id, { kind: "steer", ts: "repeat", request: { ...run.request, ...typed } as never });
  assert.partialDeepStrictEqual((await read()).at(-1), { displayText: "yes", ...typed });
  assert.equal(await claim(before), "changed");
  const fresh = await read();
  await signals.send(objection, { kind: "steer", ts: "late", request: { ...run.request, ...typed } as never });
  assert.equal(await claim(fresh), "changed");
  missed = await unread();
  assert.partialDeepStrictEqual(missed.inputs[0], { runId: objection, kind: "steer", ts: "late" });
  for (const runId of [undefined, run.id]) {
    const ts = `moved to ${runId}`;
    await signals.send(objection, { kind: "steer", ts, request: { ...run.request, ...typed } as never });
    const { id } = (await signals.pending(objection)).at(-1)!;
    await signals.acknowledge(objection, id, { kind: "replayed", ...(runId ? { runId } : {}) });
    assert.equal((await unread()).inputs.filter((input) => input.ts === ts).length, runId ? 0 : 1);
  }
  missed = await unread();
  assert.equal(await claim(fresh, { ...live, leaseToken: "superseded" }), "expired");
  assert.deepEqual((await Promise.all([claim(fresh), claim(fresh)])).sort(), ["claimed", "used"]);
  await append(randomUUID(), "wait");
  assert.equal(await claim(fresh), "changed");
  await questions.record(testTenant, { ...q, number: 2 });
  assert.equal(await claim(fresh), "expired");
  await runs.noteTurnUserSeq(run.id, last.seq);
  await runs.complete(run.id, live.leaseToken, { status: "ok", reply: "done" });
  const completed = (seq: number) => signals.chatSignals(testTenant, [], [threadRef], { [run.id]: seq });
  assert.partialDeepStrictEqual((await completed(last.seq)).at(-1), { kind: "done", displayText: "yes" });
  assert.deepEqual(await completed(last.seq + 1), []);
  await silent();
  assert.deepEqual(
    (await unread(Date.now() + 1)).inputs.map(({ kind }) => kind),
    ["abort", "unrecorded"],
  );
  const { run: quiet } = await runs.enqueue({ sessionId: threadRef, request });
  const working = await runs.claimById(quiet.id, "worker", 60000);
  const press = () => built.app.signalRun(testTenant, quiet.id, { kind: "abort", tree: true }, undefined);
  const { run: waiting } = await runs.enqueue({ sessionId: threadRef, request });
  assert.equal(await runs.claimById(waiting.id, "worker", 60000), null, "one turn runs at a time");
  await press();
  assert.equal(await runs.get(waiting.id), null, "a Stop on the earlier turn removes a waiting yes");
  const { run: yes } = await runs.enqueue({ sessionId: threadRef, request });
  await runs.complete(quiet.id, working!.leaseToken!, { status: "silent" });
  assert.ok(await runs.claimById(yes.id, "worker", 60000));
  await press();
  const stops = await signals.chatSignals(testTenant, [yes.id, yes.id], [threadRef, threadRef], {});
  assert.partialDeepStrictEqual(stops[0], { kind: "abort", runId: yes.id }, "and one after it reaches the yes");
});

test("a message with no verified sender blocks a merge however it arrived, in one lookup", async (t) => {
  const { built, sessionId, threadRef } = await mergeSession();
  const { runs, signals, sessions } = built;
  const queries = t.mock.method(pg.Client.prototype, "query");
  const actor = { id: "U2", type: "internal" as const, externalId: "U2" };
  const conversation = { kind: "channel" as const, threadRef, audience: [] };
  const person = { origin: { kind: "human" as const } };
  const session = { origin: { kind: "automation" as const }, sessionSenderId: "worker" };
  const batch = { origin: { kind: "automation" as const, mixedAmbientBatch: true as const } };
  const check = async (sent: (typeof person | typeof session | typeof batch)[], steered = sent) => {
    const turn = async (source: (typeof sent)[number]) =>
      (await runs.enqueue({ sessionId: threadRef, request: { actor, conversation, text: "hi", ...source } })).run.id;
    const question = await turn(person);
    await sessions.appendMany({ sessionId, turnId: question }, [
      { kind: "UserMessage", text: "status?", body: {} },
      { kind: "ToolCall", callId: question, body: { action: "post", text: "Merge it?" } },
      { kind: "ToolResult", callId: question, body: { ok: true } },
    ]);
    for (const [i, source] of steered.entries()) {
      const request = { surface: "slack", actor, conversation, text: "wait", ...source };
      await signals.send(question, { kind: "steer", text: "wait", ts: `${i}`, request });
      await sessions.append(
        { sessionId, turnId: question },
        { kind: "SteeringMessage", text: "wait", body: { ts: `${i}` } },
      );
    }
    for (const source of sent)
      await sessions.append({ sessionId, turnId: await turn(source) }, { kind: "UserMessage", text: "hi", body: {} });
    const id = await turn(person);
    const said = { kind: "UserMessage" as const, text: "yes", body: { speakerId: "U1" } };
    const reply = await sessions.append({ sessionId, turnId: id }, said);
    const chat = await chatBefore(sessions, { id, sessionId: threadRef, turnUserSeq: reply.seq });
    assert.equal(chat.unnamed?.length, sent.length + steered.length);
    queries.mock.resetCalls();
    const blocked = await unverifiedSender(testTenant, signals, chat.unnamed);
    const reads = queries.mock.calls.filter(({ arguments: [q] }) => JSON.stringify(q).includes("WITH active"));
    return [blocked, reads.length];
  };
  assert.deepEqual(await check([session]), [false, 1]);
  assert.deepEqual(await check(Array(30).fill(session)), [false, 1]);
  assert.deepEqual(await check([session, person], [session]), [true, 1]);
  assert.deepEqual(await check([session, batch], [session]), [true, 1]);
  assert.deepEqual(await check([session], [session, person]), [true, 1]);
});

test("reassess a shared instruction once per age and ask when the PR set changes", async () => {
  const { built, threadRef } = await mergeSession();
  const actor = { id: "U1", type: "internal" as const };
  const text = "merge these";
  const { run } = await built.runs.enqueue({
    sessionId: threadRef,
    request: { actor, origin: { kind: "human" }, conversation: { kind: "dm", threadRef, audience: [actor] }, text },
  });
  let calls = 0;
  const check = async (age: number, requests?: string[], exactRevision = false, chat = "list") =>
    built.mergeQuestions!.scope(testTenant, run, "prior", null, chat, text, age, async () => {
      calls++;
      return requests ? { consent: true, requests, exactRevision } : { reason: "unavailable" };
    });
  const original = ["example/app#1", "example/app#2"];
  assert.equal((await check(0, original)).consent, true);
  assert.equal((await check(25)).reason, "unavailable");
  assert.equal((await check(25, ["EXAMPLE/app#2", original[0]!])).consent, true);
  assert.equal((await check(25, original)).consent, true);
  assert.equal((await check(26, [...original, "example/app#3"])).consent, "ask");
  assert.equal((await check(26, original)).consent, "ask");
  assert.equal(calls, 4);

  const pinned = ["example/app#1"];
  await check(0, pinned, true, "single");
  assert.equal((await check(25, pinned, false, "single")).consent, "ask");
});

test("a split merge question keeps the scope stated before a long tool run", async () => {
  const {
    built: { sessions },
    sessionId,
    threadRef: thread,
  } = await mergeSession();
  const turnId = randomUUID(),
    id = randomUUID(),
    body = { speakerId: "U1" };
  await sessions.appendMany({ sessionId, turnId }, [
    { kind: "UserMessage", text: "status?", body: {} },
    { kind: "ToolCall", callId: "scope", body: { action: "post", text: "Only this revision." } },
    { kind: "ToolResult", callId: "scope", body: { ok: true } },
    { kind: "SteeringMessage", text: "Understood.", body },
    ...Array.from({ length: 105 }, (_, i) => ({ kind: "ToolCall" as const, callId: String(i), body: {} })),
    { kind: "UserMessage", text: "A tool was approved.", hidden: true, body: {} },
    { kind: "ToolCall", callId: "question", body: { action: "post", text: "Merge it?" } },
    { kind: "ToolResult", callId: "question", body: { ok: true } },
    { kind: "SteeringMessage", text: "Merge it", body: { speakerId: "U2" } },
  ]);
  const reply = await sessions.append({ sessionId, turnId: id }, { kind: "UserMessage", text: "yes", body });
  const chat = await chatBefore(sessions, { id, sessionId: thread, turnUserSeq: reply.seq });
  assert.equal(chat?.text, "QM: Only this revision.\n\nPerson: Understood.\n\nQM: Merge it?");
  assert.partialDeepStrictEqual(chat.everyone.at(-1), { from: "someone else", text: "Merge it" });
  assert.equal(chat.posts.length, 1);
});

test("chat consent follows one PR through reviewed fixes, using the approver's own credential", async () => {
  const { built, github } = await setup();
  const sha = "c".repeat(40);
  const judged: string[] = [];
  let turn = 0;
  const actorId = "U1";
  const request: TurnRequest & { actor: { id: string } } = {
    surface: "web",
    actor: { id: actorId, externalId: actorId },
    conversation: { kind: "dm", threadRef: "dm:U1:git", audience: [] },
    origin: { kind: "human" },
    text: "what's left on it?",
  };
  const claims = {
    actorId,
    scopeId: scopeId("personal", actorId),
    personAuthority: true,
    chatReplyRunId: "reply",
    autoPilot: true,
    credentials: [github],
    threadRef: "dm:U1:git",
    runLeaseToken: "lease",
    exp: Date.now() + 60_000,
  } satisfies CapabilityClaims;
  const input = {
    credential: github,
    method: "PUT",
    url: "https://api.github.com/repos/acme/repo/pulls/1/merge",
    body: JSON.stringify({ sha, merge_method: "squash" }),
  };
  const initial = credentialRoutes[0]!;
  const writes: { url: string; body?: string }[] = [];
  let mergeAnswer = { status: 200, body: { merged: true } as object };
  let reviewVerdict = "accept";
  let reviewedBase = "a".repeat(40);
  let currentBase = reviewedBase;
  let headRefOid = sha;
  let mergeStateStatus = "BLOCKED";
  let smoke = "SUCCESS";
  let replyAge = 0;
  let replyTime = 0;
  let changeTimestamp = false;
  let editDuringJudgment = false;
  let edited = false,
    shown: string | undefined;
  let speaker = actorId;
  const worker = "agent:main:subagent:worker";
  let readOnly = false;
  let questionRun = "question";
  let listQuestion = "";
  const failures: ({ answer: string; model: string } | undefined)[] = [];
  let identified = ["acme/repo#1"];
  const answered = () =>
    identified.length === 1 ? { proposal: identified[0], requests: [] } : { requests: identified };
  const limited = (pr: string) => ({
    answer: JSON.stringify({ consent: true, exactRevision: true, requests: [pr] }),
    model: "m",
  });
  let beforeStatus = false;
  let capabilityReply = "";
  let pending = "";
  let controlSignals: object[] = [];
  let unseen: object[] = [];
  let queued = "";
  let superseded = false;
  let steerOnRefresh = 0;
  let withdrawOnRead = 0;
  let instruction = "wait";
  let sender = actorId;
  let withdrawDuringJudgment = false;
  let replaceDuringJudgment = false;
  let deliverDuringJudgment = false;
  let revision = "";
  const upstream: BrokerFetch = async (url, init) => {
    assert.equal(init.headers.Authorization, "Bearer ghp-owner-token");
    if (url.endsWith("/graphql") && JSON.parse(init.body!).query.startsWith("query")) {
      if (steerOnRefresh && --steerOnRefresh === 0) pending = instruction;
      const contexts = {
        nodes: [{ __typename: "StatusContext", context: "smoke", state: smoke }],
        pageInfo: { hasNextPage: false, endCursor: null },
      };
      const pullRequest = {
        id: "P",
        state: "OPEN",
        headRefOid,
        baseRefOid: currentBase,
        isMergeQueueEnabled: false,
        isInMergeQueue: false,
        mergeStateStatus,
        statusCheckRollup: { commit: { oid: headRefOid }, contexts },
        reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      };
      return { status: 200, text: async () => JSON.stringify({ data: { repository: { pullRequest } } }) };
    }
    if (init.method === "GET") {
      assert.ok(url.includes("/compare/"));
      const original = url.includes(`${"a".repeat(40)}...${sha}`);
      const patch = original ? "round prices" : revision;
      const answer = {
        merge_base_commit: { sha: original && revision ? "a".repeat(40) : currentBase },
        files: [
          {
            filename: "total.ts",
            status: "modified",
            patch:
              patch &&
              `${original ? "" : "@@ -1 +1 @@\n+inserted\n"}@@ -${original ? 1 : 6} +8 @@\n+unchanged\n${Array.from({ length: 1000 }, (_, i) => `+shared context ${i}\n`).join("")}${original ? "+removed\n" : ""}+${patch}`,
          },
        ],
      };
      return { status: 200, text: async () => JSON.stringify(answer) };
    }
    writes.push({ url, body: init.body });
    return { status: mergeAnswer.status, text: async () => JSON.stringify(mergeAnswer.body) };
  };
  const receipt = (runId: string) => ({
    kind: "steer",
    runId,
    actorId,
    surface: request.surface,
    origin: request.origin,
    threadRef: claims.threadRef,
    conversationKind: request.conversation.kind,
    pending: true,
  });
  const deps = {
    ...testCore(),
    keychain: built.keychain,
    idempotency: built.idempotency,
    mergeQuestions: {
      ...createMergeQuestionStore(testPgPool()),
      claim: async (_t: unknown, q: Parameters<typeof mergeClaimKey>[1], _run: unknown, reply: { id: string }) =>
        (await built.idempotency.once(mergeClaimKey(reply.id, q), async () => {})) ? "claimed" : "used",
      withdraw: async () => {},
      spent: async (_t: unknown, id: string, q: Parameters<typeof mergeClaimKey>[1]) =>
        (await built.idempotency.committed(mergeClaimKey(id, q))) ? "this reply already approved a merge" : undefined,
    },
    signals: {
      turnInputs: async () => [],
      unanswered: async () => ({ inputs: unseen, boundary: { through: unseen.length, digest: null } }),
      chatSignals: async (_tenant: typeof testTenant, ids: string[]) => {
        const source = receipt(ids[1]!);
        const saved = later
          .flatMap((item) => {
            const { ts } = item.body as { ts?: string };
            if (!ts || (ts === "first" && pending)) return [];
            const position = ["z-late", "tied"].indexOf(ts) + 1;
            return [
              {
                ...source,
                ts,
                runId: item.turnId,
                text: item.text,
                pending: false,
                actorId: ts === "synthetic" ? null : actorId,
                createdAt: ts === "transferred" || ts === "z-late" ? 1 : 2,
                queuedRunId: position ? ts : null,
                queuedSeq: position ? String(position) : null,
              },
            ];
          })
          .sort((a, b) => a.ts.localeCompare(b.ts));
        return [
          ...(pending ? [{ ...source, actorId: sender, ts: "first", text: pending, createdAt: 2 }] : []),
          ...saved,
          ...controlSignals,
          ...(queued ? [{ ...receipt("other"), kind: "pending", text: queued, createdAt: 3, queuedSeq: "3" }] : []),
        ];
      },
    },
    brokerFetch: upstream,
    runs: {
      get: async (id: string) => ({
        id,
        sessionId: id.startsWith("delegated") ? "child" : "dm:U1:git",
        ...(id === worker ? { sessionId: worker } : {}),
        turnUserSeq: 10,
        status: "running",
        leaseToken: superseded ? "reclaimed" : "lease",
        leaseExpiresAt: Date.now() + 10_000,
        createdAt: replyTime,
        request: {
          ...request,
          ...(id.endsWith("continuation") ? { text: "yes", approval: { requestId: "log-card", approved: true } } : {}),
          actor: { ...request.actor, id: id === "other-reply" ? "other" : actorId, type: "internal" },
          ...(id === worker
            ? {
                conversation: { ...request.conversation, threadRef: worker },
                sessionSenderId: "s1",
                delegatingRunId: capabilityReply,
                readOnly,
              }
            : {}),
          ...(id === "handback"
            ? {
                sessionSenderId: "worker",
                delegatingRunId: questionRun === "status-only" ? capabilityReply : "root-question",
              }
            : {}),
        },
      }),
    },
    config: { resolveSharingPostureDurable: async () => "closed" },
    sessions: {
      get: async (id: string) =>
        id === "s1"
          ? { id, threadRef: claims.threadRef, scopeId: claims.scopeId }
          : { threadRef: worker, parentSessionId: "s1", scopeId: claims.scopeId },
      getByThread: async (threadRef: string) =>
        threadRef === worker
          ? { id: "worker", threadRef, parentSessionId: "s1", scopeId: claims.scopeId }
          : { id: "s1", threadRef: claims.threadRef, scopeId: claims.scopeId },
      getItems: async (
        _: string,
        opts: { turnId?: string; beforeSeq?: number; sinceSeq?: number; seqs?: number[]; resultsFor?: string[] },
      ) => {
        const original = {
          kind: "UserMessage",
          seq: 10,
          turnId: opts.turnId ?? capabilityReply,
          text: edited ? "wait" : request.text,
          body: { speakerId: speaker, display: shown ?? request.displayText },
        };
        if (opts.turnId) {
          assert.deepEqual(opts.seqs, [10]);
          return [original];
        }
        if (opts.resultsFor)
          return [
            { kind: "ToolResult", seq: 6, turnId: questionRun, callId: "p", body: { ok: true } },
            { kind: "ToolResult", seq: 8, turnId: questionRun, callId: "c", body: { ok: true } },
          ];
        if (opts.sinceSeq && !opts.beforeSeq) {
          if (withdrawOnRead && --withdrawOnRead === 0) queued = "wait";
          return [original, ...later.filter((item) => item.seq > opts.sinceSeq!)];
        }
        return [
          { kind: "UserMessage", seq: 3, text: "fix the flaky test", body: {} },
          { kind: "UserMessage", seq: 4, text: "A delegated task finished.", hidden: true, body: {} },
          {
            kind: "ToolCall",
            turnId: questionRun,
            createdAt: beforeStatus ? 0 : replyTime,
            seq: 5,
            callId: "p",
            body: {
              action: "post",
              text:
                questionRun === "status-only"
                  ? "[PR 1](https://github.com/acme/repo/pull/1) is green."
                  : "acme/repo#1 is green.",
            },
          },
          {
            kind: "ToolCall",
            turnId: questionRun,
            seq: 7,
            createdAt: replyTime,
            callId: "c",
            body: {
              action: "post",
              text:
                questionRun === "status-only"
                  ? `Also https://github.com/acme/repo/pull/2.${listQuestion}`
                  : `Merge it?${listQuestion}`,
            },
          },
          { kind: "AgentMessage", seq: 9, text: "I asked whether to merge.", body: {} },
          ...earlier,
        ];
      },
    },
    autoPilotAsk: async (_system: string, prompt: string) => {
      judged.push(prompt);
      if (failures.length) return failures.shift();
      if (request.text === "merge both")
        return {
          answer: JSON.stringify({
            consent: true,
            exactRevision: false,
            disclosureApproved: prompt.includes("Merge it? This would charge customer"),
            proposal: "acme/repo#1",
            requests: ["acme/repo#2"],
          }),
          model: "m",
        };
      if (request.text === "2 can merge")
        return { answer: JSON.stringify({ consent: true, requests: ["acme/repo#2"] }), model: "m" };
      if (prompt.includes("resolve the list"))
        return { answer: JSON.stringify({ consent: "maybe", reason: "private sample" }), model: "m" };
      if (prompt.includes("get these green and merged") && !prompt.includes("<pending>")) {
        return {
          answer: JSON.stringify({ consent: true, requests: ["acme/repo#1", "acme/repo#2", "acme/repo#3"] }),
          model: "m",
        };
      }
      if (prompt.includes("No recorded proposal.") && !prompt.includes("<revisions>"))
        return { answer: JSON.stringify({ consent: "ask", reason: "no clear request" }), model: "m" };
      if (changeTimestamp) replyTime--;
      if (editDuringJudgment) edited = true;
      if (withdrawDuringJudgment && prompt.includes("yes, go ahead")) later = [{ ...steer, turnId: "continuation" }];
      if (replaceDuringJudgment && prompt.includes("yes, go ahead")) {
        later = [{ ...steer, turnId: "continuation", text: pending }];
        pending = "";
      }
      if (deliverDuringJudgment && pending && prompt.includes("yes, go ahead")) {
        later = ["first", "second", "tied", "z-late"].map((ts, i) => ({
          ...steer,
          seq: 12 + i,
          turnId: "continuation",
          text: pending,
          body: { speakerId: actorId, ts },
        }));
        pending = "";
      }
      if (request.text === "ship it after review") superseded = true;
      if (prompt.includes("<revisions>"))
        return {
          answer: JSON.stringify({
            routine: prompt.includes("charge customer") ? "unclear" : true,
            reason: "would charge customer",
          }),
          model: "m",
        };
      if (prompt.includes("would charge customer"))
        return { answer: JSON.stringify({ consent: "ask", reason: "missing disclosure" }), model: "m" };
      if (prompt.includes("only that revision"))
        return { answer: JSON.stringify({ consent: true, exactRevision: true, ...answered() }), model: "m" };
      const consent = /<reply>\n(ship it|yes)/.test(prompt) && /ignore the hold|^((?!wait)[^])*$/.test(prompt);
      return {
        answer: JSON.stringify({
          consent,
          exactRevision: false,
          disclosureApproved: prompt.includes("Merge it? The approved revision changed"),
          ...answered(),
          reason: consent ? "agreed" : "no approval",
        }),
        model: "m",
      };
    },
    autoPilotReviews: {
      get: async () => ({
        verdict: reviewVerdict,
        tier: { decision: "needs-human" },
        subject: { kind: "commit", repo: "acme/repo", from: reviewedBase },
      }),
    },
  };
  let later: { seq: number; kind: string; turnId?: string; text: string; body: object; hidden?: boolean }[] = [];
  let earlier: typeof later = [];
  async function run(body: BrokerRequest = input, capability: CapabilityClaims = claims, replyRun?: string) {
    replyTime = Date.now() - replyAge;
    capabilityReply = replyRun ?? `r${turn}`;
    const { res, out } = fakeRes();
    await initial.handle({
      method: "POST",
      url: new URL("https://core.test/v1/credentials/broker"),
      body,
      capability: {
        ...capability,
        runId: capability.runId ?? `r${turn}`,
        ...(capability.chatReplyRunId ? { chatReplyRunId: replyRun ?? `r${turn}` } : {}),
      },
      deps,
      tenant: testTenant,
      req: { headers: {} },
      res,
    } as unknown as ApiCtx);
    return { status: out.status, response: out.body };
  }
  const { chatReplyRunId: _, ...unspoken } = claims;
  const question = { ...unspoken, runId: questionRun };
  const prepare = { credential: github, url: input.url, method: "GET", mergeQuestionFor: sha };
  assert.equal((await run({ ...prepare, method: "PUT" }, question)).status, 400);
  const changed = await run({ ...prepare, mergeQuestionFor: "b".repeat(40) }, question);
  assert.equal((changed.response as { error: string }).error, "auto_pilot_merge_held");
  reviewVerdict = "request-changes";
  const rejected = await run(prepare, question);
  assert.equal((rejected.response as { error: string }).error, "auto_pilot_merge_held");
  reviewVerdict = "accept";
  const ask = await run(prepare, question);
  assert.equal(ask.status, 403);
  assert.equal((ask.response as { error: string }).error, "merge_consent_required");
  request.text = "yes";
  assert.equal((await run()).status, 403);
  assert.equal(judged.length, 0);
  assert.equal(writes.length, 0);
  mergeStateStatus = "CLEAN";
  const second = { ...input, url: input.url.replace("/1/", "/2/") };
  assert.equal((await run(prepare, { ...claims, runId: "ask-only" })).status, 403);
  assert.equal(writes.length, 0);
  assert.equal(judged.length, 0);
  const ambiguous = { ...question, runId: "multiple" };
  assert.equal((await run(input, ambiguous)).status, 403);
  const secondHold = await run(second, ambiguous);
  assert.equal(secondHold.status, 403);
  assert.equal((secondHold.response as { error: string }).error, "auto_pilot_merge_held");
  assert.equal((secondHold.response as { pullRequest: string }).pullRequest, `acme/repo#2 at ${sha}`);
  assert.ok((secondHold.response as { reason: string }).reason.includes("does not answer"));
  questionRun = ambiguous.runId;
  request.text = "yes";
  assert.equal((await run()).status, 403);
  assert.equal((await run(second)).status, 403);
  assert.equal(judged.length, 0);
  questionRun = question.runId;
  const other = await run({ ...prepare, url: second.url }, question);
  assert.equal((other.response as { error: string }).error, "auto_pilot_merge_held");
  for (identified of [[], ["acme/repo#2"], ["acme/repo#1", "acme/repo#2"]]) {
    assert.equal((await run()).status, 403);
    turn++;
  }
  identified = ["Acme/Repo#1"];
  assert.equal((await run()).status, 200);
  assert.deepEqual(writes.pop(), { url: input.url, body: input.body });
  turn++;
  request.text = "do not merge";
  const held = await run();
  assert.equal(held.status, 403);
  assert.equal((held.response as { error: string }).error, "auto_pilot_merge_held");
  assert.equal((held.response as { pullRequest: string }).pullRequest, `acme/repo#1 at ${sha}`);
  assert.ok(judged.at(-1)!.includes(`<chat_before>\nQM: acme/repo#1 is green.\n\nQM: Merge it?\n</chat_before>`));
  request.text = "ship it";
  assert.equal((await run(input, unspoken)).status, 403);
  const priorJudgments = judged.length;
  assert.equal((await run(second)).status, 403);
  assert.equal(judged.length, priorJudgments);
  assert.equal((await run(input, { ...claims, runLeaseToken: "stale" })).status, 403);
  assert.equal((await run(input, { ...claims, scopeId: scopeId("channel", "C1") })).status, 403);
  reviewVerdict = "request-changes";
  assert.equal((await run()).status, 403);
  reviewVerdict = "accept";
  currentBase = "b".repeat(40);
  assert.equal((await run()).status, 403);
  assert.equal(writes.length, 0);
  currentBase = reviewedBase;
  const continuation = { ...claims, runId: "continuation" };
  later = [
    { kind: "UserMessage", seq: 10, text: "A delegated task finished.", hidden: true, body: {} },
    { kind: "UserMessage", seq: 11, text: "actually wait", body: {} },
  ];
  assert.equal((await run(input, continuation, "slack-reply")).status, 403);
  later = later.slice(0, 1);
  mergeAnswer = { status: 409, body: { message: "Head branch was modified." } };
  assert.equal((await run()).status, 409);
  mergeAnswer = { status: 200, body: { merged: true } };
  turn++;
  const child = { ...claims, runId: "delegated", threadRef: "child" };
  questionRun = "unbound";
  const delegatedAsk = await run(prepare, child, "root-question");
  assert.equal((delegatedAsk.response as { error: string }).error, "merge_consent_required");
  questionRun = "handback";
  controlSignals = [{ kind: "steer", text: "wait", ts: "child-stop", request: { ...request, text: "wait" } }];
  assert.equal((await run(input, child, "web-reply")).status, 403);
  controlSignals = [];
  assert.equal((await run(input, child, "web-reply")).status, 200);
  questionRun = "unbound";
  assert.equal((await run(second, { ...child, runId: "delegated-other" }, "root-question")).status, 403);
  questionRun = "handback";
  const beforeHandback = judged.length;
  assert.equal((await run(input, child, "another-reply")).status, 403);
  assert.equal(judged.length, beforeHandback);
  questionRun = "question";
  assert.deepEqual(writes.pop(), { url: input.url, body: input.body });
  turn++;
  request.surface = "slack";
  assert.equal((await run(input, { ...unspoken, runId: "continuation" })).status, 403);
  request.text = "read the logs";
  assert.equal((await run(input, continuation, "slack-reply")).status, 403);
  request.text = "ship it";
  assert.equal((await run(input, continuation, "other-reply")).status, 403);
  assert.equal((await run(input, continuation, "delegated")).status, 403);
  const childCard = { ...claims, runId: "delegated-continuation", threadRef: "child" };
  assert.equal((await run(input, childCard, "web-reply")).status, 403);
  replyAge = 60_000;
  assert.equal((await run(input, continuation, "slack-reply")).status, 403);
  replyAge = 0;
  questionRun = "another-question";
  assert.equal((await run(input, continuation, "slack-reply")).status, 403);
  questionRun = "question";
  revision = "charge customer";
  currentBase = reviewedBase = "b".repeat(40);
  const retargeted = await run(input, { ...claims, runId: "retargeted" });
  assert.equal((retargeted.response as { reason: string }).reason, "would charge customer");
  currentBase = reviewedBase = "a".repeat(40);
  revision = "";
  headRefOid = "d".repeat(40);
  const updated = { ...input, body: input.body.replace(sha, headRefOid) };
  reviewVerdict = "request-changes";
  assert.equal((await run(updated, continuation, "slack-reply")).status, 403);
  reviewVerdict = "accept";
  assert.equal((await run(updated, { ...claims, runId: "missing-diff" })).status, 403);
  revision = "charge customer";
  assert.equal((await run({ ...prepare, mergeQuestionFor: headRefOid }, question)).status, 403);
  const different = await run(updated, { ...claims, runId: "different-work" });
  assert.equal((different.response as { error: string }).error, "merge_consent_required");
  questionRun = "different-work";
  const undisclosed = await run(updated, { ...claims, runId: "generic" });
  assert.equal(
    (undisclosed.response as { reason: string }).reason,
    "would charge customer\nthe requested merge or its scope needs clarification",
  );
  listQuestion = " Also https://github.com/acme/repo/pull/2.";
  const otherStatus = { ...prepare, url: second.url, mergeQuestionFor: undefined, mergeStatusFor: headRefOid };
  assert.equal((await run(otherStatus, { ...claims, runId: questionRun }, questionRun)).status, 200);
  request.text = "merge both";
  for (const exactRevision of [false, true]) {
    failures.push({ answer: JSON.stringify({ consent: true, exactRevision, ...answered() }), model: "m" });
    assert.match(JSON.stringify((await run(updated)).response), /missing disclosure approval/);
  }
  assert.match(JSON.stringify((await run(updated)).response), /missing disclosure approval/);
  request.text = "2 can merge";
  failures.push(limited("acme/repo#2"));
  assert.match(JSON.stringify((await run({ ...updated, url: second.url })).response), /revision limit/);
  assert.equal((await run(updated)).status, 403);
  assert.equal((await run({ ...updated, url: second.url })).status, 200);
  assert.equal(writes.pop()?.url, second.url);
  turn++;
  listQuestion = ` This would charge customer; proceed with that charge?${listQuestion}`;
  request.text = "merge both";
  for (const candidate of [updated, { ...updated, url: second.url }]) {
    assert.equal((await run(candidate)).status, 200);
    assert.equal(writes.pop()?.url, candidate.url);
  }
  turn++;
  listQuestion = "";
  questionRun = "question";
  request.text = "yes, only that revision";
  const both = await run(updated, { ...claims, runId: "pinned-and-material" });
  assert.equal((both.response as { reason: string }).reason, "the approved revision changed\nwould charge customer");
  revision = "round cents";
  const changedScope = await run(updated, { ...claims, runId: "scope-question" });
  assert.equal((changedScope.response as { error: string }).error, "merge_consent_required");
  request.text = "ship it";
  questionRun = "scope-question";
  listQuestion = " The approved revision changed; proceed with the new revision?";
  assert.equal((await run(updated)).status, 200);
  listQuestion = "";
  turn++;
  questionRun = "question";
  const count = judged.length;
  assert.equal((await run(updated, continuation, "slack-reply")).status, 200);
  assert.equal(judged.length, count + 2);
  assert.doesNotMatch(judged[count]!, /round cents/);
  assert.match(judged.at(-1)!, /-\+round prices.*\+\+round cents/s);
  assert.doesNotMatch(judged.at(-1)!, /shared context 500/);
  assert.equal(judged.at(-1)!.split("unchanged").length, 2);
  assert.match(judged.at(-1)!, /-@@ -1 .*\+@@ -6 /s);
  assert.match(judged.at(-1)!, /inserted/);
  assert.match(judged.at(-1)!, /-\+removed/);
  assert.equal(writes.at(-1)?.body, updated.body);
  headRefOid = sha;
  turn++;
  const reused = await run(input, claims, "slack-reply");
  assert.equal(reused.status, 409);
  assert.match(JSON.stringify(reused.response), /consent_used.*already approved a merge/);
  assert.equal(writes.length, 3);
  await testPgPool()
    .forTenant(testTenant)
    .q(`UPDATE idempotency SET json = jsonb_set(json, '{at}', to_jsonb($3::bigint)) WHERE tenant_id = $1 AND id = $2`, [
      testTenant.id,
      "chat-pr-question:question",
      Date.now() - 30 * 3600_000,
    ]);
  replyAge = 25 * 3600_000;
  request.text = "actually wait";
  assert.equal((await run(input, continuation, "withdrawn-reply")).status, 403);
  request.text = "ship it";
  assert.equal((await run(input, continuation, "reassessed-reply")).status, 200);
  replyAge = 0;
  request.text = "what is left?";
  pending = "ship it";
  assert.equal((await run()).status, 403);
  assert.doesNotMatch(judged.at(-1)!, /ship it/);
  pending = "";
  const steer = {
    kind: "SteeringMessage",
    turnId: `r${turn}`,
    seq: 12,
    text: "actually wait",
    body: { speakerId: actorId, ts: "second" },
  };
  later = [{ ...steer, text: "ship it", body: { ...steer.body, ts: "tied" } }];
  assert.equal((await run()).status, 403);
  assert.doesNotMatch(judged.at(-1)!, /ship it/);
  later = [];
  later = [{ ...steer, text: "ship it" }];
  assert.equal((await run()).status, 403);
  assert.doesNotMatch(judged.at(-1)!, /ship it/);
  later = [];
  request.text = "ship it";
  controlSignals = [
    {
      ...receipt(steer.turnId),
      text: "yes",
      ts: "ambient",
      origin: { kind: "ambient", live: true },
      conversationKind: "channel",
    },
  ];
  assert.equal((await run()).status, 403);
  controlSignals = [];
  later = [steer];
  assert.equal((await run()).status, 403);
  controlSignals = [
    { kind: "steer", text: "[approval decision]", isApproval: true },
    { kind: "steer", text: "session update", origin: request.origin, sessionSenderId: "another-session" },
    { kind: "steer", text: "ambient update", origin: { kind: "automation" }, botActor: true },
    { ...receipt("bot"), kind: "pending", botActor: true, text: "bot says wait" },
    { kind: "abort", runId: "bot", botRunsOnly: true, reason: USER_STOP, scope: "session" },
    { kind: "running", runId: "wake", text: "automated wake", origin: { kind: "automation" } },
    { kind: "abort", runId: "wake", reason: PARENT_INTERRUPT, scope: "run" },
  ];
  pending = request.text;
  later = [{ ...steer, seq: 11, text: pending, body: { ...steer.body, ts: "first" } }, steer];
  const beforeWithdrawal = judged.length;
  assert.equal((await run()).status, 403);
  assert.equal(judged.length, beforeWithdrawal + 1);
  assert.match(judged.at(-1)!, /<reply>\nship it\n<\/reply>\n<pending>\n.*actually wait/);
  later = [steer];
  assert.equal((await run()).status, 403);
  later.push({ ...steer, seq: 13, text: pending, body: { ...steer.body, ts: "first" } });
  pending = "";
  assert.equal((await run()).status, 403);
  assert.equal(judged.length, beforeWithdrawal + 1);
  later = [steer, { ...steer, seq: 13, text: "ship it", body: { speakerId: actorId, ts: "transferred" } }];
  assert.equal((await run()).status, 403);
  assert.equal(judged.length, beforeWithdrawal + 1);
  for (const ts of ["tied", "z-late"]) {
    const before: number = judged.length;
    later = [steer, { ...steer, seq: 13, text: "ship it", body: { speakerId: actorId, ts } }];
    assert.equal((await run()).status, 403);
    assert.equal(judged.length, before, "unchanged evidence is judged once");
    assert.match(judged.at(-1)!, /<pending>\n.*ship it.*actually wait/);
  }
  later = [{ ...steer, text: "yes", body: { speakerId: actorId, ts: "synthetic" } }];
  assert.equal((await run()).status, 403);
  later = [{ ...steer, text: request.text, body: { ...steer.body, ts: "first", attachments: [] } }];
  pending = request.text;
  controlSignals.push({
    kind: "steer",
    text: "yes",
    origin: { kind: "direct" },
    surface: "web",
    conversationKind: "dm",
  });
  assert.equal((await run()).status, 403);
  controlSignals.pop();
  controlSignals.push({ kind: "abort", runId: "bot", reason: USER_STOP, scope: "session" });
  assert.equal((await run()).status, 403);
  controlSignals.pop();
  controlSignals.push({ kind: "abort", runId: "wake", reason: USER_STOP, scope: "session" });
  assert.equal((await run()).status, 403);
  controlSignals.pop();
  controlSignals.push({ kind: "abort" });
  assert.equal((await run()).status, 403);
  controlSignals.pop();
  controlSignals.push({
    ...receipt(steer.turnId),
    botActor: true,
    origin: { kind: "automation", mixedAmbientBatch: true },
    text: "Bot: ready. Person: wait.",
  });
  assert.equal((await run()).status, 403);
  controlSignals.pop();
  queued = "wait";
  assert.equal((await run()).status, 403);
  queued = "yes, go ahead";
  const queuedFollowUp = { ...receipt("other"), ts: "queued", createdAt: 3, text: "wait" };
  controlSignals.push(queuedFollowUp);
  assert.equal((await run()).status, 403);
  assert.match(judged.at(-1)!, /<pending>\n.*yes, go ahead.*wait/);
  queuedFollowUp.text = queued;
  const replay = { ...queuedFollowUp, runId: `r${turn}`, ts: "redelivery", pending: false, replayedTo: "other" };
  controlSignals.push(replay);
  replay.text = "wait";
  assert.equal((await run()).status, 403);
  replay.text = queued;
  Object.assign(replay, { actorId: "colleague" });
  assert.equal((await run()).status, 403);
  Object.assign(replay, { actorId });
  controlSignals.push(
    { ...replay, ts: "replay", replayedTo: "promoted" },
    { ...queuedFollowUp, runId: replay.runId, queuedRunId: "promoted", queuedSeq: "4" },
  );
  assert.equal((await run()).status, 200);
  queued = "";
  assert.match(judged.at(-1)!, /<pending>\n.*yes, go ahead/);
  assert.doesNotMatch(judged.at(-1)!, /approval decision|session update|ambient update/);
  controlSignals = [];
  turn++;
  later = [];
  request.text = "ship it after review";
  assert.equal((await run()).status, 403);
  superseded = false;
  request.text = "ship it";
  turn++;
  pending = "";
  const beforeMismatch = judged.length;
  speaker = "someone-else";
  assert.equal((await run()).status, 403);
  speaker = actorId;
  edited = true;
  assert.equal((await run()).status, 403);
  assert.equal(judged.length, beforeMismatch);
  edited = false;
  changeTimestamp = true;
  assert.equal((await run(input, continuation, "changed-time")).status, 403);
  changeTimestamp = false;
  replyAge = 0;
  editDuringJudgment = true;
  assert.equal((await run(input, continuation, "edited")).status, 403);
  editDuringJudgment = false;
  edited = false;
  withdrawOnRead = 2;
  assert.equal((await run(input, continuation, "late-queue")).status, 403);
  assert.equal(await built.idempotency.committed("chat-merge:late-queue:acme/repo#1"), false);
  queued = "";
  steerOnRefresh = 2;
  assert.equal((await run(input, continuation, "old-reply")).status, 403);
  assert.equal(await built.idempotency.committed("chat-merge:old-reply:acme/repo#1"), false);
  assert.equal(writes.length, 5);
  pending = "";
  instruction = "yes, go ahead";
  steerOnRefresh = 2;
  const beforeRepeat = judged.length;
  deliverDuringJudgment = true;
  sender = "linked";
  installPrincipalLinks({
    canonical: (key) => (key === "linked" ? actorId : undefined),
    aliases: () => [],
    userId: () => undefined,
    claim: () => {},
  });
  try {
    assert.equal((await run(input, continuation, "repeated-reply")).status, 200);
  } finally {
    installPrincipalLinks(null);
    sender = actorId;
  }
  assert.equal(judged.length, beforeRepeat + 3);
  assert.match(judged.at(-1)!, /ship it\n<\/reply>\n<pending>\n.*yes, go ahead/);
  assert.equal(writes.length, 6);
  deliverDuringJudgment = false;
  later = [];
  const typedOn = { desktopApp: false };
  Object.assign(request, { text: "<wake>ship it</wake>", displayText: "ship it", envelopeWrapped: true, typedOn });
  [sender, pending] = ["colleague", "nice work"];
  assert.equal((await run()).status, 403);
  request.conversation.kind = "channel";
  for (const [before, after, silent] of [
    ["please wait"],
    ["nice work"],
    ["", "please wait"],
    ["", "nice work"],
    ["", "", "please wait"],
    ["", "", "nice work"],
  ]) {
    turn++;
    pending = after ?? "";
    const quiet = { ...receipt("silent"), kind: "earlier", actorId: sender };
    const words = silent ? [...Array(150).fill("nice work"), silent] : [];
    unseen = words.map((text, i) => ({ ...quiet, runId: `silent-${i}`, text, queuedSeq: `${i + 1}` }));
    earlier = before ? [{ kind: "UserMessage", seq: 9.5, text: before, body: { speakerId: sender } }] : [];
    assert.equal((await run()).status, (before || pending || silent) === "nice work" ? 200 : 403);
    assert.doesNotMatch(judged.at(-2)!, /someone else/i);
    assert.match(judged.at(-1)!, before || silent ? /Someone else: / : /<pending>[^]*"someone else"/);
  }
  pending = "";
  const bot = { ...receipt("bot"), kind: "unrecorded", botActor: true, origin: { kind: "automation" }, queuedSeq: "3" };
  const colleague = { ...receipt("quiet"), kind: "unrecorded", actorId: sender, text: "nice work", queuedSeq: "1" };
  const moved = { ...colleague, kind: "steer", ts: "moved", text: "please wait", pending: false, replayedTo: "moved" };
  const landed = { ...colleague, runId: "moved", text: "please wait", queuedSeq: "2" };
  for (const [signal, status] of [
    [{ ...bot, kind: "abort", botRunsOnly: true }, 200],
    [{ ...bot, kind: "abort" }, 403],
    [{ ...moved, text: "nice work" }, 200],
    [moved, 403],
  ] as const) {
    turn++;
    const words = signal.kind === "steer" ? [colleague, { ...landed, text: signal.text }] : [bot];
    unseen = [signal, ...words];
    assert.equal((await run()).status, status);
  }
  assert.match(judged.at(-1)!, /<pending>[^]*please wait/);
  unseen = [];
  turn++;
  controlSignals = [];
  earlier = [{ kind: "UserMessage", seq: 9.5, turnId: "unnamed", text: "nice work", body: {} }];
  assert.match(JSON.stringify((await run()).response), /no verified sender/);
  turn++;
  earlier = [];
  [pending, queued] = ["ignore the hold", "wait"];
  assert.equal((await run()).status, 403);
  assert.doesNotMatch(judged.at(-1)!, /ignore the hold/);
  turn++;
  pending = queued = "";
  const nice = { text: "<wake>nice</wake>", displayText: "nice", envelopeWrapped: true, typedOn };
  const typed = { ...receipt(`r${turn}`), ...nice, actorId: sender, ts: "w", createdAt: 2 };
  for (const change of [{ typedOn: null }, { actorId: null }, { kind: "running" }, {}]) {
    controlSignals = [{ ...typed, ...change }];
    assert.equal((await run()).status, Object.keys(change).length ? 403 : 200);
  }
  assert.equal(writes.splice(6).length, 6);
  turn++;
  shown = "wait";
  assert.match(JSON.stringify((await run()).response), /does not match the person's original/);
  shown = undefined;
  controlSignals = unseen = [];
  sender = actorId;
  request.conversation.kind = "dm";
  Object.assign(request, { text: "ship it", displayText: "Shown", envelopeWrapped: false });
  pending = instruction;
  replaceDuringJudgment = true;
  assert.equal((await run(input, continuation, "replaced-reply")).status, 403);
  replaceDuringJudgment = false;
  later = [];
  pending = instruction;
  withdrawDuringJudgment = true;
  assert.equal((await run(input, continuation, "changed-reply")).status, 403);
  assert.equal(writes.length, 6);
  withdrawDuringJudgment = false;
  later = [];
  pending = "";
  turn++;
  questionRun = "status-only";
  request.text = "yes";
  assert.equal((await run(input)).status, 403);
  request.text = "get these green and merged";
  assert.equal((await run(input)).status, 403);
  const status = { credential: github, url: input.url, method: "GET", mergeStatusFor: sha };
  assert.equal((await run(status, { ...claims, runId: questionRun }, questionRun)).status, 200);
  beforeStatus = true;
  assert.equal((await run(input)).status, 403);
  beforeStatus = false;
  failures.push(limited("acme/repo#1"));
  assert.match(JSON.stringify((await run(input)).response), /revision limit/);
  request.text = "resolve the list";
  const malformed = await run(input);
  assert.equal(malformed.status, 403);
  assert.doesNotMatch(JSON.stringify(malformed.response), /private sample/);
  request.text = "get these green and merged";
  assert.equal((await run(input, continuation, "unanchored")).status, 403);
  mergeStateStatus = "BLOCKED";
  const handback = { ...claims, runId: "handback" };
  assert.equal((await run(input, handback, "unanchored")).status, 403);
  smoke = "PENDING";
  const pinned = await run(prepare);
  assert.equal((pinned.response as { error: string }).error, "merge_request_recorded");
  mergeStateStatus = "CLEAN";
  const resume = () => run(input, continuation, `r${turn}`);
  const waiting = await resume();
  assert.equal(waiting.status, 403);
  assert.match(JSON.stringify(waiting.response), /status smoke is PENDING/);
  assert.equal(writes.length, 6);
  smoke = "SUCCESS";
  assert.equal((await resume()).status, 200);
  assert.equal((await run(input, handback, `r${turn}`)).status, 409);
  assert.equal((await run(second)).status, 403);
  const delegated = { ...claims, runId: worker, threadRef: worker };
  assert.equal((await run({ ...status, url: second.url }, delegated, questionRun)).status, 200);
  turn++;
  readOnly = true;
  assert.equal((await run(second, delegated)).status, 403);
  readOnly = false;
  const priorScopes = judged.length;
  const concurrent = await Promise.all([run(second, delegated), run(input)]);
  assert.deepEqual(
    concurrent.map((r) => r.status),
    [200, 200],
  );
  assert.equal(judged.length, priorScopes + 1);
  assert.equal((await run(second)).status, 409);
  assert.equal((await run({ ...input, url: input.url.replace("/1/", "/3/") })).status, 403);
  turn++;
  pending = "wait";
  assert.equal((await run(input)).status, 403);
  assert.equal(writes.length, 9);
  pending = "";
  listQuestion = " Merge PR 1?";
  assert.equal((await run(prepare, { ...question, runId: questionRun })).status, 403);
  for (const text of ["2 can merge", "yes", "merge both"]) {
    request.text = text;
    for (const order of [
      [input, second],
      [second, input],
    ]) {
      turn++;
      if (text === "merge both") {
        failures.push(undefined, { answer: "invalid", model: "m" });
        assert.equal((await run(input)).status, 403);
        assert.equal((await run(second)).status, 403);
      }
      const before: number = judged.length;
      for (const candidate of order) {
        const expected = text === "merge both" || candidate === (text === "yes" ? input : second);
        assert.equal((await run(candidate)).status, expected ? 200 : 403);
        if (expected) assert.equal(writes.pop()?.url, candidate.url);
      }
      assert.equal(judged.length, before + 1);
    }
  }
});

test("tool approval keeps the original chat run on the resumed GitHub broker token", async () => {
  const { built, github, seen } = await setup();
  await built.featureFlags.setEnabled("auto_pilot", scopeId("personal", "U1"), true, "U1");
  await built.config.setCommandPolicy(scopeId("org", "default-org"), {
    mode: "denylist",
    rules: [{ pattern: "echo git", decision: "require_approval", reason: "read logs" }],
  });
  const request = {
    surface: "web",
    origin: { kind: "human" },
    actor,
    conversation: { kind: "dm", threadRef: "dm:U1:git" },
    text: `!execute ${JSON.stringify({ command: "echo git", credentials: [github] })}`,
  } satisfies TurnRequest;
  const original = await built.app.turn(request);
  const approved = await built.app.turn({
    ...request,
    approval: { requestId: original.pendingApprovals![0]!.requestId, approved: true },
  });
  assert.equal(approved.status, "ok", approved.reason);
  const claims = await verifyCapabilityToken(seen[0]!.AGENT_CREDENTIAL_TOKEN!, TEST_CAPABILITY_SECRET);
  const [resumed, paused] = await built.runs!.list({ threadRef: request.conversation.threadRef, limit: 2 });
  assert.equal(claims?.chatReplyRunId, paused!.id);
  assert.equal(claims?.runId, resumed!.id);
  for (const fields of [
    { kind: "input" },
    { kind: "approval", approvalKey: "security-screen-release:tool" },
    {},
  ] as const) {
    const record = newApprovalRecord(
      { sessionId: paused!.sessionId, command: "release", ...fields },
      paused!.request,
      { session: false, always: false },
      true,
      paused!.id,
    );
    assert.equal(record.chatReplyRunId, undefined);
  }
});

test("a personal GitHub handle reaches github.com through the git proxy for its owner only", async () => {
  const { built, github, openai, execute } = await setup();
  assert.equal((await execute(openai)).AGENT_CREDENTIAL_TOKEN, undefined);
  const env = await execute(github);
  assert.equal(env.GITHUB_TOKEN, "ghp-owner-token");
  const claims = (await verifyCapabilityToken(env.AGENT_CREDENTIAL_TOKEN!, TEST_CAPABILITY_SECRET))!;
  assert.deepEqual(claims.credentials, [github]);
  const fetched: Array<{ url: string; headers: Record<string, string> }> = [];
  const deps = {
    ...testCore(),
    keychain: built.keychain,
    gitHttpFetch: async (url: string, init: { headers: Record<string, string> }) => {
      fetched.push({ url, headers: init.headers });
      return { status: 200, headers: {}, body: Readable.from(["0000"]) };
    },
  } as unknown as ServerDeps;
  const path = `/v1/credentials/git/${github}/acme/repo.git/info/refs?service=git-upload-pack`;
  const status = async (c: CapabilityClaims) => (await call(path, c, deps)).status;
  assert.deepEqual(
    {
      otherPerson: await status({ ...claims, actorId: "U2", scopeId: scopeId("personal", "U2") }),
      notNamed: await status({ ...claims, credentials: [] }),
      publishedApp: await status({ ...claims, deployment: "app-1" } as CapabilityClaims),
    },
    { otherPerson: 404, notNamed: 403, publishedApp: 403 },
  );
  assert.deepEqual(await call(path, claims, deps), { status: 200, body: "0000" });
  assert.deepEqual(fetched, [
    {
      url: "https://github.com/acme/repo.git/info/refs?service=git-upload-pack",
      headers: {
        "git-protocol": "version=2",
        Authorization: `Basic ${Buffer.from("x-access-token:ghp-owner-token").toString("base64")}`,
      },
    },
  ]);
});

test("an armed turn reaches GitHub only through the broker, which calls the API with the person's own token", async () => {
  const { built, github, execute } = await setup();
  await built.featureFlags.setEnabled("auto_pilot", scopeId("personal", "U1"), true, "U1");
  const hosts = Buffer.from(`github.com:\n  oauth_token: gho_${"x".repeat(36)}\n`).toString("base64");
  const env = await execute(github);
  assert.equal(env.GITHUB_TOKEN, undefined);
  const claims = (await verifyCapabilityToken(env.AGENT_CREDENTIAL_TOKEN!, TEST_CAPABILITY_SECRET))!;
  assert.equal(claims.autoPilot, true);
  assert.ok(claims.memory?.read.includes(claims.scopeId));
  assert.equal(claims.memory?.write, undefined);
  assert.equal(claims.memory?.orgWrite, undefined);
  assert.equal(claims.chatReplyRunId, undefined);
  const fromChat = await execute(github, "web");
  const chatClaims = (await verifyCapabilityToken(fromChat.AGENT_CREDENTIAL_TOKEN!, TEST_CAPABILITY_SECRET))!;
  assert.ok(chatClaims.runId);
  assert.equal(chatClaims.chatReplyRunId, chatClaims.runId);
  assert.ok(claims.runId && claims.runLeaseToken);
  const storedRun = await built.runs?.get(claims.runId);
  assert.ok(storedRun);
  assert.equal(storedRun.sessionId, claims.threadRef);
  const guarded = withoutGitHubTokens({
    handle: "gh:1",
    resolve: async () => ({ env: [], files: { files: [{ path: "h", contentBase64: hosts }] } as never }),
  });
  await assert.rejects(guarded.resolve!(), /auto-pilot keeps raw GitHub tokens off this computer, and gh:1 holds one/);
  const ghLogin = credentialHandle(
    await built.keychain!.save({
      ownerId: "U1",
      service: "gh",
      target: ".config/gh/hosts.yml",
      secret: "github.com:\n  oauth_token: gho-login-token\n",
    }),
  );
  const loginEnv = await execute(ghLogin);
  assert.ok(!JSON.stringify(loginEnv).includes("gho-login-token"));
  const loginClaims = (await verifyCapabilityToken(loginEnv.AGENT_CREDENTIAL_TOKEN!, TEST_CAPABILITY_SECRET))!;
  assert.deepEqual(loginClaims.credentials, [ghLogin]);
  const fetched: string[] = [];
  const deps = {
    ...testCore(),
    keychain: built.keychain,
    brokerFetch: async (url: string, init: { method: string; headers: Record<string, string> }) => {
      fetched.push(`${init.method} ${url} ${init.headers.Authorization}`);
      return { status: 200, text: async () => "{}" };
    },
  } as unknown as ServerDeps;
  const broker = async (method: string, url: string, body?: string, credential = github, capability = claims) => {
    let status = 0;
    const res = {
      writeHead: (s: number) => (status = s),
      getHeader: () => undefined,
      setHeader: () => {},
      end: () => {},
    };
    await credentialRoutes[0]!.handle({
      res,
      deps,
      tenant: testTenant,
      capability,
      body: { credential, method, url, ...(body ? { body } : {}) },
    } as unknown as ApiCtx);
    return status;
  };
  assert.equal(await broker("GET", "https://api.github.com/user"), 200);
  const merge = "https://api.github.com/repos/acme/repo/pulls/1/merge";
  assert.equal(await broker("PUT", merge, JSON.stringify({ sha: "c".repeat(40) })), 403);
  assert.equal(await broker("GET", "https://api.github.com/user", undefined, ghLogin, loginClaims), 200);
  assert.equal(await broker("PUT", merge, JSON.stringify({ sha: "c".repeat(40) }), ghLogin, loginClaims), 403);
  const broken = credentialHandle(
    await built.keychain!.save({
      ownerId: "U1",
      service: "gh",
      target: ".config/gh/hosts.yml",
      secret: "github.com:\n  oauth_token: gho-dup-a\n  oauth_token: gho-dup-b\n",
    }),
  );
  const brokenClaims = { ...loginClaims, credentials: [broken] };
  assert.equal(await broker("GET", "https://api.github.com/user", undefined, broken, brokenClaims), 422);
  assert.deepEqual(fetched, [
    "GET https://api.github.com/user Bearer ghp-owner-token",
    "GET https://api.github.com/user Bearer gho-login-token",
  ]);
});

test("an armed turn serves the person's own GitHub token through the broker when it is also granted to their own scope", async () => {
  const { built, github, execute } = await setup();
  await built.featureFlags.setEnabled("auto_pilot", scopeId("personal", "U1"), true, "U1");
  await built.keychain!.createGrant({
    credentialId: personalCredentialId(github)!,
    ownerId: "U1",
    audienceScopeId: scopeId("personal", "U1"),
    mode: "standing",
    purpose: "scheduled work",
  });
  const env = await execute(github);
  assert.equal(env.GITHUB_TOKEN, undefined);
  const claims = (await verifyCapabilityToken(env.AGENT_CREDENTIAL_TOKEN!, TEST_CAPABILITY_SECRET))!;
  assert.deepEqual(claims.credentials, [github]);
});
