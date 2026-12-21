import { fakeRes } from "./support/route-response.ts";
import { clearedReview, githubPull } from "./support/reviewed-pull.ts";
import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { installPrincipalLinks } from "../src/directory/person.ts";
import { runResultDelivery } from "../src/delivery/run-result-delivery.ts";
import { chatBefore } from "../src/auto-pilot/merge-chat.ts";
import { PARENT_INTERRUPT, USER_STOP } from "../src/sessions/session-syscalls.ts";
import assert from "node:assert/strict";
import { Readable, PassThrough } from "node:stream";
import { finished } from "node:stream/promises";
import { buildApp, signedConfig } from "./support/orchestrator-app.ts";
import { selectDefaultSandbox } from "./support/default-sandbox.ts";
import { TEST_CAPABILITY_SECRET } from "./support/test-config.ts";
import { testCore } from "./support/build-app.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { testPgPool } from "./support/test-database.ts";
import { createMergeQuestionStore, mergeClaimKey } from "../src/auto-pilot/merge-questions.ts";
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
  const built = buildApp(signedConfig());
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
  return { built, github: credentialHandle(github), openai: credentialHandle(openai), execute, seen };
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
  const autoPilotAsk = async () => ({ model: "test", answer: JSON.stringify({ consent: true, requests: ["o/r#7"] }) });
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
  for (const mode of ["readonly", "stale", "base", "untiered", "needs-human"]) {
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
  await built.signals.send(opened.run.id, { kind: "abort", reason: USER_STOP });
  assert.equal(await send({ number: 77 }, delegated), undefined);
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
  const before = calls;
  steer = true;
  answer = "submit";
  await send({ number: 46 });
  assert.equal(calls, before + 1);
  assert.equal((await jobs()).length, 4);
  answer = "disconnect";
  assert.equal(await send({ number: 48 }), true);
  assert.ok(client.signal.aborted);
  assert.equal((await jobs()).length, 4);
  answer = "absent";
  await send({ number: 51 });
  assert.equal((await jobs()).length, 4);
  client = new AbortController();
  assert.equal(await send({ number: 49 }), true);
  await built.signals.send(run.id, { kind: "abort", reason: USER_STOP });
  answer = "submit";
  assert.equal(await send({ number: 50 }), undefined);
  assert.equal((await jobs()).length, 4);
});

async function mergeSession(surface = "web") {
  const config = signedConfig();
  const built = buildApp(config);
  const threadRef = randomUUID();
  const scope = scopeId("personal", "U1");
  const { id: sessionId } = await built.sessions.getOrCreateByThread(threadRef, "dm", scope, undefined, surface);
  const actor = { id: "U1", type: "internal" as const };
  const question = (runId: string) => ({
    key: `chat-pr-question:${runId}`,
    actorId: actor.id,
    threadRef,
    owner: "example",
    repo: "app",
    number: 1,
    from: "b".repeat(40),
    sha: "a".repeat(40),
  });
  const makeWatch = (number: number) =>
    built.crons.create({
      owner: actor.id,
      ownerScopeId: scopeId("personal", actor.id),
      createdBy: actor.id,
      sessionRef: threadRef,
      watchKey: `github.com/example/app#${number}`,
      watchSubmitSha: "a".repeat(40),
      action: "check CI",
      schedule: { firstFireAt: Date.now() + 60000 },
    });
  const enqueue = (text: string, deliveryTarget?: string, sessionId = threadRef) =>
    built.runs.enqueue({
      sessionId,
      request: {
        actor,
        surface,
        ...(deliveryTarget ? { deliveryTarget } : {}),
        origin: { kind: "human" },
        conversation: { kind: "dm", threadRef, audience: [actor] },
        text,
      },
    });
  const finish = async (id: string, seq: number) => {
    const { runs } = built;
    const active = await runs.claimById(id, "worker", 60000);
    await runs.noteTurnUserSeq(id, seq);
    await runs.complete(
      id,
      active!.leaseToken!,
      surface === "web" ? { status: "ok", reply: "done" } : { status: "silent", sessionId },
    );
    const fire = await enqueue("check", undefined, randomUUID());
    const live = await runs.claimById(fire.run.id, "worker", 60000);
    assert.ok(live?.leaseToken);
    return { live, original: (await runs.get(id))! };
  };
  return { built, sessionId, threadRef, config, actor, question, makeWatch, enqueue, finish };
}

const fileMeta = { name: "note", mimetype: "text/plain", sizeBytes: 1 };
const attachments = [{ ...fileMeta, blobId: "blob" }];
const cards = ["deploymentAccess", "commandApprovalId", "keychainAskId"];

test("a submission claim checks the transcript, queue, lease and question in the same statement", async () => {
  const { built, config, sessionId, threadRef, actor, question, makeWatch, enqueue, finish } = await mergeSession();
  const { runs, signals, sessions, mergeQuestions: questions } = built;
  assert.ok(questions);
  const first = await makeWatch(1);
  const { run: prior } = await enqueue("hold", threadRef);
  const processing = await runs.claimById(prior.id, "worker", 60000);
  assert.ok(processing?.leaseToken);
  const q = question(prior.id);
  assert.ok(await questions.record(testTenant, q));
  const post = await sessions.append(
    { sessionId, turnId: prior.id },
    { kind: "AgentMessage", text: "Merge it?", body: {} },
  );
  await runs.complete(prior.id, processing.leaseToken, {
    status: "ok",
    reply: "Merge it?",
    sessionId,
    sourceAssistantEntrySeq: post.seq,
  });
  const mirror = runResultDelivery((await runs.get(prior.id))!);
  assert.ok(mirror);
  await built.deliveries.enqueue(mirror);
  const away = await built.deliveries.enqueue({
    destination: { type: "slack", target: "C2" },
    attachments,
    text: "Notice",
    idempotencyKey: randomUUID(),
    provenance: mirror.provenance,
  });
  await sessions.appendMany({ sessionId, turnId: prior.id }, [
    { kind: "ToolCall", callId: "away", body: { action: "reach", channel: "elsewhere", bytes: 6, files: 1 } },
    { kind: "ToolResult", callId: "away", body: { action: "reach", ok: true, deliveryId: away.id, files: [fileMeta] } },
  ]);
  const ackAt = Date.now();
  const { run } = await enqueue("yes");

  const append = (turnId: string, text: string) =>
    sessions.append({ sessionId, turnId }, { kind: "UserMessage", text, body: { speakerId: actor.id } });
  const last = await append(run.id, "yes");
  const { live, original } = await finish(run.id, last.seq);
  const read = () => signals.chatSignals(testTenant, [run.id, live.id], [threadRef, live.sessionId]);
  const before = await read();
  const pendingQuestion = await questions.matches(testTenant, q, run.createdAt);
  assert.ok(pendingQuestion && typeof pendingQuestion !== "string");
  const bind = (text: string, request = run.request) =>
    questions.bindPost(testTenant, pendingQuestion, sessionId, { ...run, request, turnUserSeq: last.seq }, [text]);
  assert.equal(await bind("Merge it?"), "there is no unique verified delivery for this question");
  await built.deliveries.ack(away.id, ackAt, 1, "1.9");
  assert.equal(await bind("Changed?"), "the question text differs from the delivered post");
  assert.equal(
    await bind("Merge it?", { ...run.request, clientSurface: undefined, surface: "other" }),
    "the reply is not from web or Slack",
  );
  const web = await bind("Merge it?");
  assert.ok(typeof web !== "string");
  const recorded = web.question;
  const scheduled = (cron: typeof first, since = cron.createdAt) =>
    questions.claim(testTenant, recorded, live, original, before, last, { kind: "watch", cron, since });
  const pool = createPgPool(config.databaseUrl!);
  const db = pool.forTenant(testTenant);
  for (const key of cards) {
    const destination = { type: "principal", target: actor.id, [key]: randomUUID() };
    const standalone = await built.deliveries.enqueue({ destination, text: "card", idempotencyKey: randomUUID() });
    await db.q(
      `UPDATE deliveries SET created_at=$3,delivered_at=$3,recipient_thread_ref='dm:D2' WHERE tenant_id=$1 AND id=$2`,
      [testTenant.id, standalone.id, ackAt],
    );
    assert.equal(
      await questions.bindPost(testTenant, recorded, sessionId, { ...run, turnUserSeq: last.seq }, ["Merge it?"]),
      "there is no unique verified delivery for this question",
    );
    assert.deepEqual(await scheduled(first), { hold: "the delivered question changed or is no longer verifiable" });
    await db.q("DELETE FROM deliveries WHERE tenant_id=$1 AND id=$2", [testTenant.id, standalone.id]);
  }
  const unrelated = "other-person@example.test";
  for (const id of [unrelated, actor.id]) await built.users.record({ id, source: "turn", at: Date.now() });
  const otherCard = await built.deliveries.enqueue({
    destination: { type: "principal", target: unrelated, commandApprovalId: randomUUID() },
    text: "card",
    idempotencyKey: randomUUID(),
  });
  await db.q("UPDATE deliveries SET created_at=$3 WHERE tenant_id=$1 AND id=$2", [testTenant.id, otherCard.id, ackAt]);
  assert.deepEqual(
    await questions.bindPost(testTenant, recorded, sessionId, { ...run, turnUserSeq: last.seq }, ["Merge it?"]),
    web,
  );
  await db.q("DELETE FROM deliveries WHERE tenant_id=$1 AND id=$2", [testTenant.id, otherCard.id]);
  const result = (await runs.get(prior.id))!.result;
  for (const extra of [
    { stopped: true },
    { pendingApprovals: [{}] },
    { reply: undefined },
    { reply: "Different" },
    { attachments: [{ name: "notice" }] },
    { retracted: ["notice"] },
    { sessionId: randomUUID() },
    null,
  ]) {
    const params = [testTenant.id, prior.id, JSON.stringify({ ...result, ...extra })];
    await pool.forTenant(testTenant).q("UPDATE runs SET result=$3 WHERE tenant_id=$1 AND id=$2", params);
    if (!extra) break;
    assert.equal(
      await questions.bindPost(testTenant, recorded, sessionId, { ...run, turnUserSeq: last.seq }, ["Merge it?"]),
      "there is no unique verified delivery for this question",
    );
    assert.deepEqual(await scheduled(first), { hold: "the delivered question changed or is no longer verifiable" });
  }
  await pool.close();
  assert.equal(await scheduled(first), "changed");
  const next = await makeWatch(2);
  const steerId = await signals.send(prior.id, { kind: "steer", text: "stop", ts: "stop" });
  assert.ok(steerId);
  await signals.acknowledge(prior.id, steerId);
  assert.equal(await scheduled(next), "changed");
  const replacement = await makeWatch(3);
  assert.equal(await scheduled(replacement, run.createdAt), "changed");
  assert.deepEqual(await scheduled(replacement, 0), { hold: "the watch or retention window expired" });
  await built.crons.setEnabled(next.id, false);
  assert.deepEqual(await scheduled(next), { hold: "the watch changed or stopped" });
  const notice = await built.deliveries.enqueue({
    destination: { type: "web", target: threadRef },
    text: "Other report",
    idempotencyKey: randomUUID(),
  });
  await built.deliveries.ack(notice.id, run.createdAt);
  assert.deepEqual(await scheduled(replacement), { hold: "the delivered question changed or is no longer verifiable" });
  assert.equal(
    await questions.bindPost(testTenant, recorded, sessionId, { ...run, turnUserSeq: last.seq }, ["Merge it?"]),
    "there is no unique verified delivery for this question",
  );
  const claim = (snapshot: typeof before, lease = live) =>
    questions.claim(testTenant, recorded, lease, run, snapshot, last);
  await signals.send(run.id, { kind: "steer", text: "yes", ts: "repeat" });
  assert.equal(await claim(before), "changed");
  const fresh = await read();
  assert.equal(await claim(fresh, { ...live, leaseToken: "superseded" }), "expired");
  assert.deepEqual((await Promise.all([claim(fresh), claim(fresh)])).sort(), ["claimed", "used"]);
  await append(randomUUID(), "wait");
  assert.equal(await claim(fresh), "changed");
  await questions.record(testTenant, { ...q, number: 2 });
  assert.equal(await claim(fresh), "expired");
  const completed = (seq: number) =>
    signals.chatSignals(testTenant, [], [threadRef], { kind: "live", completed: { [run.id]: seq } });
  assert.equal((await completed(last.seq)).at(-1)?.kind, "done");
  assert.deepEqual(await completed(last.seq + 1), []);
});

for (const kind of ["files", "post", "reach", "actionless", "failure"] as const)
  test(`an intervening ${kind} without delivery proof blocks web binding`, async () => {
    const { built, sessionId, question, enqueue } = await mergeSession();
    const { run } = await enqueue("check");
    const live = await built.runs.claimById(run.id, "worker", 60000);
    assert.ok(live?.leaseToken);
    const store = built.mergeQuestions!;
    const q = question(run.id);
    assert.ok(await store.record(testTenant, q));
    const turn = { sessionId, turnId: run.id };
    const post = await built.sessions.append(turn, { kind: "AgentMessage", text: "Merge?", body: {} });
    if (kind === "failure")
      await built.sessions.append(turn, { kind: "Error", errorCode: "turn_failure", text: "Failed" });
    else if (kind === "files")
      await built.sessions.append(turn, {
        kind: "AgentMessage",
        variant: "files_delivered",
        body: { files: [{ artifactId: "file" }] },
      });
    else
      await built.sessions.append(turn, {
        kind: "ToolResult",
        callId: "orphan",
        body: kind === "actionless" ? { deliveryId: randomUUID(), ok: true } : { action: kind, ok: true },
      });
    await built.runs.complete(run.id, live.leaseToken, {
      status: "ok",
      sessionId,
      reply: "Merge?",
      sourceAssistantEntrySeq: post.seq,
    });
    const { run: reply } = await enqueue("yes");
    const last = await built.sessions.append(
      { sessionId, turnId: reply.id },
      { kind: "UserMessage", text: "yes", body: { speakerId: "U1" } },
    );
    const registered = await store.matches(testTenant, q, reply.createdAt);
    assert.ok(registered && typeof registered !== "string");
    assert.equal(
      await store.bindPost(testTenant, registered, sessionId, { ...reply, turnUserSeq: last.seq }, ["Merge?"]),
      "there is no unique verified delivery for this question",
    );
  });

test("scheduled Slack questions require the original delivery through the claim", async () => {
  const { built, threadRef, sessionId, config, actor, question, makeWatch, enqueue, finish } =
    await mergeSession("slack");
  assert.ok(config.databaseUrl);
  const pool = createPgPool(config.databaseUrl);
  const { runs, sessions, deliveries, mergeQuestions: questions } = built;
  assert.ok(questions);
  const target = "D1:1.2",
    text = "Merge after CI?",
    scope = scopeId("personal", actor.id);
  const { run } = await enqueue("Check CI", target);
  const processing = await runs.claimById(run.id, "worker", 60000);
  assert.ok(processing?.leaseToken);
  const q = question(run.id);
  assert.ok(await questions.record(testTenant, q));
  const delivery = await deliveries.enqueue({
    destination: { type: "slack", target },
    text,
    idempotencyKey: run.id,
    provenance: {
      trigger: "conversation",
      surface: "slack",
      fireKey: run.id,
      sourceScopeId: scope,
      sourceThreadRef: threadRef,
      sourceSessionId: sessionId,
      sourceRunId: run.id,
    },
  });
  const away = await deliveries.enqueue({
    destination: { type: "slack", target: "D1:1.8" },
    text: "Other thread",
    idempotencyKey: randomUUID(),
    provenance: delivery.provenance,
  });
  const otherTurn = randomUUID();
  const reach = await deliveries.enqueue({
    destination: { type: "group", target: "G2" },
    attachments,
    text: "Notice",
    idempotencyKey: randomUUID(),
    provenance: { ...delivery.provenance!, sourceRunId: otherTurn, fireKey: otherTurn },
  });
  const dm = await deliveries.enqueue({
    destination: { type: "principal", target: "alias" },
    text: "Notice",
    idempotencyKey: randomUUID(),
    provenance: reach.provenance,
  });
  const at = Date.now();
  await sessions.appendMany({ sessionId, turnId: otherTurn }, [
    { kind: "ToolCall", callId: "dm", body: { action: "reach", recipient: "alias", bytes: 6 } },
    { kind: "ToolResult", callId: "dm", body: { action: "reach", ok: true, deliveryId: dm.id } },
    { kind: "ToolCall", callId: "reach", body: { action: "reach", participants: ["a", "b"], bytes: 6, files: 1 } },
    {
      kind: "ToolResult",
      callId: "reach",
      body: { action: "reach", ok: true, deliveryId: reach.id, files: [fileMeta] },
    },
  ]);
  await sessions.appendMany({ sessionId, turnId: run.id }, [
    { kind: "ToolResult", callId: "invalid", isError: true, body: { action: "post", error: "post_cannot_address" } },
    { kind: "ToolCall", callId: "q", body: { action: "post", text } },
    { kind: "ToolResult", callId: "q", body: { action: "post", ok: true, deliveryId: delivery.id } },
    { kind: "AgentMessage", text: "Suppressed", body: {} },
    { kind: "ToolCall", callId: "edit", body: { action: "edit", ref: "1.4" } },
    { kind: "ToolCall", callId: "delete", body: { action: "delete", ref: "1.6" } },
    { kind: "ToolCall", callId: "away", body: { action: "post", text: away.text } },
    { kind: "ToolResult", callId: "away", body: { action: "post", ok: true, deliveryId: away.id } },
  ]);
  await runs.complete(run.id, processing.leaseToken, { status: "silent", sessionId });
  const card = { type: "principal", target: actor.id, keychainAskId: randomUUID() };
  const pending = await deliveries.enqueue({
    destination: dm.destination,
    text: "Notice",
    idempotencyKey: randomUUID(),
  });
  const { run: reply } = await enqueue("yes, once green", target);
  const last = await sessions.append(
    { sessionId, turnId: reply.id },
    { kind: "UserMessage", text: reply.request.text, body: { speakerId: actor.id } },
  );
  const { live, original } = await finish(reply.id, last.seq);
  const db = pool.forTenant(testTenant);
  const registration = await questions.registeredTurn(testTenant, sessionId, last.seq);
  assert.equal(registration?.id, run.id);
  assert.ok(registration.start < last.seq);
  const registered = await questions.matches(testTenant, q, reply.createdAt);
  assert.ok(registered && typeof registered !== "string");
  const bind = (q = registered, turnUserSeq = last.seq) =>
    questions.bindPost(testTenant, q, sessionId, { ...reply, turnUserSeq }, [text, away.text]);
  assert.equal(
    await questions.bindPost(testTenant, registered, sessionId, { ...reply, turnUserSeq: last.seq }, [
      "Details. ".repeat(600) + text,
    ]),
    "the Slack question cannot be verified as a single post",
  );
  const missing = "there is no unique verified delivery for this question";
  assert.equal(await bind(), missing);
  await deliveries.ack(delivery.id, at, 1, "1.3");
  assert.equal(await bind(), missing);
  await deliveries.ack(away.id, at, 1, "1.9");
  await deliveries.ack(reach.id, at, 1, "1.7");
  await deliveries.ack(dm.id, at);
  await deliveries.recordRecipientThread(dm.id, "dm:D2", at);
  assert.equal(await bind(), missing);
  await deliveries.ack(pending.id, reply.createdAt);
  assert.equal(await bind(), missing);
  await deliveries.recordRecipientThread(pending.id, "dm:D1:1.8", at);
  const [old] = await db.q("UPDATE idempotency SET json=json-'boundary' WHERE tenant_id=$1 AND id=$2 RETURNING json", [
    testTenant.id,
    q.key,
  ]);
  assert.ok(old);
  const unbound = await questions.matches(testTenant, q, reply.createdAt);
  assert.ok(unbound && typeof unbound !== "string");
  assert.equal(await bind(unbound), missing);
  await db.q("UPDATE idempotency SET json=$3::jsonb WHERE tenant_id=$1 AND id=$2", [
    testTenant.id,
    q.key,
    JSON.stringify(registered),
  ]);
  const created = (at: number) =>
    db.q("UPDATE deliveries SET created_at=$3 WHERE tenant_id=$1 AND id=$2", [testTenant.id, delivery.id, at]);
  const ack = (id: string, time: number | null) =>
    db.q("UPDATE deliveries SET delivered_at=$3 WHERE tenant_id=$1 AND id=$2", [testTenant.id, id, time]);
  for (const { id } of [reach, away]) {
    await ack(id, null);
    assert.equal(await bind(), missing);
    await ack(id, at);
  }
  await created(registered.at - 1);
  assert.equal(await bind(), missing);
  await created(delivery.createdAt);
  for (const ts of ["1.4", "1.6", "1.3"]) {
    await db.q("UPDATE deliveries SET message_ts=$3 WHERE tenant_id=$1 AND id=$2", [testTenant.id, delivery.id, ts]);
    if (ts !== "1.3") assert.equal(await bind(), missing);
  }
  const slack = await bind();
  assert.ok(typeof slack !== "string");
  assert.equal(slack.text, text);
  const bound = slack.question;
  assert.deepEqual(await bind(bound), slack);
  const cron = await makeWatch(1);
  const claim = () =>
    questions.claim(testTenant, bound, live, original, [], last, { kind: "watch", cron, since: reply.createdAt });
  const set = async (ts: string, body: string) =>
    db.q("UPDATE deliveries SET message_ts=$3,text=$4 WHERE tenant_id=$1 AND id=$2 RETURNING id", [
      testTenant.id,
      delivery.id,
      ts,
      body,
    ]);
  assert.equal((await set("1.4", text)).length, 1);
  const hold = { hold: "the delivered question changed or is no longer verifiable" };
  assert.deepEqual(await claim(), hold);
  await set("1.3", "Changed");
  assert.deepEqual(await claim(), hold);
  await set("1.3", text);
  for (const { id } of [reach, away]) {
    await ack(id, null);
    assert.deepEqual(await claim(), hold);
    await ack(id, at);
  }
  const route = (ref: string | null) =>
    db.q("UPDATE deliveries SET recipient_thread_ref=$3 WHERE tenant_id=$1 AND id=$2", [testTenant.id, dm.id, ref]);
  for (const ref of [null, "dm:D1:1.2"]) {
    await route(ref);
    assert.equal(await bind(bound), missing);
    assert.deepEqual(await claim(), hold);
  }
  await route("dm:D2");
  const destinationSql = "UPDATE deliveries SET destination=$3 WHERE tenant_id=$1 AND id=$2";
  const filesSql = "UPDATE deliveries SET attachments=$3 WHERE tenant_id=$1 AND id=$2";
  for (const files of [
    null,
    JSON.stringify([...attachments, ...attachments]),
    JSON.stringify([{ ...attachments[0], name: "other" }]),
  ]) {
    await db.q(filesSql, [testTenant.id, reach.id, files]);
    assert.equal(await bind(bound), missing);
    assert.deepEqual(await claim(), hold);
  }
  await db.q(filesSql, [testTenant.id, reach.id, JSON.stringify(attachments)]);
  for (const row of [dm, pending]) {
    for (const key of cards) {
      const dest = { ...row.destination, [key]: randomUUID() };
      await db.q(destinationSql, [testTenant.id, row.id, JSON.stringify(dest)]);
      assert.equal(await bind(bound), missing);
      assert.deepEqual(await claim(), hold);
    }
    await db.q(destinationSql, [testTenant.id, row.id, JSON.stringify(row.destination)]);
  }
  await db.q(
    `UPDATE deliveries SET destination='{"type":"principal","target":"alias"}',recipient_thread_ref='dm:D1:other' WHERE tenant_id=$1 AND id=$2`,
    [testTenant.id, pending.id],
  );
  assert.equal(await bind(bound), missing);
  assert.deepEqual(await claim(), hold);
  const unresolved = {
    type: "web",
    target: "different",
    webTranscript: { kind: "slack_reply", sessionId, ts: "1.6", name: "A", speakerId: actor.id },
  };
  for (const destination of [unresolved, { type: "web", target: threadRef }, { type: "slack", target: "C9" }]) {
    const params = [testTenant.id, pending.id, JSON.stringify(destination)];
    await db.q(
      `UPDATE deliveries SET destination=$3,delivered_at=NULL,recipient_thread_ref=NULL,
      provenance=NULL WHERE tenant_id=$1 AND id=$2`,
      params,
    );
    assert.equal(await bind(bound), missing);
    assert.deepEqual(await claim(), hold);
  }
  await db.q("DELETE FROM deliveries WHERE tenant_id=$1 AND id=$2", [testTenant.id, pending.id]);
  for (const state of [{ stopped: true }, { pendingApprovals: [{}] }, { status: "pending_approval" }, null]) {
    const params = [testTenant.id, reply.id, JSON.stringify({ ...original.result, ...state })];
    await db.q("UPDATE runs SET result=$3 WHERE tenant_id=$1 AND id=$2", params);
    if (state) assert.deepEqual(await claim(), { hold: "the original reply changed or did not finish normally" });
  }
  assert.equal(await questions.consumed(testTenant, reply.id, bound), false);
  assert.equal(await claim(), "claimed");
  assert.equal(await questions.consumed(testTenant, reply.id, bound), true);
  assert.equal(await claim(), "used");
  const ref = { messageTs: "1.3" };
  for (const destination of [
    { type: "slack", target: "D1", edit: ref },
    { type: "slack", target: "D1", delete: ref },
    { type: "principal", target: actor.id, delete: ref },
    { ...card, threadTs: "1.4" },
    card,
    { type: "principal", target: "alias@example.test", commandApprovalId: randomUUID() },
    { type: "principal", target: "other-alias", commandApprovalId: randomUUID() },
    { type: "group", target: "D1", edit: ref },
    { type: "group", target: "D1", delete: ref },
    { type: "slack", target },
    { type: "slack", target: "D1" },
    { type: "group", target: "D1:ambiguous" },
  ]) {
    const mutation = await deliveries.enqueue({
      destination,
      text: "CI status",
      idempotencyKey: destination === card ? `ask:${card.keychainAskId}:notice` : randomUUID(),
    });
    await deliveries.ack(mutation.id, !("edit" in destination || "delete" in destination) ? at : Date.now());
    assert.equal(await bind(bound), missing);
    assert.deepEqual(await claim(), hold);
    await db.q("DELETE FROM deliveries WHERE tenant_id=$1 AND id=$2", [testTenant.id, mutation.id]);
  }
  const other = "unrelated@example.test";
  for (const id of [actor.id, other]) await built.users.record({ id, source: "turn", at });
  const unrelated = await deliveries.enqueue({
    destination: { ...card, target: other },
    text: "Other",
    idempotencyKey: randomUUID(),
  });
  await db.q("UPDATE deliveries SET created_at=$3 WHERE tenant_id=$1 AND id=$2", [testTenant.id, unrelated.id, at]);
  assert.equal(await claim(), "used");
  const sync = await deliveries.enqueue({
    destination: card,
    text: "Resolved",
    idempotencyKey: `ask:${card.keychainAskId}:resolved`,
  });
  await deliveries.ack(sync.id, at);
  assert.equal(await claim(), "used");
  for (const destination of [
    { type: "slack", target, delete: { messageTs: "1.5" } },
    { type: "slack", target, edit: { messageTs: "1.5" } },
    { type: "principal", target: actor.id, delete: { messageTs: "1.5" } },
  ]) {
    const other = await deliveries.enqueue({ destination, text: "", idempotencyKey: randomUUID() });
    await deliveries.ack(other.id, at);
    assert.equal(await claim(), "used");
  }
  const fireRef = randomUUID();
  const fire = await sessions.getOrCreateByThread(fireRef, "dm", scope, undefined, "slack");
  await built.crons.recordFire(cron.id, {
    fireKey: "earlier",
    threadRef: fireRef,
    firedAt: Date.now(),
    endedAt: Date.now(),
    status: "ok",
  });
  assert.equal(await claim(), "used");
  const stop = await deliveries.enqueue({
    destination: {
      type: "web",
      target: fireRef,
      webTranscript: { kind: "slack_reply", sessionId: fire.id, ts: "2.1", name: "A", speakerId: actor.id },
    },
    text: "stop",
    idempotencyKey: randomUUID(),
  });
  assert.equal(await claim(), "changed");
  await deliveries.ack(stop.id, Date.now());
  assert.equal(await claim(), "changed");
  await db.q("DELETE FROM deliveries WHERE tenant_id=$1 AND id=$2", [testTenant.id, stop.id]);
  assert.equal((await sessions.getItems(fire.id, { messagesOnly: "user" })).at(-1)?.text, "stop");
  assert.equal(await claim(), "changed");
  await built.crons.delete(cron.id);
  const replacement = await makeWatch(1);
  assert.equal(replacement.id, cron.id);
  assert.equal(
    await questions.claim(testTenant, bound, live, original, [], last, {
      kind: "watch",
      cron: replacement,
      since: reply.createdAt,
    }),
    "changed",
  );
  await pool.close();
  await sessions.append(
    { sessionId, turnId: run.id },
    { kind: "ToolCall", callId: "status", body: { action: "post", text: "CI update" } },
  );
  const again = await sessions.append(
    { sessionId, turnId: reply.id },
    { kind: "UserMessage", text: "yes", body: { speakerId: actor.id } },
  );
  assert.equal(await bind(bound, again.seq), missing);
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
  const check = async (age: number, requests: string[]) =>
    built.mergeQuestions!.scope(testTenant, run, "prior", "list", text, age, async () => {
      calls++;
      return { consent: true, requests };
    });
  const original = ["example/app#1", "example/app#2"];
  assert.equal((await check(0, original)).consent, true);
  assert.equal((await check(25, ["EXAMPLE/app#2", original[0]!])).consent, true);
  assert.equal((await check(25, original)).consent, true);
  assert.equal((await check(26, [...original, "example/app#3"])).consent, "ask");
  assert.equal((await check(26, original)).consent, "ask");
  assert.equal(calls, 3);
});

test("a split merge question keeps the scope stated before a long tool run", async (t) => {
  const {
    built: { sessions },
    sessionId,
    threadRef: thread,
  } = await mergeSession();
  const turnId = randomUUID(),
    id = randomUUID();
  await sessions.appendMany({ sessionId, turnId }, [
    { kind: "UserMessage", text: "status?", body: {} },
    { kind: "ToolCall", callId: "scope", body: { action: "post", text: "Only this revision." } },
    { kind: "ToolResult", callId: "scope", body: { ok: true } },
    { kind: "SteeringMessage", text: "Understood.", body: { speakerId: "U1" } },
    ...Array.from({ length: 105 }, (_, i) => ({ kind: "ToolCall" as const, callId: String(i), body: {} })),
    { kind: "UserMessage", text: "A tool was approved.", hidden: true, body: {} },
    { kind: "ToolCall", callId: "question", body: { action: "post", text: "Merge it?" } },
    { kind: "ToolResult", callId: "question", body: { ok: true } },
  ]);
  const reply = await sessions.append({ sessionId, turnId: id }, { kind: "UserMessage", text: "yes", body: {} });
  const chat = await chatBefore(sessions, { id, sessionId: thread, turnUserSeq: reply.seq });
  assert.ok(!("why" in chat));
  assert.equal(chat.text, "QM: Only this revision.\n\nPerson: Understood.\n\nQM: Merge it?");
  const queries = t.mock.method(sessions, "getItems");
  const registered = await chatBefore(sessions, { id, sessionId: thread, turnUserSeq: reply.seq }, undefined, {
    id: turnId,
    start: 0,
  });
  assert.deepEqual(registered, chat);
  assert.equal(queries.mock.callCount(), 3);
  await sessions.appendMany(
    { sessionId, turnId },
    Array.from({ length: 51 }, (_, i) => ({
      kind: "ToolCall" as const,
      callId: `extra-${i}`,
      body: { action: "post" },
    })),
  );
  const next = await sessions.append({ sessionId, turnId: id }, { kind: "UserMessage", text: "yes", body: {} });
  queries.mock.resetCalls();
  const held = await chatBefore(sessions, { id, sessionId: thread, turnUserSeq: next.seq }, undefined, {
    id: turnId,
    start: 0,
  });
  assert.match(held.why ?? "", /exceeds one verifiable chat page/);
  assert.equal(queries.mock.callCount(), 2);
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
  let edited = false;
  let speaker = actorId;
  const worker = "agent:main:subagent:worker";
  let readOnly = false;
  let questionRun = "question";
  let beforeStatus = false;
  let capabilityReply = "";
  let scheduledReply = "watch-reply";
  let removeQuestionAfterJudgment = false;
  let visibleQuestion = true;
  let pending = "";
  let controlSignals: object[] = [];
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
  const armedAt = Date.now();
  const fire = "cron:check:fire:1";
  let latestSeq = 10;
  let scheduledAnswer = "";
  let mixedFire = false;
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
    conversationKind: "dm",
    pending: true,
  });
  const deps = {
    ...testCore(),
    keychain: built.keychain,
    idempotency: built.idempotency,
    mergeQuestions: {
      ...createMergeQuestionStore(testPgPool()),
      registeredTurn: async () => ({ id: questionRun, start: 0 }),
      consumed: (_: unknown, id: string, q: Parameters<typeof mergeClaimKey>[1]) =>
        built.idempotency.committed(mergeClaimKey(id, q)),
      bindPost: async (_: unknown, question: unknown, _session: string, _reply: unknown, posts: string[]) => ({
        question,
        text: posts.at(-1),
        seq: 7,
        boundary: 5,
      }),
      claim: async (_t: unknown, q: Parameters<typeof mergeClaimKey>[1], _run: unknown, reply: { id: string }) =>
        (await built.idempotency.once(mergeClaimKey(reply.id, q), async () => {})) ? "claimed" : "used",
    },
    signals: {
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
        status: id === scheduledReply ? "done" : "running",
        result: id === scheduledReply ? { status: "silent" } : null,
        ...(id === "scheduled" ? { sessionId: fire } : {}),
        leaseToken: superseded ? "reclaimed" : "lease",
        leaseExpiresAt: Date.now() + 10_000,
        createdAt: replyTime,
        request: {
          ...request,
          ...(id === "scheduled"
            ? {
                surface: "cron",
                origin: { kind: "automation", fire: true, ...(mixedFire ? { mixedAmbientBatch: true } : {}) },
              }
            : {}),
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
      getForParticipant: async () => true,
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
          body: { speakerId: speaker },
        };
        if (!opts.turnId && !opts.beforeSeq && !opts.sinceSeq && !opts.resultsFor)
          return [{ ...original, seq: latestSeq, createdAt: armedAt + latestSeq - 11 }];
        if (opts.turnId) {
          assert.deepEqual(opts.seqs, [10]);
          return [original];
        }
        if (opts.resultsFor)
          return [
            ...(questionRun === "status-only"
              ? [{ kind: "ToolResult", seq: 2, turnId: "question", callId: "earlier", body: { ok: true } }]
              : []),
            { kind: "ToolResult", seq: 6, turnId: questionRun, callId: "p", body: { ok: true } },
            { kind: "ToolResult", seq: 8, turnId: questionRun, callId: "c", body: { ok: visibleQuestion } },
          ];
        if (opts.sinceSeq && !opts.beforeSeq) {
          if (withdrawOnRead && --withdrawOnRead === 0) queued = "wait";
          return [original, ...later.filter((item) => item.seq > opts.sinceSeq!)];
        }
        return [
          ...(questionRun === "status-only"
            ? [
                {
                  kind: "ToolCall",
                  seq: 1,
                  callId: "earlier",
                  body: { action: "post", text: "Merge acme/repo#1 after CI?" },
                },
                {
                  kind: "UserMessage",
                  seq: 3,
                  turnId: "previous",
                  text: "yes, merge when green",
                  body: { speakerId: speaker },
                },
              ]
            : [{ kind: "UserMessage", seq: 3, text: "fix the flaky test", body: {} }]),
          { kind: "UserMessage", seq: 4, text: "A delegated task finished.", hidden: true, body: {} },
          {
            kind: "ToolCall",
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
            seq: 7,
            createdAt: replyTime,
            callId: "c",
            body: {
              action: "post",
              text: questionRun === "status-only" ? "Also https://github.com/acme/repo/pull/2." : "Merge it?",
            },
          },
          { kind: "AgentMessage", seq: 9, text: "I asked whether to merge.", body: {} },
        ];
      },
    },
    autoPilotAsk: async (_system: string, prompt: string) => {
      judged.push(prompt);
      if (removeQuestionAfterJudgment) visibleQuestion = false;
      if (prompt.includes("resolve the list"))
        return { answer: JSON.stringify({ consent: "maybe", reason: "private sample" }), model: "m" };
      if (prompt.includes("get these green and merged") && !prompt.includes("<pending>")) {
        return {
          answer: JSON.stringify({ consent: true, requests: ["acme/repo#1", "acme/repo#2", "acme/repo#3"] }),
          model: "m",
        };
      }
      if (!prompt.includes("<merge>") && !prompt.includes("<revisions>"))
        return { answer: JSON.stringify({ consent: "ask", reason: "no clear request" }), model: "m" };
      if (changeTimestamp) replyTime--;
      if (editDuringJudgment) edited = true;
      if (withdrawDuringJudgment && prompt.includes("yes, go ahead")) later = [{ ...steer, turnId: "continuation" }];
      if (replaceDuringJudgment && prompt.includes("yes, go ahead")) {
        later = [{ ...steer, turnId: "continuation", text: pending }];
        pending = "";
      }
      if (deliverDuringJudgment && prompt.includes("yes, go ahead")) {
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
          answer: JSON.stringify({ routine: !prompt.includes("charge customer"), reason: "would charge customer" }),
          model: "m",
        };
      if (prompt.includes("would charge customer"))
        return { answer: JSON.stringify({ consent: "ask", reason: "missing disclosure" }), model: "m" };
      if (prompt.includes("only that revision"))
        return { answer: JSON.stringify({ consent: "ask", reason: "revision changed" }), model: "m" };
      if (scheduledAnswer) return { answer: scheduledAnswer, model: "m" };
      const consent =
        prompt.includes("<merge>acme/repo#1 ") && /<reply>\n(ship it|yes)/.test(prompt) && !prompt.includes("wait");
      return { answer: JSON.stringify({ consent, reason: consent ? "agreed" : "no approval" }), model: "m" };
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
  async function run(body: BrokerRequest = input, capability: CapabilityClaims = claims, replyRun?: string) {
    replyTime = Date.now() - replyAge;
    capabilityReply = replyRun ?? `r${turn}`;
    const { res, out } = fakeRes();
    await initial.handle({
      method: "POST",
      url: new URL("https://core.test/v1/credentials/broker"),
      body,
      deps: {
        ...deps,
        crons: {
          admitWatchWrite: async () => true,
          get: async () => ({
            owner: actorId,
            ownerScopeId: claims.scopeId,
            sessionRef: claims.threadRef,
            watchKey: "github.com/acme/repo#1",
            watchSubmitSha: sha,
            enabled: true,
            schedule: { firstFireAt: 15 },
            createdAt: armedAt,
            nextFireAt: 15,
          }),
        },
      },
      capability: {
        ...capability,
        runId: capability.runId ?? `r${turn}`,
        ...(capability.chatReplyRunId ? { chatReplyRunId: replyRun ?? `r${turn}` } : {}),
      },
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
  request.text = "do not merge";
  const held = await run();
  assert.equal(held.status, 403);
  assert.equal((held.response as { error: string }).error, "auto_pilot_merge_held");
  assert.equal((held.response as { pullRequest: string }).pullRequest, `acme/repo#1 at ${sha}`);
  assert.ok(judged[0]!.includes(`<chat_before>\nQM: acme/repo#1 is green.\n\nQM: Merge it?\n</chat_before>`));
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
  const scheduled = () => run(input, { ...unspoken, runId: "scheduled", threadRef: fire }, scheduledReply);
  request.text = "yes, merge when green";
  assert.equal((await scheduled()).status, 403);
  const delayed = { consent: "delayed", reason: "explicitly after CI" };
  scheduledAnswer = JSON.stringify({ consent: false, reason: "live only" });
  assert.equal(
    ((await scheduled()).response as { reason: string }).reason,
    "No explicit delayed authorization: live only",
  );
  for (scheduledAnswer of [
    "null",
    ["```json", JSON.stringify(delayed), "```"].join("\n"),
    `wait ${JSON.stringify(delayed)}`,
    JSON.stringify({ ...delayed, hold: true }),
    JSON.stringify({ ...delayed, reason: "" }),
  ])
    assert.equal((await scheduled()).status, 403);
  assert.equal(writes.length, 0);
  scheduledAnswer = JSON.stringify(delayed);
  speaker = "another-participant";
  const priorCalls = judged.length;
  assert.equal((await scheduled()).status, 403);
  assert.equal(judged.length, priorCalls);
  speaker = actorId;
  reviewedBase = currentBase = "d".repeat(40);
  const moved = await scheduled();
  assert.equal(moved.status, 403);
  assert.match(JSON.stringify(moved.response), /reviewed revision changed/);
  assert.equal(judged.length, priorCalls);
  reviewedBase = currentBase = "a".repeat(40);
  removeQuestionAfterJudgment = true;
  const lostQuestion = await scheduled();
  assert.equal(lostQuestion.status, 403);
  assert.match((lostQuestion.response as { reason: string }).reason, /visible question or reply changed/);
  removeQuestionAfterJudgment = false;
  visibleQuestion = true;
  mixedFire = true;
  assert.equal((await scheduled()).status, 403);
  mixedFire = false;
  questionRun = "status-only";
  const repeated = await scheduled();
  assert.equal(repeated.status, 403);
  assert.match((repeated.response as { reason: string }).reason, /Ask a fresh merge question/);
  assert.equal(writes.length, 0);
  questionRun = "question";
  for (scheduledReply of ["other-reply", "delegated-other-thread"]) assert.equal((await scheduled()).status, 403);
  scheduledReply = "watch-reply";
  latestSeq = 11;
  assert.equal((await scheduled()).status, 403);
  latestSeq = 10;
  queued = request.text;
  assert.equal((await scheduled()).status, 403);
  queued = "";
  controlSignals = [{ ...receipt("approval"), kind: "pending", isApproval: true }];
  assert.equal((await scheduled()).status, 403);
  controlSignals = [];
  assert.equal((await scheduled()).status, 200);
  assert.deepEqual(writes.pop(), { url: input.url, body: input.body });
  const beforeReplay = judged.length;
  assert.equal((await scheduled()).status, 409);
  assert.equal(judged.length, beforeReplay);
  scheduledAnswer = "";
  request.text = "ship it";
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
  questionRun = "question";
  request.text = "yes, only that revision";
  const both = await run(updated, { ...claims, runId: "pinned-and-material" });
  assert.equal(
    (both.response as { reason: string }).reason,
    "the requested merge or its scope needs clarification\nwould charge customer",
  );
  revision = "round cents";
  const changedScope = await run(updated, { ...claims, runId: "scope-question" });
  assert.equal((changedScope.response as { error: string }).error, "merge_consent_required");
  request.text = "ship it";
  questionRun = "scope-question";
  assert.equal((await run(updated)).status, 200);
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
  assert.deepEqual(await run(input, claims, "slack-reply"), {
    status: 409,
    response: { error: "consent_used", message: "This reply already approved a merge. Ask again for another one." },
  });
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
  assert.equal(judged.length, beforeWithdrawal + 2);
  assert.match(judged.at(-1)!, /<reply>\nship it\n<\/reply>\n<pending>\n.*actually wait/);
  later = [steer];
  assert.equal((await run()).status, 403);
  later.push({ ...steer, seq: 13, text: pending, body: { ...steer.body, ts: "first" } });
  pending = "";
  assert.equal((await run()).status, 403);
  assert.equal(judged.length, beforeWithdrawal + 2);
  later = [steer, { ...steer, seq: 13, text: "ship it", body: { speakerId: actorId, ts: "transferred" } }];
  assert.equal((await run()).status, 403);
  assert.equal(judged.length, beforeWithdrawal + 2);
  for (const ts of ["tied", "z-late"]) {
    const before: number = judged.length;
    later = [steer, { ...steer, seq: 13, text: "ship it", body: { speakerId: actorId, ts } }];
    assert.equal((await run()).status, 403);
    assert.equal(judged.length, before + 2);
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
  assert.equal(judged.length, beforeRepeat + 2);
  assert.match(judged.at(-1)!, /ship it\n<\/reply>\n<pending>\n.*yes, go ahead/);
  assert.equal(writes.length, 6);
  deliverDuringJudgment = false;
  later = [];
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
  scheduledReply = `r${turn}`;
  const fromStatus = await scheduled();
  assert.equal(fromStatus.status, 403);
  assert.equal((fromStatus.response as { reason: string }).reason, (repeated.response as { reason: string }).reason);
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
