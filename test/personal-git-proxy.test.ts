import { fakeRes } from "./support/route-response.ts";
import { refusalReasons } from "../src/auto-pilot/merge-grants.ts";
import { assertReviewFits } from "../src/auto-pilot/service.ts";
import { providerTurnError } from "../src/model/provider-error.ts";
import { clearedReview, githubPull } from "./support/reviewed-pull.ts";
import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { installPrincipalLinks } from "../src/directory/person.ts";
import { PARENT_INTERRUPT, renderSubagentMessage, USER_STOP } from "../src/sessions/session-syscalls.ts";
import assert from "node:assert/strict";
import { Readable, PassThrough } from "node:stream";
import { finished } from "node:stream/promises";
import { buildApp, signedConfig } from "./support/orchestrator-app.ts";
import { selectDefaultSandbox } from "./support/default-sandbox.ts";
import { TEST_CAPABILITY_SECRET } from "./support/test-config.ts";
import { testCore } from "./support/build-app.ts";
import { testPgPool } from "./support/test-database.ts";
import { createMergeQuestionStore, mergeClaimKey } from "../src/auto-pilot/merge-questions.ts";
import { testTenant } from "./support/test-tenant.ts";
import { mergeSession, hiddenMessages } from "./support/merge-session.ts";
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

const unrestricted = (ids: unknown) =>
  Object.fromEntries((Array.isArray(ids) ? ids : []).map((id) => [id, { from: null, until: null, pin: null }]));

async function consentFixture(decide: (prompt: string) => Promise<object | undefined>, budget = 8000) {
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
  const refresh = async (id: string) => {
    await built.autoPilotReviews!.put(id, { ...review, id, tier: { ...review.tier!, decision: "needs-human" } });
    Object.assign(verified, githubPull(id, from));
  };
  await refresh(sha);
  const writes: unknown[] = [];
  let reads = 0;
  const samePatch = new Set<string>();
  const brokerFetch: BrokerFetch = async (path, init) => {
    if (init.method === "GET" && samePatch.has(path)) {
      const files = [{ filename: "doc.md", status: "modified", patch: "+Note" }];
      return { status: 200, text: async () => JSON.stringify({ merge_base_commit: { sha: from }, files }) };
    }
    if (init.method === "PUT") {
      writes.push([path, JSON.parse(init.body!)]);
      return { status: 200, text: async () => '{"merged":true}' };
    }
    if (path === url) return { status: 200, text: async () => JSON.stringify(pull) };
    for (const number of [8, 9])
      if (path === `https://api.github.com/repos/o/r/pulls/${number}`)
        return { status: 200, text: async () => JSON.stringify({ ...pull, url: path, number }) };
    assert.equal(path, "https://api.github.com/graphql");
    reads++;
    return { status: 200, text: async () => JSON.stringify(verified) };
  };
  const policy = async (_system: string, prompt: string) => {
    const decision = await decide(prompt);
    if (!decision) return;
    const requests = "requests" in decision && Array.isArray(decision.requests) ? decision.requests : [];
    const reply = prompt.split("<reply>\n")[1]?.split("\n</reply>")[0];
    const action = reply?.split(" ")[0]?.replaceAll(",", "");
    return {
      model: "test",
      answer: JSON.stringify({
        intent: "merge",
        action,
        prior: "clear",
        grants: unrestricted(requests),
        ...(prompt.includes("<prior_bindings>") && { earlier: ["status"] }),
        ...decision,
      }),
    };
  };
  const auth = {
    actorId: actor.id,
    personAuthority: true,
    autoPilot: true,
    credentials: [github],
  };
  async function turn(
    threadRef: string,
    text: string,
    extra?:
      | { timezone: string }
      | { sessionSenderId: string; delegatingRunId: string; readOnly?: boolean }
      | { approval: { requestId: string; approved: boolean } }
      | { origin: { kind: "ambient"; live: boolean } },
    delivery: "original" | "signal-replay" | null = "original",
    beforeIntake?: () => Promise<void>,
    message: { author?: string; body: { speakerId?: string } } = { body: { speakerId: actor.id } },
  ) {
    const { sessions, runs } = built;
    const channel = extra && "origin" in extra;
    const here = channel ? scopeId("channel", "C1") : scope;
    const room = channel ? { kind: "channel" as const, channelRef: "C1" } : { kind: "dm" as const };
    const surface = channel ? "slack" : "web";
    const session = await sessions.getOrCreateByThread(threadRef, room.kind, here, undefined, surface);
    const conversation = { ...room, threadRef, audience: [actor] };
    const { run } = await runs.enqueue({
      sessionId: threadRef,
      request: {
        actor,
        surface,
        origin: { kind: "human" },
        ...(delivery ? { chatDelivery: delivery } : {}),
        conversation,
        text,
        ...extra,
      },
    });
    await beforeIntake?.();
    const lease = (await runs.claimById(run.id, "test", 60000))!.leaseToken!;
    const ref = { sessionId: session.id, turnId: run.id };
    const item = await sessions.append(ref, {
      kind: "UserMessage",
      text,
      hidden: !!extra && "approval" in extra,
      ...message,
    });
    await runs.noteTurnUserSeq(run.id, item.seq);
    const call = async (body: BrokerRequest, chatReplyRunId = run.id, memory = true) => {
      const { res, out } = fakeRes();
      const exp = Date.now() + 60000;
      const capability = {
        ...auth,
        scopeId: here,
        memory: memory ? { read: [here, orgScope()] } : undefined,
        threadRef,
        runId: run.id,
        runLeaseToken: lease,
        chatReplyRunId,
        exp,
      };
      await credentialRoutes[0]!.handle({
        tenant: testTenant,
        body: { credential: github, ...body },
        capability,
        res,
        req: {},
        app: built.app,
        deps: {
          ...built,
          brokerFetch,
          autoPilotAsk: {
            policy,
            historyBudget: async () => budget,
            review: () => assert.fail("no revision changed"),
          },
        },
      } as unknown as ApiCtx);
      return out;
    };
    const finish = () => runs.complete(run.id, lease, { status: "ok", reply: "done" });
    const post = async (text: string) => {
      await sessions.append(ref, { kind: "AgentMessage", text, body: {} });
      await finish();
    };
    const record = (key: string, repo: string, number: number, disclosure?: string) =>
      built.mergeQuestions!.record(testTenant, {
        key,
        threadRef,
        actorId: actor.id,
        owner: "o",
        repo,
        number,
        sha,
        from,
        ...(disclosure ? { disclosure } : {}),
      });
    const register = (number: number, disclosure?: string) =>
      record(`chat-pr-question:${run.id}`, "r", number, disclosure);
    const context = (repo: string, number: number) =>
      record(`chat-pr-context:${run.id}:o/${repo}#${number}`, repo, number);
    const propose = async (n = 7) => {
      await register(n);
      await post(`Merge o/r#${n}?`);
    };
    const merge = (n = 7, options: { revision?: string; replyId?: string; memory?: boolean } = {}) =>
      call(
        { method: "PUT", url: mergeUrl(n), body: JSON.stringify({ sha: options.revision ?? sha }) },
        options.replyId,
        options.memory,
      );
    const status = (n: number, id = sha) => call({ method: "GET", url: mergeUrl(n), mergeStatusFor: id });
    const expectQuestion = async (n: number, expected: string) => {
      const response = await call({ method: "GET", url: mergeUrl(n), mergeQuestionFor: sha });
      assert.equal((response.body as { error: string }).error, expected);
    };
    const steer = async (text: string, mode?: string, sender = actor.id) => {
      const ts = randomUUID();
      const id = await built.signals.send(run.id, {
        kind: "steer",
        text,
        ts,
        request: {
          actor: { externalId: sender },
          surface,
          origin: { kind: "human" },
          conversation: { ...room, threadRef },
          text,
          ...(mode?.startsWith("session")
            ? {
                sessionSenderId: "other",
                text: renderSubagentMessage({ title: "Worker", sessionId: "other" }, text),
                displayText: text,
              }
            : {}),
          ...(mode === "session-receipt"
            ? { attachments: [{ name: "report.txt", mimetype: "text/plain", sizeBytes: 3, blobId: "b1" }] }
            : {}),
          ...(mode === "bot" ? { origin: { kind: "automation" } } : {}),
          ...(mode === "approval" ? { approval: { requestId: "decision", approved: true } } : {}),
        },
      });
      if (mode === "late") {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await sessions.append(ref, { kind: "AgentMessage", text: "Late: https://github.com/o/r/pull/7", body: {} });
      }
      await sessions.append(ref, {
        kind: "SteeringMessage",
        text,
        author: mode === "author" || mode === "session-author" ? "U2" : sender,
        body: {
          ts,
          ...(mode === "session" || mode === "bot" ? {} : { speakerId: mode === "session-speaker" ? "U2" : sender }),
          ...(mode === "session-file" ? { attachments: [{ artifactId: randomUUID() }] } : {}),
        },
      });
      if (mode !== "pending")
        await built.signals.acknowledge(run.id, id!, mode === "replayed" ? { kind: "replayed" } : undefined);
    };
    return { ref, call, finish, post, register, context, merge, status, expectQuestion, steer, propose };
  }
  return { built, sha, from, url, pull, review, writes, reads: () => reads, turn, scope, refresh, samePatch };
}

const chooseSeven = { consent: true, source: "instruction", requests: ["o/r#7"] };
const acceptSeven = { ...chooseSeven, source: "answer", decisions: ["merge"] };
const mergeUrl = (n: number) => `https://api.github.com/repos/o/r/pulls/${n}/merge`;
const timedGrant = (timing: string, from: string | null, until: string | null = null) => ({
  from,
  until,
  pin: null,
  timing,
});
const daysFromNow = (days: number) => new Date(Date.now() + days * 86400000).toISOString();

test("a PR read and linked in chat binds the author's review without a separate status call", async () => {
  const { built, sha, review, writes, turn, url } = await consentFixture(async () => chooseSeven);
  for (const by of ["other", "U1"]) {
    await built.autoPilotReviews!.put(sha, { ...review, by, tier: { ...review.tier!, decision: "needs-human" } });
    const thread = randomUUID(),
      first = await turn(thread, "Check the PR");
    const read = await first.call({ url, method: "GET" });
    assert.equal((read.body as { status: number }).status, 200);
    await first.post("Ready: https://github.com/o/r/pull/7.");
    const reply = await turn(thread, "Ship it");
    const merged = await reply.merge();
    assert.equal(merged.status, by === "U1" ? 200 : 403);
    await reply.finish();
  }
  assert.equal(writes.length, 1);
});

test("a linked order needs the person's earlier review, a same-turn read and the unchanged review at claim", async () => {
  let replace: (() => Promise<void>) | undefined;
  const { built, sha, turn, review, writes } = await consentFixture(async () => {
    await replace?.();
    return chooseSeven;
  });
  for (const prefix of ["https://github.com/o/r/pull/", "o/r#"]) {
    for (const mode of ["no read", "other", "later", "mismatch", "hidden", "changed", "exact"]) {
      const link = `${prefix}${mode === "mismatch" ? 8 : 7}`;
      const reply = await turn(randomUUID(), `Land ${mode === "hidden" ? `[another change](${link})` : link}`);
      const accepted = {
        ...review,
        by: mode === "other" ? "U2" : "U1",
        at: mode === "later" ? Date.now() + 60000 : review.at,
        tier: { ...review.tier!, decision: "needs-human" as const },
      };
      await built.autoPilotReviews!.put(sha, accepted);
      replace =
        mode === "changed"
          ? async () => {
              await built.autoPilotReviews!.put(sha, { ...accepted, model: "replacement" });
            }
          : undefined;
      if (mode !== "no read") await reply.status(7);
      const linked = prefix.startsWith("https:") && mode === "exact";
      assert.equal((await reply.merge()).status, linked ? 200 : 403, `${mode}: ${link}`);
      await reply.finish();
    }
  }
  assert.deepEqual(writes, [[mergeUrl(7), { sha }]]);
});

test("a replay cannot authorize a reviewed status or answer a proposal", async () => {
  const { turn, writes } = await consentFixture(async () => chooseSeven);
  for (const proposal of [false, true]) {
    const thread = randomUUID(),
      prior = await turn(thread, "Check");
    if (proposal) await prior.register(7);
    else await prior.status(7);
    await prior.post("Ready: https://github.com/o/r/pull/7");
    const replay = await turn(thread, "Ship it", undefined, "signal-replay");
    assert.equal((await replay.merge()).status, 403);
    await replay.finish();
  }
  assert.deepEqual(writes, []);
});

test("an unmarked reply and its continuation need a new personal instruction", async () => {
  const { turn, writes } = await consentFixture(async () => chooseSeven);
  const thread = randomUUID();
  const prior = await turn(thread, "Check");
  await prior.propose(7);
  const original = await turn(thread, "Ship it", undefined, null);
  const held = await original.merge();
  await original.finish();
  const resume = await turn(thread, "Tool approved", { approval: { requestId: randomUUID(), approved: true } });
  const resumed = await resume.merge(7, { replyId: original.ref.turnId });
  await resume.finish();
  for (const denial of [held, resumed]) {
    assert.equal(denial.status, 403);
    assert.match(JSON.stringify(denial.body), /fresh message/);
  }
  assert.deepEqual(writes, []);
  const fresh = await turn(thread, "Merge o/r#7");
  assert.equal((await fresh.merge()).status, 200);
  await fresh.finish();
  assert.equal(writes.length, 1);
});

test("only a consumed first-party steer may direct a merge; prior restrictions stay in context", async () => {
  const { built, turn, sha, writes } = await consentFixture(async (prompt) => {
    if (!prompt.includes("<reply>\nLand ")) return { intent: "unclear" };
    if (prompt.includes("<limits>") && prompt.includes("Do not merge")) return { consent: false };
    return chooseSeven;
  });
  const duplicates = ["repeat", "between", "late"];
  const approvals = ["report", "link", "repeat"];
  const blocked = ["pending", "replayed", "session", "approval", "hold", "withdrawn"];
  for (const mode of [...blocked, "report", "link", ...duplicates]) {
    const threadRef = randomUUID(),
      live = await turn(threadRef, mode === "hold" ? "Do not merge" : "What is ready?");
    const check = () => live.call({ method: "GET", url: mergeUrl(7), mergeStatusFor: sha });
    const link = "https://github.com/o/r/pull/7";
    if (mode !== "link") {
      await check();
      await built.sessions.append(live.ref, { kind: "AgentMessage", text: `Ready: ${link}`, body: {} });
    }
    if (mode === "withdrawn") await live.steer("Do not merge");
    await live.steer(mode === "link" ? `Land ${link}` : "Land 7", mode);
    if (mode === "link") await check();
    if (mode === "between") await built.sessions.append(live.ref, { kind: "AgentMessage", text: "Hold #7?", body: {} });
    if (duplicates.includes(mode)) await live.steer("Land 7");
    assert.equal((await live.merge()).status, approvals.includes(mode) ? 200 : 403, mode);
    await live.finish();
  }
  assert.equal(writes.length, 3);
});

test("a new directive can select the sole fresh status, but an interruption cannot carry assent", async () => {
  const { built, turn, writes } = await consentFixture(async (prompt) =>
    prompt.includes("<reply>\nYes\n") ? acceptSeven : chooseSeven,
  );
  for (const mode of ["report", "assent", "repeat", "other", "multiple"]) {
    const live = await turn(randomUUID(), mode === "repeat" ? "Land it" : "Status?");
    await live.status(7);
    if (mode === "assent") await live.register(7);
    const post = (text: string) => built.sessions.append(live.ref, { kind: "AgentMessage", text, body: {} });
    await post("Ready: https://github.com/o/r/pull/7");
    if (mode === "other") await post("Send the logs?");
    if (mode === "multiple") await post("Also: https://github.com/o/r/pull/8");
    await live.steer(mode === "assent" ? "Yes" : "Land it");
    assert.equal((await live.merge()).status, mode === "report" ? 200 : 403, mode);
    await live.finish();
  }
  assert.equal(writes.length, 1);
});

test("a shorter personal order cannot discard earlier limits on the same PR", async () => {
  let entry: unknown;
  const { turn, writes } = await consentFixture(async (prompt) => ({
    ...chooseSeven,
    ...(prompt.includes("<prior_bindings>") && { earlier: [entry] }),
  }));
  const land = (...requests: string[]) => ({ intent: "merge", action: "Land", requests });
  const seven = land("o/r#7"),
    eight = land("o/r#8"),
    both = land("o/r#7", "o/r#8"),
    other = land("other/r#7");
  const please = { ...seven, action: "Please land" };
  const observed = (action: string, observation: string, allowed: boolean, suffix = "", timing = "before lunch") =>
    [action + suffix, allowed, { intent: "status", action, observation, timing }] as const;
  const roles = { "o/r#7": "selected", "o/r#8": "selected" };
  const now7 = { ...both, roles, immediate: { "o/r#7": "now" }, timings: { "o/r#8": "after 2 days" } };
  const nowBoth = { ...both, roles, immediate: { "o/r#7": "immediately", "o/r#8": "now" } };
  const pairPin = { ...both, roles: { "o/r#7": "selected", "o/r#8": "pinned" }, pins: { "o/r#8": "aaaaaaa" } };
  const delayed = (requests: string[]) => ({
    ...land(...requests),
    timings: Object.fromEntries(requests.map((id) => [id, "after 2 days"])),
  });
  for (const [original, allowed, claim = "status", steer = "Land o/r#7"] of [
    ["Land o/r#7 after 2 days", false, seven],
    ["Land o/r#7 only at aaaaaaa", false, seven],
    [
      "Ship #7 only at ccccccc",
      true,
      { ...seven, action: "Ship", roles: { "o/r#7": "pinned" }, pins: { "o/r#7": "ccccccc" } },
    ],
    ["Land 7 within an hour", true, seven],
    ["Please land #7 within an hour", true, please],
    ["Please land #7 after an hour", false, please],
    ["How did CI go today?", true],
    observed("What happened after the tests", "happened", true, "?", "after the tests"),
    ["Did #7 pass today?", true],
    observed("Did #7 pass before lunch", "pass", true, "?"),
    observed("Did #7 pass before lunch", "pass", true),
    observed("Did #7 pass before lunch", "pass", false, "? Hold off"),
    observed("Land #7 before lunch", "Land", false),
    observed("Before lunch, did #7 pass", "pass", true, "?", "Before lunch"),
    ["When did CI finish?", true],
    ["When did #7 pass?", true],
    ["How many minutes did CI take?", true],
    ["Merge status?", true],
    ["Did #7 pass before lunch? Wait for signoff", false],
    ["Withdraw permission for #7", false],
    ["Cancel it", false],
    ["Continue tomorrow", false, "hold"],
    ["Continue tomorrow", false, "unknown"],
    ["Did 7 pass today?", true],
    ["Did #7 merge today?", true],
    observed("Did #7 merge before lunch", "merge", true, "?"),
    observed("Please merge #7 before lunch", "merge", false),
    ["Is #7 ready to merge?", true],
    ["Did the merge checks pass today?", true],
    ["Did the merge checks pass?", true],
    ["Did the merge checks pass for #7?", true],
    ["What is the merge status of #7?", true],
    observed("Did #7 pass? Land it after lunch", "pass", false, "", "after lunch"),
    observed("Did #7 pass and should we land it after lunch", "pass", false, "", "after lunch"),
    observed("Did #7 pass before lunch, and defer merging it to Friday?", "pass", false),
    ["Did you merge #7 yet?", true],
    ["Did #7 pass today", true],
    ["Please land #7 within an hour, thanks", true, { ...please, closing: "thanks" }],
    ["Please merge #7 tomorrow?", false],
    ["Please merge #7 after lunch?", false],
    ["Will you wait on #7", false],
    ["Merge #7 if the team approves?", false],
    ["Please land #7 after an hour, thanks", false, { ...please, closing: "thanks" }],
    ["Could you delay it by 2 days?", false],
    ["Can we do it after an hour?", false],
    ["Please hold #7 until tomorrow", false],
    ["#7 before Friday", false],
    ["Land it after lunch", false, seven],
    ["Land 7 and 8 after 2 days", false, { ...delayed(both.requests), roles }],
    ["Land 7 now, 8 after 2 days", true, now7],
    ["Land 7 right now, 8 only at aaaaaaa", true, { ...pairPin, immediate: { "o/r#7": "right now" } }],
    ["Land 7 immediately after lunch, 8 now", false, nowBoth],
    ["Land 8 only at aaaaaaa, 7 immediately", true, { ...pairPin, immediate: { "o/r#7": "immediately" } }],
    ["Land 9 after 2 days", true, land("o/r#9")],
    ["Land o/r#8 after 2 days", true, eight],
    ["After 2 days land #8", true, { ...eight, action: "land", timings: { "o/r#8": "After 2 days" } }],
    ["After 2 days land #7", false, { ...seven, action: "land", timings: { "o/r#7": "After 2 days" } }],
    ["After 2 days land 7 and 8", false, both],
    ["Land all after 2 days", false, seven],
    ["Land the first one in the first report after 2 days", false, seven],
    ["Land the second one in the first report after 2 days", true, eight],
    ["Land the second one in the first report after 2 days", true, eight, "Land https://github.com/o/r/pull/7"],
    ["Land the first one in the first report after 2 days", false, eight, "Land https://github.com/o/r/pull/7"],
    ["Land the third one in the first report after 2 days", false, eight],
    ["Land the first docs PR in the first report after 2 days", false, eight, "Land https://github.com/o/r/pull/7"],
    ["Land the fourth PR in the first report after 2 days", false, eight],
    ["Land the fourth after 2 days", false, eight],
    ["Land the first two", true, both],
    ["Land the first two after 2 days", false, delayed(both.requests)],
    ["Land the first two in the first report after 2 days", false, delayed(both.requests)],
    ["Land the first two PRs in the first report after 2 days", true, delayed(["o/r#9", "o/r#8"])],
    ["Land the fourth docs PR after 2 days", false, eight],
    ["Land the docs PR", true, seven],
    ["Land the docs PR after 2 days", false, seven],
    ["Land the API PR after 2 days", true, eight],
    ["Check the PR", true],
    ["Land other/r#7 after 2 days", true, other],
    ["Land https://github.com/other/r/pull/7 after 2 days", true, other],
    ["Land https://github.com/o/r/pull/8 after 2 days", true, eight],
    ["Land https://github.com/o/r/pull/7 after 2 days", false, seven],
    ["Land o/r#7", true, seven],
  ] as const) {
    entry = claim;
    const thread = randomUUID(),
      report = await turn(thread, "Status");
    const labeled = original.includes("docs") || original.includes("API");
    const pair = labeled || original.includes("report") || original.includes("first two");
    if (pair) await report.status(8);
    await report.status(7);
    if (original.includes("first two PRs")) {
      await report.status(9);
      await report.post("https://github.com/o/r/pull/9 https://github.com/o/r/pull/8 https://github.com/o/r/pull/7");
    } else
      await report.post(
        labeled
          ? "1. API: https://github.com/o/r/pull/8\n2. Docs: https://github.com/o/r/pull/7"
          : "https://github.com/o/r/pull/7" + (pair ? " and https://github.com/o/r/pull/8" : ""),
      );
    const live = await turn(thread, original);
    await live.steer(steer);
    assert.equal((await live.merge()).status, allowed ? 200 : 403, original);
    assert.equal(writes.splice(0).length, Number(allowed), original);
    await live.finish();
  }
});

test("a fresh steering command cannot turn an outstanding hold into an approval question", async () => {
  const { turn, writes } = await consentFixture(async (prompt) =>
    prompt.includes("<limits>") ? { consent: "ask", reason: "condition" } : chooseSeven,
  );
  const thread = randomUUID(),
    report = await turn(thread, "List the ready changes");
  await report.status(7);
  await report.post("https://github.com/o/r/pull/7");
  const live = await turn(thread, "Please hold #7 until tomorrow");
  await live.steer("Land o/r#7");
  await live.expectQuestion(7, "auto_pilot_merge_held");
  const result = await live.merge();
  assert.equal(result.status, 403);
  assert.equal((result.body as { error: string }).error, "auto_pilot_merge_held");
  assert.deepEqual(writes, []);
  await live.finish();
});

test("a potentially limiting question needs explicit policy confirmation before it can be set aside", async () => {
  for (const missing of ["both", "scope", "policy"]) {
    const { turn, writes } = await consentFixture(async (prompt) => {
      const stage = prompt.includes("<limits>") ? "policy" : "scope";
      assert.ok(prompt.includes("Did #7 pass today?"));
      return { ...chooseSeven, earlier: missing === "both" || missing === stage ? undefined : ["status"] };
    });
    const thread = randomUUID();
    const prior = await turn(thread, "Report");
    await prior.status(7);
    await prior.post("https://github.com/o/r/pull/7");
    const live = await turn(thread, "Did #7 pass today?");
    await live.steer("Land o/r#7");
    const result = await live.merge();
    assert.equal(result.status, 403);
    assert.match(JSON.stringify(result.body), missing === "both" ? /earlier question/ : /disagreed/);
    assert.deepEqual(writes, []);
    await live.finish();
  }
});

test("readers can cite the same status in full but cannot omit a restriction", async () => {
  const status = { intent: "status", action: "When did CI finish" };
  const invented = { ...chooseSeven, earlier: [status] };
  await (await mergeExchange("Land #7", invented)).expectMerges([7, 403]);
  for (const [text, first, second, allowed] of [
    ["When did CI finish?", status, "status", true],
    ["When did CI finish?", "status", status, true],
    ["When did CI finish?", status, "hold", false],
    ["When did CI finish?", { ...status, requests: ["o/r#7"] }, "status", false],
    ["When did CI finish? Wait for signoff.", status, "status", false],
    ["Hold #7 until tomorrow", { intent: "status", action: "Hold #7 until tomorrow" }, "status", false],
  ] as const) {
    const { turn, writes } = await consentFixture(async (prompt) => ({
      ...chooseSeven,
      earlier: [prompt.includes("<limits>") ? second : first],
    }));
    const thread = randomUUID(),
      report = await turn(thread, "Check the PR");
    await report.status(7);
    await report.post("Ready: https://github.com/o/r/pull/7");
    const live = await turn(thread, text);
    await live.steer("Land o/r#7");
    assert.equal((await live.merge()).status, allowed ? 200 : 403, text);
    assert.equal(writes.length, Number(allowed));
    await live.finish();
  }
});

test("an intervening update separates repeated orders in the policy evidence", async () => {
  const { turn, writes } = await consentFixture(async (prompt) => {
    const order = { intent: "merge", action: "Land", requests: chooseSeven.requests };
    const choice = { ...chooseSeven, earlier: [order, order] };
    if (!prompt.includes("<limits>")) return choice;
    const entries = JSON.parse(prompt.split("<prior_bindings>")[1]!.split("</prior_bindings>")[0]!);
    return entries.length === 2 &&
      entries[0].through === 2 &&
      entries[1].instruction === 3 &&
      entries.every((e: { at: string }) => Number.isFinite(Date.parse(e.at)))
      ? choice
      : { consent: false };
  });
  const thread = randomUUID(),
    report = await turn(thread, "Status");
  await report.status(7);
  await report.post("Ready: https://github.com/o/r/pull/7");
  const command = "Land #7 within an hour",
    live = await turn(thread, command);
  await live.steer(command);
  await live.steer("Internal update", "session");
  await live.steer(command);
  await live.steer("Land o/r#7");
  assert.equal((await live.merge()).status, 200);
  assert.equal(writes.length, 1);
  await live.finish();
});

test("an in-flight disclosure stops a verified direct order before inference, not a new request after delivery", async () => {
  for (const target of ["o/r#7", "https://github.com/o/r/pull/7"]) {
    const seen: string[] = [];
    const { built, turn, writes, sha } = await consentFixture(async (prompt) => {
      seen.push(prompt);
      return chooseSeven;
    });
    const thread = randomUUID(),
      original = await turn(thread, "Status?");
    await original.status(7);
    await original.post("Ready: https://github.com/o/r/pull/7");
    const reply = await turn(thread, `Land ${target}`, undefined, "original", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await built.sessions.append(original.ref, { kind: "AgentMessage", text: "Disclosed a new cost", body: {} });
    });
    await reply.status(7);
    const result = await reply.merge();
    assert.equal(result.status, 403);
    assert.match(JSON.stringify(result.body), /delivered between replies/);
    assert.equal(seen.length, 0);
    assert.deepEqual(writes, []);
    await reply.finish();
    const after = await turn(thread, `Land ${target}`);
    assert.equal((await after.merge()).status, 200);
    assert.ok(seen.some((prompt) => prompt.includes("Disclosed a new cost") && prompt.includes("<limits>")));
    assert.deepEqual(writes, [[mergeUrl(7), { sha }]]);
    await after.finish();
  }
});

test("a late post cannot supply consent even for an independently verified link", async () => {
  let calls = 0;
  const { turn, writes } = await consentFixture(async () => {
    calls++;
    return chooseSeven;
  });
  for (const target of ["https://github.com/o/r/pull/7", "o/r#7", "7"]) {
    const live = await turn(randomUUID(), "Status?");
    await live.status(7);
    await live.steer(`Land ${target}`, "late");
    assert.equal((await live.merge()).status, 403, target);
    await live.finish();
  }
  assert.deepEqual(writes, []);
  assert.equal(calls, 0);
});

test("a status, a fresh PR read and an identical steer cannot undo an in-flight delivery", async () => {
  let veto = false,
    calls = 0;
  const { built, turn, writes } = await consentFixture(async (prompt) => {
    calls++;
    return veto && prompt.startsWith("<reply>") ? { requests: [] } : chooseSeven;
  });
  for (const mode of ["verified", "qualified", "reissued", "alias", "no read", "veto", "conflict", "contextual"]) {
    veto = mode === "veto";
    const thread = randomUUID();
    const report = await turn(thread, "Check 7");
    const link = "https://github.com/o/r/pull/7";
    if (mode === "conflict")
      await built.mergeQuestions!.record(testTenant, {
        key: `chat-pr-context:${report.ref.turnId}:o/r#7`,
        threadRef: thread,
        actorId: "U1",
        owner: "o",
        repo: "r",
        number: 7,
        sha: "d".repeat(40),
        from: "a".repeat(40),
      });
    else await report.status(7);
    await report.post(`Ready: ${link}`);
    const named = mode === "qualified" || mode === "reissued" ? "o/r#7" : link;
    const directive = `Land ${mode === "alias" || mode === "contextual" ? "#7" : named}`;
    const reply = await turn(thread, directive, undefined, "original", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const text = mode === "contextual" ? "Hold for review" : "Send logs?";
      await built.sessions.append(report.ref, { kind: "AgentMessage", text, body: {} });
    });
    if (mode === "reissued" || mode === "alias") await reply.steer(directive);
    else if (mode !== "no read" && mode !== "contextual") await reply.status(7);
    assert.equal((await reply.merge()).status, 403, mode);
    await reply.finish();
  }
  assert.deepEqual(writes, []);
  assert.equal(calls, 0);
});

test("a queued answer cannot accept a proposal delivered after submission even with a repeated steer", async () => {
  for (const [post, repeat] of [
    [true, false],
    [true, true],
    [false, true],
  ]) {
    const { built, turn, writes } = await consentFixture(async () => acceptSeven);
    const thread = randomUUID();
    const first = await turn(thread, "Check 7");
    await first.register(7);
    const text = "Merge o/r#7?";
    if (post)
      await built.sessions.append(first.ref, { kind: "ToolCall", callId: "question", body: { action: "post", text } });
    await first.finish();
    const answer = await turn(thread, "Yes", undefined, "original", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (post) await built.sessions.append(first.ref, { kind: "ToolResult", callId: "question", body: { ok: true } });
      else await built.sessions.append(first.ref, { kind: "AgentMessage", text, body: {} });
    });
    if (repeat) await answer.steer("Yes");
    const result = await answer.merge();
    await answer.finish();
    assert.equal(result.status, 403, JSON.stringify({ post, repeat, result }));
    assert.deepEqual(writes, []);
  }
});

test("delivery during intake cannot be reversed and later steering requires an independent directive", async (t) => {
  let late: (() => Promise<void>) | undefined;
  let veto = false;
  const { built, turn, writes } = await consentFixture(async (prompt) => {
    if (prompt.startsWith("<reply>")) return veto ? { requests: [] } : chooseSeven;
    const deliver = late;
    late = undefined;
    await deliver?.();
    return promptDirect ? chooseSeven : acceptSeven;
  });
  let promptDirect = false;
  for (const timing of ["before", "during", "transit", "changed", "promoted", "implicit", "veto", "directive"]) {
    veto = timing === "veto";
    const changed = timing === "changed" || timing === "promoted";
    promptDirect = timing === "directive" || changed || veto || timing === "implicit";
    const directive = timing === "implicit" ? "Ship it" : "Land https://github.com/o/r/pull/7";
    const text = promptDirect ? directive : "Yes";
    const thread = randomUUID();
    const first = await turn(thread, "Check 7");
    await first.propose(7);
    const crossing = timing === "directive" || veto;
    const reply = await turn(thread, text, undefined, "original", async () => {
      if (timing === "transit" || crossing) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
      await built.sessions.append(first.ref, {
        kind: "AgentMessage",
        text: changed ? "Hold #7 instead?" : "Send the logs?",
        body: {},
      });
    });
    if (timing === "transit") await reply.steer("Yes", "late");
    if (timing === "before" || timing === "promoted") await reply.steer("Yes");
    else if (crossing)
      late = async () => {
        await built.sessions.append(reply.ref, { kind: "AgentMessage", text: "Send the logs?", body: {} });
        await reply.steer(text);
      };
    else if (timing === "transit") late = () => reply.steer(text);
    else await reply.steer(changed ? "Yes" : text);
    const warnings = veto && t.mock.method(console, "warn", () => {});
    const result = await reply.merge();
    if (warnings) {
      const log = JSON.stringify(warnings.mock.calls.map((call) => call.arguments));
      warnings.mock.restore();
      assert.match(log, /independent selection from test.*empty/);
      assert.doesNotMatch(log, /github\.com|o\/r#7|Send the logs/);
    }
    await reply.finish();
    assert.equal(late, undefined);
    assert.equal(result.status, timing === "directive" ? 200 : 403, timing);
    assert.equal(writes.length, timing === "directive" ? 1 : 0);
  }
});

test("a late delivery vetoes a repeated proposal regardless of review availability", async () => {
  for (const mode of ["no evidence", "other reviewer", "fresh read"]) {
    const mismatch = mode === "other reviewer";
    const { built, turn, writes, sha, review } = await consentFixture(async () => chooseSeven);
    const thread = randomUUID(),
      prior = await turn(thread, "Check 7");
    await prior.propose(7);
    if (mismatch)
      await built.autoPilotReviews!.put(sha, {
        ...review,
        by: "U2",
        tier: { ...review.tier!, decision: "needs-human" },
      });
    const text = mismatch ? "Land https://github.com/o/r/pull/7" : "Land o/r#7";
    const reply = await turn(thread, text, undefined, "original", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await built.sessions.append(prior.ref, { kind: "AgentMessage", text: "An update", body: {} });
    });
    await reply.steer(text);
    if (mode === "fresh read") await reply.status(7);
    const result = await reply.merge();
    assert.equal(result.status, 403);
    assert.match(JSON.stringify(result.body), /delivered between replies/);
    assert.deepEqual(writes, []);
    await reply.finish();
  }
});

test("an intervening report prevents pinning a repeated alias or changed reply", async () => {
  const { built, turn, writes } = await consentFixture(async () => chooseSeven);
  for (const timing of ["intake", "later", "changed"]) {
    const thread = randomUUID();
    const first = await turn(thread, "Check 7");
    await first.status(7);
    await first.post("Ready: https://github.com/o/r/pull/7");
    const text = timing === "changed" ? "Land o/r#7" : "Land #7";
    const report = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await built.sessions.append(first.ref, {
        kind: "AgentMessage",
        text: "Land https://github.com/other/repo/pull/7?",
        body: {},
      });
    };
    const reply = await turn(thread, text, undefined, "original", timing === "later" ? undefined : report);
    if (timing === "later") await report();
    if (timing === "changed") await reply.steer("Yes", "pending");
    else await reply.steer(text);
    await reply.expectQuestion(7, "auto_pilot_merge_held");
    assert.equal((await reply.merge()).status, 403);
    await reply.finish();
  }
  assert.deepEqual(writes, []);
});

test("non-personal traffic cannot replace or block a verified order", async () => {
  const { turn, writes } = await consentFixture(async () => chooseSeven);
  for (const [mode, sender] of [["session"], ["approval"], ["bot"], ["session", "U2"], ["bot", "U2"]]) {
    for (const steering of [false, true]) {
      const order = "Land https://github.com/o/r/pull/7";
      const live = await turn(randomUUID(), steering ? "Status?" : order);
      await live.steer("Internal update", mode, sender);
      if (steering) await live.steer(order);
      await live.status(7);
      const result = await live.merge();
      assert.equal(result.status, 200, JSON.stringify({ mode, sender, steering, result }));
      await live.finish();
    }
  }
  assert.equal(writes.length, 10);
});

test("another sender's update is not a personal merge request", async () => {
  const order = "Land https://github.com/o/r/pull/7";
  const { turn, writes } = await consentFixture(async (prompt) =>
    prompt.includes(order) ? chooseSeven : { requests: [] },
  );
  for (const mode of ["session", "bot"]) {
    const live = await turn(randomUUID(), "Status?");
    await live.steer(order, mode, "U2");
    await live.status(7);
    assert.equal((await live.merge()).status, 403);
    await live.finish();
  }
  assert.deepEqual(writes, []);
});

test("an update from another sender breaks proposal continuity", async () => {
  const { turn, writes } = await consentFixture(async () => acceptSeven);
  for (const sender of ["U1", "U2"]) {
    const thread = randomUUID();
    const first = await turn(thread, "Check 7");
    await first.propose(7);
    const live = await turn(thread, "Yes");
    await live.steer("Internal update", "session", sender);
    assert.equal((await live.merge()).status, sender === "U1" ? 200 : 403);
    await live.finish();
  }
  assert.equal(writes.length, 1);
});

test("a completed intervening update breaks agreement only across senders", async () => {
  const { turn, writes } = await consentFixture(async () => acceptSeven);
  for (const source of ["bot", "session"])
    for (const sender of ["U1", "U2"]) {
      const thread = randomUUID();
      await (await turn(thread, "Check 7")).propose(7);
      const earlier = await turn(thread, "Check progress");
      await earlier.steer("Review complete", source, sender);
      await earlier.finish();
      const live = await turn(thread, "Yes");
      assert.equal((await live.merge()).status, sender === "U1" ? 200 : 403, `${source}:${sender}`);
      await live.finish();
    }
  assert.equal(writes.length, 2);
});

test("a personal steer across a sender boundary has to identify its own target", async () => {
  const { turn, writes } = await consentFixture(async () => chooseSeven);
  for (const order of ["Land it", "Land o/r#7"]) {
    const thread = randomUUID();
    const first = await turn(thread, "Check 7");
    await first.propose(7);
    const live = await turn(thread, "Status?");
    await live.steer("Internal update", "session", "U2");
    await live.steer(order);
    assert.equal((await live.merge()).status, order === "Land it" ? 403 : 200, order);
    await live.finish();
  }
  assert.equal(writes.length, 1);
});

test("a repeated order across senders must identify its own target", async () => {
  let veto = false;
  const { turn, writes } = await consentFixture(async (prompt) =>
    veto && prompt.startsWith("<reply>") ? { requests: [] } : chooseSeven,
  );
  for (const order of ["Land it", "Land o/r#7", "veto"]) {
    veto = order === "veto";
    const text = veto ? "Land o/r#7" : order;
    const thread = randomUUID();
    const report = await turn(thread, "Check 7");
    await report.status(7);
    await report.post("Ready: https://github.com/o/r/pull/7");
    const live = await turn(thread, text);
    await live.steer("Internal update", "session", "U2");
    await live.steer(text);
    const result = await live.merge();
    await live.finish();
    assert.equal(result.status, order === "Land o/r#7" ? 200 : 403, order);
  }
  assert.equal(writes.length, 1);
});

test("a completed handoff can restrict but cannot replace a personal order", async () => {
  for (const update of ["Hold all merges", "Worker finished", "Land o/r#8"]) {
    const seen: string[] = [];
    const { turn, writes } = await consentFixture(async (prompt) => {
      if (prompt.includes(update)) seen.push(prompt);
      return prompt.includes("<limits>") && prompt.includes("Hold all merges")
        ? { consent: false, reason: "condition" }
        : chooseSeven;
    });
    const thread = randomUUID();
    const live = await turn(thread, "Land https://github.com/o/r/pull/7");
    await live.expectQuestion(7, "merge_request_recorded");
    await live.finish();
    const handoff = await turn(
      thread,
      update,
      { sessionSenderId: randomUUID(), delegatingRunId: live.ref.turnId },
      null,
      undefined,
      { author: "U1", body: {} },
    );
    await handoff.finish();
    const active = await turn(thread, "Approved tool", { approval: { requestId: randomUUID(), approved: true } });
    const result = await active.merge(7, { replyId: live.ref.turnId });
    const held = update === "Hold all merges";
    assert.equal(result.status, held ? 403 : 200, JSON.stringify(result));
    assert.equal(writes.length, Number(!held));
    assert.equal(seen.length, 1);
    assert.match(seen[0]!, /<limits>/);
    await active.finish();
  }
});

test("past bot and session steers are restrictions only on a fresh personal order", async () => {
  for (const update of ["Worker finished", "Hold all merges", "Land o/r#8", "Missing receipt"]) {
    const seen: string[] = [];
    const { turn, writes, built } = await consentFixture(async (prompt) => {
      if (prompt.includes(update)) seen.push(prompt);
      return prompt.includes("<limits>") && prompt.includes("Hold all merges")
        ? { consent: false, reason: "condition" }
        : chooseSeven;
    });
    const thread = randomUUID();
    const prior = await turn(thread, "Status?");
    await prior.steer("Bot finished", "bot", "U2");
    await prior.steer(update, "session");
    if (update === "Missing receipt")
      await built.sessions.append(prior.ref, {
        kind: "SteeringMessage",
        text: update,
        author: "U1",
        body: { ts: randomUUID() },
      });
    await prior.finish();
    const live = await turn(thread, "Land https://github.com/o/r/pull/7");
    await live.status(7);
    const result = await live.merge();
    const missing = update === "Missing receipt";
    const held = update === "Hold all merges" || missing;
    assert.equal(result.status, held ? 403 : 200, JSON.stringify(result));
    assert.equal(writes.length, Number(!held));
    assert.equal(seen.length, Number(!missing));
    if (!missing) {
      assert.match(seen[0]!, /<limits>/);
      assert.ok(seen[0]!.includes(JSON.stringify(["Bot finished", update])));
    }
    await live.finish();
  }
});

test("non-personal steers can restrict but never authorize a merge", async (t) => {
  for (const mode of [
    "session-author",
    "session-speaker",
    "session-file",
    "session-receipt",
    "before",
    "after",
    "late",
    "resumed",
    "reversed",
  ]) {
    const malformed = mode.startsWith("session") || mode === "reversed";
    let during: (() => Promise<void>) | undefined;
    const prompts: string[] = [];
    const { turn, writes, built } = await consentFixture(async (prompt) => {
      prompts.push(prompt);
      const deliver = during;
      during = undefined;
      await deliver?.();
      if (prompt.includes("<limits>") && prompt.includes("Hold all merges"))
        return { consent: false, reason: "condition" };
      return mode === "before" ? { ...chooseSeven, earlier: ["status", "status"] } : chooseSeven;
    });
    const thread = randomUUID();
    const live = await turn(thread, "Status?");
    const hold = () => live.steer("Hold all merges", mode === "before" ? "bot" : "session", "U2");
    if (malformed) await live.steer("Internal update", mode === "reversed" ? "session" : mode);
    if (mode === "before") {
      await hold();
      await live.steer("Check #8");
    }
    await live.steer("Land https://github.com/o/r/pull/7");
    if (mode === "after") await hold();
    if (mode === "reversed") {
      const read = built.signals.chatSignals.bind(built.signals);
      t.mock.method(built.signals, "chatSignals", async (...args: Parameters<typeof read>) => {
        const rows = await read(...args);
        rows[1]!.createdAt = rows[0]!.createdAt - 1;
        return rows;
      });
    }
    let active = live;
    if (mode === "resumed") {
      await live.expectQuestion(7, "merge_request_recorded");
      await live.finish();
      active = await turn(thread, "Approved tool", { approval: { requestId: randomUUID(), approved: true } });
      await active.steer("Hold all merges", "session");
    } else await live.status(7);
    if (mode === "late") during = hold;
    const result = await active.merge(7, { replyId: live.ref.turnId });
    assert.equal(result.status, 403, mode);
    if (malformed) assert.deepEqual(prompts, []);
    if (!malformed && mode !== "late") {
      const restrictions = prompts.filter((prompt) => prompt.includes("Hold all merges"));
      assert.equal(restrictions.length, 1);
      assert.ok(restrictions[0]?.includes("<limits>"));
      assert.ok(restrictions[0]?.includes(mode === "before" ? "before reply" : "after reply"));
      if (mode === "before") {
        assert.equal(restrictions[0]!.split("Status?").length, 2);
        assert.equal(restrictions[0]!.split("Check #8").length, 2);
        assert.ok(restrictions[0]!.indexOf("Check #8") > restrictions[0]!.indexOf("Hold all merges"));
      }
    }
    assert.deepEqual(writes, []);
    await active.finish();
  }
});

test("only a pinned personal command survives approval, including a checked link received during the run", async () => {
  const { built, turn, writes } = await consentFixture(async (prompt) => {
    if (prompt === "<reply>\nLand 7\n</reply>") return { requests: ["#7"] };
    return prompt.includes("<reply>\nPlease land ") ? { ...chooseSeven, action: "Please land" } : chooseSeven;
  });
  for (const steering of [false, true])
    for (const pin of [false, true, "repeat", "interrupted", "intake"]) {
      const thread = randomUUID();
      if (pin) {
        const prior = await turn(thread, "Check 8");
        await prior.propose(8);
      }
      const earlier = await turn(thread, "Summarize the notes");
      await earlier.post("A long unrelated note. ".repeat(2000));
      const text = `${steering ? "Land" : "Please land"} https://github.com/o/r/pull/7`;
      const live = await turn(thread, steering ? "Check the PR" : text, undefined, "original", async () => {
        if (pin !== "intake") return;
        await new Promise((resolve) => setTimeout(resolve, 5));
        await built.sessions.append(earlier.ref, { kind: "AgentMessage", text: "Send logs?", body: {} });
      });
      if (steering) await live.steer(text);
      const pinned = pin && !(pin === "intake" && !steering);
      if (pin) await live.expectQuestion(7, pinned ? "merge_request_recorded" : "auto_pilot_merge_held");
      else await live.status(7);
      if (typeof pin === "string") await live.steer(text, pin === "interrupted" ? "late" : undefined);
      await live.finish();
      const resumed = await turn(thread, "Approved tool", { approval: { requestId: randomUUID(), approved: true } });
      const result = await resumed.merge(7, { replyId: live.ref.turnId });
      assert.equal(result.status, pinned ? 200 : 403, JSON.stringify({ steering, pin, result }));
      await resumed.finish();
    }
  assert.equal(writes.length, 7);
  for (const steering of [false, true]) {
    const thread = randomUUID();
    const first = await turn(thread, "Check 7");
    await first.status(7);
    await first.post("Ready: https://github.com/o/r/pull/7");
    const other = await turn(thread, "Check 8");
    await other.register(8);
    await other.post(`Merge o/r#8? ${"Notes. ".repeat(5000)}`);
    const reply = await turn(thread, steering ? "Status?" : "Please land https://github.com/o/r/pull/7 now");
    if (steering) await reply.steer("Land 7");
    assert.equal((await reply.merge()).status, 200);
    await reply.finish();
  }
  assert.equal(writes.length, 9);
});

test("ordered comparisons preserve gaps, repetitions and repository switches across large reports", async () => {
  const inventory = [
    "o/r/pull/7",
    ...Array.from({ length: 300 }, (_, i) => `o/r/pull/${100 + i * 2}`),
    "b/r/pull/7",
    "o/r/pull/7",
  ]
    .map((id) => `https://github.com/${id}`)
    .join(" ");
  const prompts: string[] = [];
  const { turn } = await consentFixture(async (prompt) => {
    if (!prompt.includes(inventory)) return { intent: "earlier" };
    prompts.push(prompt);
    return chooseSeven;
  });
  const thread = randomUUID();
  for (const n of [7, 8]) {
    const report = await turn(thread, `Check ${n}`);
    await report.status(n);
    await report.post(n === 7 ? inventory : "https://github.com/o/r/pull/8");
  }
  const reply = await turn(thread, "Land the first PR in the first report");
  assert.equal((await reply.merge()).status, 200);
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1]!.includes("<limits>"));
  assert.ok(prompts.every((prompt) => prompt.indexOf(inventory) < prompt.indexOf("https://github.com/o/r/pull/8")));
  await reply.finish();
});

test("numeric orders keep only relevant reports and pass independent checks regardless of delivery", async () => {
  const numbers = ["7", "#7", "PR7", "PR#7"];
  const cases = ["ordered", "sparse", "collision"].flatMap((mode) => numbers.map((number) => ({ mode, number })));
  for (const mode of ["invented", "answer", "reference", "hold", "unavailable", "group", "dissent"])
    cases.push({ mode, number: "7" });
  for (const { mode, number, steering } of cases.flatMap((c) =>
    [false, true].map((steering) => ({ ...c, steering })),
  )) {
    const prompts: string[] = [];
    const { turn, writes } = await consentFixture(async (prompt) => {
      prompts.push(prompt);
      if (prompt.startsWith("<reply>")) {
        if (mode === "unavailable") return;
        return { requests: [mode === "invented" ? "o/r#7" : "#7"], group: mode === "group" };
      }
      if (prompt.includes("<limits>") && mode === "dissent")
        return { ...chooseSeven, requests: ["other/repo#7"], grants: unrestricted(chooseSeven.requests) };
      if (prompt.includes("<limits>")) {
        if (prompt.includes("Hold all merges")) return { consent: false, reason: "condition" };
        if (mode === "answer") return acceptSeven;
      }
      return chooseSeven;
    }, 256);
    const thread = randomUUID();
    const first = await turn(thread, "Check 7");
    await first.status(7);
    await first.post("Ready: https://github.com/o/r/pull/7");
    const other = await turn(thread, mode === "hold" ? "Hold all merges" : "Any updates?");
    const inventory = Array.from(
      { length: mode === "ordered" || mode === "sparse" ? 300 : 0 },
      (_, i) => `https://github.com/o/r/pull/${100 + i * (mode === "sparse" ? 2 : 1)}`,
    );
    if (mode === "collision") inventory.push("https://github.com/other/repo/pull/7");
    await other.post(inventory.join(" ") + " Notes. ".repeat(500));
    const order = mode === "reference" ? "Merge the first option from 7" : `Land ${number}`;
    const live = await turn(thread, steering ? "Status?" : order);
    if (steering) await live.steer(order);
    const selected = mode === "ordered" || mode === "sparse";
    assert.equal((await live.merge()).status, selected ? 200 : 403, `${mode} ${number} steering=${steering}`);
    assert.equal(writes.length, selected ? 1 : 0);
    if (selected) {
      assert.equal(prompts.length, 3);
      assert.ok(prompts[1]!.includes("<limits>"));
      assert.equal(prompts.at(-1), `<reply>\n${order}\n</reply>`);
      assert.ok(
        prompts
          .slice(0, 2)
          .every(
            (prompt) =>
              prompt.includes("Ready: https://github.com/o/r/pull/7") &&
              !prompt.includes("/pull/100") &&
              !prompt.includes('"o/r",100'),
          ),
      );
    }
    if (mode === "hold" || mode === "dissent") assert.ok(prompts.every((prompt) => !prompt.startsWith("<reply>")));
    await live.finish();
  }
});

test("repeated agreement fits the same model budget before or during verification", async () => {
  for (const during of [false, true]) {
    let late: (() => Promise<void>) | undefined;
    const { turn, writes } = await consentFixture(async () => {
      const deliver = late;
      late = undefined;
      await deliver?.();
      return acceptSeven;
    }, 15);
    const thread = randomUUID();
    const first = await turn(thread, "Check 7");
    await first.propose(7);
    const reply = await turn(thread, "Yes");
    const reaffirm = async () => {
      for (let n = 0; n < 52; n++) await reply.steer("Yes");
    };
    if (during) late = reaffirm;
    else await reaffirm();
    const result = await reply.merge();
    await reply.finish();
    assert.equal(result.status, 200, JSON.stringify({ during, result }));
    assert.equal(writes.length, 1);
  }
});

test("repeated agreement still answers the intervening unlinked question", async () => {
  for (const mode of ["immediate", "status", "reworded"]) {
    const { turn, writes } = await consentFixture(async (prompt) => {
      const intervening = prompt.includes("Send the logs?");
      if (prompt.includes("<pending>")) return { consent: !intervening };
      if (intervening && mode !== "reworded") return { intent: "unclear" };
      return acceptSeven;
    });
    const thread = randomUUID();
    const first = await turn(thread, "Check 7");
    await first.propose(7);
    await (await turn(thread, "What failed?")).post("Send the logs?");
    if (mode !== "immediate") {
      const report = await turn(thread, "Check 8");
      await report.status(8);
      await report.post("Ready: https://github.com/o/r/pull/8");
    }
    const reply = await turn(thread, "Yes");
    await reply.steer(mode === "reworded" ? "Yes, go ahead" : "Yes");
    assert.equal((await reply.merge()).status, 403);
    assert.deepEqual(writes, []);
    await reply.finish();
  }
});

test("an excluded link does not replace the latest proposal", async () => {
  const { turn, writes } = await consentFixture(async (prompt) =>
    prompt.includes("Merge o/r#8?")
      ? {
          ...chooseEight,
          action: "Yes to that one",
          source: "answer",
          decisions: ["merge"],
          roles: { "o/r#7": "excluded" },
        }
      : chooseSeven,
  );
  const thread = randomUUID();
  const first = await turn(thread, "Check 7");
  await first.register(7);
  await first.post("Merge https://github.com/o/r/pull/7?");
  const next = await turn(thread, "Check 8");
  await next.propose(8);
  const reply = await turn(thread, "Yes to that one, not https://github.com/o/r/pull/7");
  assert.equal((await reply.merge(8)).status, 200);
  assert.equal((await reply.merge(7)).status, 403);
  assert.equal(writes.length, 1);
  await reply.finish();
});

test("an earlier unique numbered order does not require unrelated inventory before two short reports", async () => {
  for (const number of ["7", "#7", "PR7", "PR#7"]) {
    const { turn } = await consentFixture(async () => chooseSeven, 256);
    const thread = randomUUID();
    const inventory = Array.from({ length: 300 }, (_, i) => `https://github.com/o/r/pull/${100 + i}`);
    await (await turn(thread, "List them")).post(inventory.join(" "));
    for (const n of [7, 8]) {
      const current = await turn(thread, `Check ${n}`);
      await current.status(n);
      await current.post(`Ready: https://github.com/o/r/pull/${n}`);
    }
    const reply = await turn(thread, `Land ${number}`);
    const result = await reply.merge();
    await reply.finish();
    assert.equal(result.status, 200, JSON.stringify({ number, result }));
  }
});

test("a literal order fits despite unrelated historical inventory", async () => {
  const { turn } = await consentFixture(async () => ({ ...chooseSeven, action: "Please land" }), 256);
  const thread = randomUUID();
  const inventory = Array.from({ length: 300 }, (_, i) => `https://github.com/o/r/pull/${100 + i}`);
  await (await turn(thread, "List them")).post(inventory.join(" "));
  const last = await turn(thread, "Check 7");
  await last.status(7);
  await last.post("Ready: https://github.com/o/r/pull/7");
  await (await turn(thread, "More notes?")).post("Unrelated. ".repeat(500));
  const reply = await turn(thread, "Please land https://github.com/o/r/pull/7 now");
  assert.equal((await reply.merge()).status, 200);
  await reply.finish();
});

test("a short intervening exchange cannot force unrelated inventory back into the policy prompt", async () => {
  const { turn, writes } = await consentFixture(async (prompt) => {
    assert.ok(!prompt.includes("Unrelated inventory"));
    return chooseSeven;
  }, 256);
  const thread = randomUUID();
  for (const n of [7, 8]) {
    const status = await turn(thread, `Check ${n}`);
    await status.status(n);
    await status.post(`https://github.com/o/r/pull/${n} ${n === 8 ? "Unrelated inventory. ".repeat(2000) : "Ready"}`);
  }
  await (await turn(thread, "What time is it?")).post("Noon");
  const reply = await turn(thread, "Land https://github.com/o/r/pull/7");
  assert.equal((await reply.merge(8)).status, 403);
  assert.equal((await reply.merge(7)).status, 200);
  assert.equal(writes.length, 1);
  await reply.finish();
});

test("a reaffirmation preserves only the original proposal and unrelated steering cannot transfer agreement", async () => {
  let choice = chooseSeven;
  let during: (() => Promise<void>) | undefined;
  const confirmations: string[] = [];
  const { built, turn, writes } = await consentFixture(async (prompt) => {
    if (prompt.includes("<pending>")) confirmations.push(prompt);
    await during?.();
    during = undefined;
    const action = prompt.includes("<reply>\nSounds good to me\n") ? "Sounds good to me" : "Yes";
    return { ...choice, action, source: "answer", decisions: ["merge"] };
  });
  for (const again of ["Yes", "Sounds good to me", "file", "author"]) {
    const thread = randomUUID(),
      question = await turn(thread, "Check 7");
    await question.propose(7);
    const answer = await turn(thread, "Yes");
    if (again === "author") {
      during = () => answer.steer("Yes", "author");
      assert.equal((await answer.merge()).status, 403);
      await answer.finish();
      continue;
    }
    if (again === "file") {
      await built.sessions.appendMany(answer.ref, [
        { kind: "ToolCall", callId: "files", body: { action: "post" } },
        { kind: "ToolResult", callId: "files", body: { ok: true, files: [{ artifactId: "f" }] } },
      ]);
      await answer.steer("Yes");
      assert.equal((await answer.merge()).status, 403);
      await answer.finish();
      continue;
    }
    if (again === "Yes") await answer.steer("Yes");
    await answer.steer(again);
    assert.equal((await answer.merge()).status, 200, again);
    assert.equal(confirmations.length, again === "Yes" ? 0 : 1);
    if (confirmations.length) assert.equal(confirmations.pop()!.split("Yes").length, 2);
    assert.equal(writes.splice(0).length, 1);
    await answer.finish();
  }
  for (const [target, late] of [
    [7, false],
    [8, false],
    [8, true],
  ] as const) {
    const threadRef = randomUUID(),
      first = await turn(threadRef, "Check 8");
    await first.register(8);
    await first.post("Should I merge o/r#8?");
    const live = await turn(threadRef, "Yes");
    const changeProposal = async () => {
      await live.register(7);
      await built.sessions.append(live.ref, { kind: "AgentMessage", text: "Should I merge o/r#7?", body: {} });
      await live.steer("Yes");
    };
    choice = target === 7 ? chooseSeven : chooseEight;
    if (late) during = changeProposal;
    else await changeProposal();
    assert.equal((await live.merge(target)).status, 403);
    assert.equal(during, undefined);
    await live.steer("Also send me the logs");
    assert.equal((await live.merge(target)).status, 403);
    assert.deepEqual(writes, []);
    await live.finish();
  }
});

test("an identical completed answer cannot move past a different proposal", async () => {
  let confirmations = 0;
  const { built, turn, writes } = await consentFixture(async (prompt) => {
    if (prompt.includes("<pending>")) confirmations++;
    return acceptSeven;
  });
  for (const interrupted of [true, false]) {
    const thread = randomUUID(),
      question = await turn(thread, "Check 7");
    await question.propose(7);
    const first = await turn(thread, "Yes");
    if (interrupted) {
      await first.propose(8);
    } else {
      await built.sessions.appendMany(first.ref, [
        { kind: "ToolCall", callId: "try", body: { action: "post", text: "Merge o/r#8?" } },
        { kind: "ToolResult", callId: "try", body: { ok: false } },
      ]);
      await first.finish();
    }
    await (await turn(thread, "Yes")).post("Noted.");
    const resume = await turn(thread, "Approved tool", { approval: { requestId: randomUUID(), approved: true } });
    const result = await resume.merge(7, { replyId: first.ref.turnId });
    if (interrupted) assert.match(JSON.stringify(result.body), /proposal changed/);
    assert.equal(result.status, interrupted ? 403 : 200);
    await resume.finish();
  }
  assert.equal(writes.length, 1);
  assert.equal(confirmations, 0);
});

test("a matching proposal can ground an imperative without a separate Markdown link", async () => {
  const { writes, turn } = await consentFixture(async () => chooseSeven);
  const thread = randomUUID(),
    prior = await turn(thread, "Check the fix");
  await prior.expectQuestion(7, "merge_consent_required");
  await prior.post("Should I merge o/r#7?");
  const reply = await turn(thread, "Ship it");
  assert.equal((await reply.merge()).status, 200);
  assert.equal(writes.length, 1);
  await reply.finish();
});

test("eligible live channel replies can answer a proposal in either form but cannot independently order a merge", async () => {
  let answer = false;
  const { built, scope, turn, writes } = await consentFixture(async () => ({
    ...chooseSeven,
    source: answer ? "answer" : "instruction",
    decisions: ["merge"],
  }));
  await built.config.setSharingPosture(orgScope(), "open");
  await built.config.setSharingPosture(scope, "open");
  for (const mode of ["list", "offline", "order", "agreement", "steer"]) {
    answer = mode === "agreement";
    const thread = `slack/C1:${randomUUID()}`;
    const prior = await turn(thread, "What is ready?", { origin: { kind: "ambient", live: true } });
    const statusOnly = mode === "list" || mode === "steer";
    if (statusOnly) await prior.status(7);
    else await prior.expectQuestion(7, "merge_consent_required");
    await prior.post(statusOnly ? "https://github.com/o/r/pull/7 is green." : "Merge o/r#7?");
    const directive = mode === "steer" ? "Status?" : "Ship it";
    const reply = await turn(thread, answer ? "yes" : directive, {
      origin: { kind: "ambient", live: mode !== "offline" },
    });
    if (mode === "steer") await reply.steer("Land o/r#7");
    const merged = await reply.merge();
    assert.equal(merged.status, mode === "order" || answer ? 200 : 403, mode);
    await reply.finish();
  }
  assert.equal(writes.length, 2);
});

test("a proposal backs an imperative on a verified continuation, a list still needs the original request receipt", async () => {
  const { turn, writes } = await consentFixture(async () => chooseSeven);
  for (const proposal of [false, true]) {
    const thread = randomUUID();
    const prior = await turn(thread, "Check the PR");
    if (proposal) await prior.expectQuestion(7, "merge_consent_required");
    else await prior.status(7);
    await prior.post(proposal ? "Merge o/r#7?" : "Ready: https://github.com/o/r/pull/7");
    const reply = await turn(thread, "Ship it");
    await reply.finish();
    const resumed = await turn(thread, "Approved tool", { approval: { requestId: randomUUID(), approved: true } });
    const result = await resumed.merge(7, { replyId: reply.ref.turnId });
    assert.equal(result.status, proposal ? 200 : 403);
    if (!proposal) assert.match(JSON.stringify(result.body), /original turn did not record/);
    await resumed.finish();
  }
  assert.equal(writes.length, 1);
});

test("read-only reports never call a judge; only the selected review reaches the policy check", async () => {
  const prompts: string[] = [];
  const { sha, turn, writes } = await consentFixture(async (prompt) => {
    prompts.push(prompt);
    return chooseEight;
  });
  const thread = randomUUID();
  const other = await turn(thread, "Check the other changes");
  for (const n of [9, 10]) await other.register(n);
  await other.post("Other changes are pending.");
  for (const [n, label] of [
    [7, "First"],
    [8, "Second"],
    [8, "Fresh"],
  ] as const) {
    const opening = await turn(thread, `${label} report on ${n}`);
    assert.equal((await opening.status(n)).status, 200);
    await opening.post(`Ready: https://github.com/o/r/pull/${n}`);
  }
  assert.equal(prompts.length, 0);
  const reply = await turn(thread, "Merge 8");
  assert.equal((await reply.merge(7)).status, 403);
  assert.equal((await reply.merge(8)).status, 200);
  assert.equal(prompts.length, 2);
  assert.deepEqual(writes, [[mergeUrl(8), { sha }]]);
  assert.ok(prompts[1]!.includes("<limits>"));
  assert.ok(prompts[1]!.includes("o/r#8") && !prompts[1]!.includes("o/r#7"));
  await reply.finish();
  const last = await turn(thread, "Check seven");
  await last.status(7);
  await last.post("Ready: https://github.com/o/r/pull/7");
  const explicit = await turn(thread, "Land https://github.com/o/r/pull/8");
  assert.equal((await explicit.merge(8)).status, 200);
  assert.equal(prompts.length, 4);
  assert.ok(prompts.slice(2).every((p) => !p.includes("Other changes are pending.")));
  await explicit.finish();
});

test("an exact single choice still requires both intent and current policy", async () => {
  for (const granted of [true, false]) {
    const run = await mergeExchange("Merge o/r#7", chooseSeven, [7]);
    run.judge.limits = async () => (granted ? chooseSeven : { consent: false, reason: "policy" });
    await run.expectMerges([7, granted ? 200 : 403]);
    assert.equal(run.prompts.length, 1);
    assert.deepEqual(run.calls, { limits: 1 });
  }
});

test("earlier choices exclude unrelated reports, not intervening instructions or ordinal alternatives", async () => {
  for (const [text, first, second, verdict] of [
    ["Land 7", 7, 8, chooseSeven],
    ["Could you merge #7, please?", 7, 8, chooseSeven],
    ["Merge the first one after 7 days", 8, 7, chooseEight],
  ] as const) {
    const seen: string[] = [];
    const { turn, sha, writes } = await consentFixture(async (prompt) => {
      seen.push(prompt);
      if (!prompt.includes(`github.com/o/r/pull/${first}`)) return { intent: "earlier" };
      if (text.startsWith("Could")) return { ...verdict, action: "Could you merge" };
      if (first === 8 && prompt.includes("<limits>"))
        return { ...verdict, grants: { "o/r#8": timedGrant("after 7 days", daysFromNow(7)) } };
      return verdict;
    }, 1000);
    const thread = randomUUID();
    for (const number of [first, second]) {
      const report = await turn(thread, `Check ${number}`);
      await report.status(number);
      await report.post(`https://github.com/o/r/pull/${number}`);
      if (number === first) await (await turn(thread, "Hold until green")).post("Unrelated details. ".repeat(3000));
    }
    const reply = await turn(thread, text);
    assert.equal((await reply.merge(second)).status, 403);
    assert.equal((await reply.merge(first)).status, first === 8 ? 403 : 200);
    assert.deepEqual(writes, first === 8 ? [] : [[mergeUrl(first), { sha }]]);
    assert.ok(seen.at(-1)?.includes(`<reviewed>{"o/r#${first}"`));
    assert.ok(seen.at(-1)?.includes("Hold until green"));
    assert.equal(seen.filter((prompt) => prompt.includes("<limits>")).length, 1);
    for (const prompt of seen.slice(-2)) {
      const earlier = prompt.indexOf(`github.com/o/r/pull/${first}`);
      assert.ok(earlier >= 0 && earlier < prompt.indexOf(`github.com/o/r/pull/${second}`));
    }
    assert.ok(seen.every((prompt) => !prompt.includes("Unrelated details")));
    await reply.finish();
  }
});

test("a position in a report binds the visible item, not the latest PR or the readers' guess", async () => {
  const first = "Merge the first one in the first report";
  for (const [text, intent, selection, expected, variant] of [
    [first, chooseSeven, chooseSeven, 7],
    [first, chooseSeven, chooseSeven, 7, "greeting"],
    [first, chooseSeven, chooseSeven, 7, "steer"],
    [first, chooseEight, chooseEight, null, "steer"],
    [first, chooseEight, chooseEight, null],
    [first, chooseSeven, chooseEight, null],
    [first, chooseEight, chooseEight, null, "unverified"],
    [first, chooseEight, chooseEight, null, "unlinked"],
    [first, chooseSeven, chooseSeven, null, "duplicate"],
    [`${first} once I approve`, chooseSeven, chooseSeven, null],
    ["Land the first PR from the second report", chooseEight, chooseEight, 8],
    ["Merge the second one in the first report", chooseEight, chooseEight, null],
    ["Merge the second one in the first report", chooseEight, chooseEight, 8, "pair"],
  ] as const) {
    const seen: string[] = [];
    const { turn, sha, writes } = await consentFixture(async (prompt) => {
      seen.push(prompt);
      return prompt.includes("<limits>") ? selection : intent;
    });
    const thread = randomUUID();
    if (variant === "greeting") await (await turn(thread, "Hello")).post("How can I help?");
    for (const n of [7, 8]) {
      const report = await turn(thread, "Give me a report");
      if (variant !== "unverified" || n !== 7) await report.status(n);
      const links = [`https://github.com/o/r/pull/${n}`];
      if (n === 7 && variant === "unlinked") links[0] = "#7";
      if (n === 7 && variant === "duplicate") links.push(links[0]!);
      if (n === 7 && variant === "pair") {
        await report.status(8);
        links.push("https://github.com/o/r/pull/8");
      }
      await report.post(`Green: ${links.join(", ")}`);
    }
    const reply = await turn(thread, variant === "steer" ? "Status?" : text);
    if (variant === "steer") await reply.steer(text);
    for (const n of [8, 7]) assert.equal((await reply.merge(n)).status, expected === n ? 200 : 403, text);
    assert.deepEqual(writes, expected ? [[mergeUrl(expected), { sha }]] : []);
    if (expected) assert.equal(seen.length, 2);
    for (const prompt of seen) {
      const earlier = prompt.indexOf("github.com/o/r/pull/7");
      assert.ok(earlier >= 0 && earlier < prompt.indexOf("github.com/o/r/pull/8"));
    }
    await reply.finish();
  }
});

test("report choices require a verified identity, not just an agreed guess", async () => {
  const link = "https://github.com/o/r/pull/8";
  const mixed = `1. #7 is green\n2. ${link} is green`;
  const other = "https://github.com/b/r/pull/8";
  const recap = `${link} ${other} ${link}`;
  const labeled = `1. API: ${link}\n2. Docs: https://github.com/o/r/pull/7`;
  for (const [text, subject, expected, role] of [
    [labeled, "docs PR", 403],
    [labeled, "API PR", 200],
    [labeled.replace("Docs", "API"), "API PR", 403],
    [`1. API: #7\n2. Docs: ${link}`, "docs PR", 200],
    [`1. Docs: #7\n2. Docs: ${link}`, "docs PR", 403],
    [`[Docs](${link})`, "docs one", 200],
    [`Docs: ${other} and [Docs](${link})`, "docs PR", 403],
    [`API: ${other} and [Docs](${link})`, "docs PR", 200],
    [`1. Docs: ${link}`, "fourth", 403],
    [`1. Docs: ${link}`, "fourth please", 403],
    [`1. Docs: ${link}`, "reviewed update", 403],
    [`1. Docs: ${link}`, "docs", 200],
    [labeled, "fourth", 403],
    [labeled, "fourth please", 403],
    [labeled, "API please", 200],
    [labeled, "first two", 403],
    [labeled, "first available", 403],
    [labeled, "first, thanks", 403],
    [labeled, "fourth PR", 403],
    [labeled, "fourth docs PR", 403],
    [labeled, "fourth one", 403],
    [labeled, "first docs PR in the first report", 403],
    [labeled, "first green PR", 403],
    [labeled, "first passing one", 403],
    [labeled, "first PR in the first report", 200],
    [labeled, "first", 200],
    [labeled, "second", 403],
    [labeled, "first please", 200],
    [labeled, "second please", 403],
    [`https://github.com/o/r/pull/7, b/r#7, ${link}`, "second one in the first report", 403],
    [`${link}, b/r#8`, "last one", 403],
    [`[b/r#8](${link})`, "first one", 403],
    [`[o/r#8](${link})`, "first one", 200],
    [`[PR #8](${link})`, "first one", 200],
    [recap, "first one in the first report", 200],
    [recap, "third one in the first report", 403],
    [`${other} ${link}`, "first one", 403],
    [`${other} ${link}`, "second one", 200],
    [mixed, "first one in the first report", 403],
    [mixed, "second one in the first report", 200],
    [mixed, "second one in the first report", 200, "selected"],
    [mixed, "second one in the first report", 403, "pinned"],
    [mixed, "first one", 403],
    [mixed, "second one", 200],
    [`#7 and ${link} are green`, "first one in the first report", 403],
    [`PR 7, then ${link}`, "first one", 403],
    [`[#7](${link})`, "first one in the first report", 403],
  ] as const) {
    const { turn, writes } = await consentFixture(async (prompt) =>
      role && prompt.includes("<limits>") ? { ...chooseEight, roles: { "o/r#8": role } } : chooseEight,
    );
    const thread = randomUUID();
    const report = await turn(thread, "Give me a report");
    for (const n of [7, 8]) await report.status(n);
    await report.post(text);
    const reply = await turn(thread, `Merge the ${subject}`);
    assert.equal((await reply.merge(8)).status, expected, text);
    assert.equal(writes.length, expected === 200 ? 1 : 0);
    await reply.finish();
  }
  const reversed = await mergeExchange("Merge the first one", chooseSeven, [8, 7]);
  await reversed.expectMerges([7, 403], [8, 403]);
});

test("same-number choices need a unique target before a repository-specific veto", async () => {
  const seen: string[] = [],
    policies: (string | undefined)[] = [];
  const { turn, writes } = await consentFixture(async (prompt) => {
    seen.push(prompt);
    if (prompt.includes("<limits>")) {
      const { repo } = JSON.parse(prompt.split("<limits>")[1]!.split("</limits>")[0]!);
      policies.push(repo);
      if (repo) return { consent: false, reason: "policy" };
    }
    return chooseSeven;
  });
  const thread = randomUUID();
  for (const repo of ["docs", "r"]) {
    const report = await turn(thread, `Check ${repo}`);
    await report.context(repo, 7);
    await report.post(`https://github.com/o/${repo}/pull/7`);
  }
  for (const text of ["Land 7", "Please land #7!"]) {
    const reply = await turn(thread, text);
    assert.equal((await reply.merge()).status, 403);
    assert.deepEqual(writes, []);
    assert.equal(seen.length, 1);
    for (const prompt of seen) assert.match(prompt, /docs\/pull\/7.*r\/pull\/7/s);
    seen.length = 0;
    await reply.finish();
  }
  const named = await turn(thread, "Merge the first PR in the second report");
  assert.equal((await named.merge()).status, 403);
  assert.deepEqual(policies, [undefined, "o/r"]);
  assert.deepEqual(writes, []);
  await named.finish();
});

test("a refreshed report supersedes the earlier revision but keeps its disclosure and the person's limits", async () => {
  const judged: string[] = [];
  const { sha, refresh, turn, url, writes } = await consentFixture(async (prompt) => {
    judged.push(prompt);
    return { ...chooseSeven, acceptance: "including the service fee" };
  });
  const thread = randomUUID(),
    current = "d".repeat(40);
  const previous = await turn(thread, "Keep costs down. Summarize the docs.");
  await previous.post("A long, unrelated report. ".repeat(32000));
  for (const id of [sha, current]) {
    await refresh(id);
    const start = await turn(thread, "What is the latest revision?");
    if (id === sha) await start.register(7, "Adds a service fee");
    assert.equal((await start.status(7, id)).status, 200);
    await start.post(`https://github.com/o/r/pull/7 at ${id}`);
  }
  const reply = await turn(thread, "Land the reviewed update including the service fee");
  assert.equal((await reply.merge(7, { revision: current })).status, 200);
  assert.deepEqual(writes, [[`${url}/merge`, { sha: current }]]);
  assert.ok(judged.at(-1)?.includes("Adds a service fee") && judged.at(-1)?.includes("Keep costs down"));
  assert.ok(judged.every((prompt) => !prompt.includes("unrelated report")));
  await reply.finish();
});

test("a named pin checks the current review without revealing the attempted revision to the first readers", async () => {
  for (const pin of ["ddddddd", "ccccccc"]) {
    const current = "d".repeat(40),
      ref = "o/r#7";
    const { turn, sha, refresh, from, writes, samePatch } = await consentFixture(async (prompt) => {
      if (!prompt.includes("<update>")) assert.ok(!prompt.includes(current));
      return {
        ...chooseSeven,
        roles: { [ref]: "pinned" },
        pins: { [ref]: pin },
        grants: { [ref]: { pin, from: null, until: null } },
      };
    });
    const thread = randomUUID(),
      report = await turn(thread, "Check 7");
    await report.status(7);
    await report.post(`https://github.com/o/r/pull/7 at ${sha}`);
    for (const head of [sha, current])
      samePatch.add(`https://api.github.com/repos/o/r/compare/${from}...${head}?per_page=1`);
    await refresh(current);
    const reply = await turn(thread, `Land #7 only at ${pin}`);
    assert.equal((await reply.merge(7, { revision: current })).status, current.startsWith(pin) ? 200 : 403);
    assert.equal(writes.length, Number(current.startsWith(pin)));
    await reply.finish();
  }
});

test("a refreshed disclosure binds neither a different change nor extra conditions", async () => {
  for (const [change, recorded, disclosure = "Adds a service fee"] of [
    ["the service fee", true, "Removes a service fee"],
    ["the account fee", true],
    ["the fee", true],
    ["the service fee once I approve", true],
    ["the service fee tomorrow", true],
    ["the service fee", false],
  ] as const) {
    const { sha, refresh, turn, writes } = await consentFixture(async () => ({
      ...chooseSeven,
      acceptance: `including ${change}`,
    }));
    const thread = randomUUID(),
      current = "d".repeat(40);
    const prior = await turn(thread, "Status");
    await prior.register(7, disclosure);
    await prior.post(`https://github.com/o/r/pull/7 at ${sha}`);
    await refresh(current);
    const status = await turn(thread, "Refresh");
    if (recorded) assert.equal((await status.status(7, current)).status, 200);
    await status.post(`https://github.com/o/r/pull/7 at ${current}`);
    const reply = await turn(thread, `Land the reviewed update including ${change}`);
    assert.equal((await reply.merge(7, { revision: current })).status, 403, change);
    assert.deepEqual(writes, []);
    await reply.finish();
  }
});

test("unclear scope does not become a change disclosure on the next question", async () => {
  let checking = true;
  const { turn } = await consentFixture(async (prompt) => {
    if (checking) return { intent: "unclear" };
    return prompt.includes("<required_disclosure>") ? { consent: "ask", reason: "disclosure" } : chooseSeven;
  });
  const thread = randomUUID();
  for (const text of ["Check 7", "Anything new?"]) {
    const q = await turn(thread, text);
    await q.expectQuestion(7, "merge_consent_required");
    await q.post("Shall I merge o/r#7?");
  }
  checking = false;
  const reply = await turn(thread, "Ship it");
  assert.equal((await reply.merge()).status, 200);
  await reply.finish();
});

test("a clarification can introduce another PR without losing the earlier list", async () => {
  const calls: string[] = [];
  const { turn } = await consentFixture(async (prompt) => {
    calls.push(prompt);
    return prompt.includes("github.com/o/r/pull/7") ? chooseSeven : { intent: "earlier" };
  });
  const thread = randomUUID();
  for (const [n, text] of [
    [7, "Which PR is ready?"],
    [8, "How does that compare to #8?"],
  ] as const) {
    const prior = await turn(thread, text);
    await Promise.all([1, 2].map(() => prior.status(n)));
    await prior.post(`Ready: https://github.com/o/r/pull/${n}`);
  }
  assert.equal(calls.length, 0);
  const reply = await turn(thread, "Land the first one");
  assert.equal((await reply.merge()).status, 200);
  assert.equal(calls.length, 3);
  assert.ok(!calls[0]!.includes("github.com/o/r/pull/7"));
  assert.ok(calls.slice(1).every((p) => p.includes("github.com/o/r/pull/7")));
  await reply.finish();
});

test("neither filtering nor retrieving earlier choices can reverse a later hold", async () => {
  const prompts: string[] = [];
  const { turn, writes } = await consentFixture(async (prompt) => {
    if (!prompt.includes("<limits>")) return chooseSeven;
    prompts.push(prompt);
    return prompt.indexOf("Lift the freeze") < prompt.indexOf("Reinstate the freeze")
      ? { consent: false }
      : chooseSeven;
  });
  const thread = randomUUID(),
    prior = await turn(thread, "Lift the freeze. Check 7.");
  await prior.status(7);
  await prior.post("https://github.com/o/r/pull/7");
  await (await turn(thread, "Reinstate the freeze")).post("Done.");
  const recent = await turn(thread, "Check 8");
  await recent.status(8);
  await recent.post("https://github.com/o/r/pull/8");
  const last = await turn(thread, "Land 7");
  assert.equal((await last.merge()).status, 403);
  assert.equal(prompts.length, 1);
  assert.equal(writes.length, 0);
  await last.finish();
});

test("a new web conversation cannot spend the original conversation's approval", async () => {
  const { turn, writes } = await consentFixture(async () => ({
    ...chooseSeven,
    source: "answer",
    decisions: ["merge"],
  }));
  const thread = randomUUID(),
    question = await turn(thread, "Check 7");
  await question.register(7);
  await question.post("Should I merge o/r#7?");
  const reply = await turn(thread, "Yes");
  const separate = await turn(`web:U1:${randomUUID()}`, "Continue", {
    sessionSenderId: reply.ref.sessionId,
    delegatingRunId: reply.ref.turnId,
  });
  const result = await separate.merge(7, { replyId: reply.ref.turnId });
  assert.equal(result.status, 403);
  assert.deepEqual(writes, []);
  await separate.finish();
  assert.equal((await reply.merge()).status, 200);
  await reply.finish();
});

test("a trusted worker's reviewed PR read grounds one explicit approval after handback", async () => {
  const { built, sha, from, url, pull, review, writes, reads, turn } = await consentFixture(async (prompt) => {
    if (prompt.includes("Worker finished")) {
      assert.match(prompt, /<limits>/);
      if (prompt.includes("Hold all merges")) return { consent: false, reason: "condition" };
    }
    return { ...chooseSeven, action: "Yes merge" };
  });
  for (const mode of ["readonly", "stale", "base", "hold", "untiered", "needs-human", "parent-read"]) {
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
    if (mode !== "parent-read") {
      const before = reads();
      const result = await worker.call({ method: "GET", url }, delegatingRunId);
      assert.equal((result.body as { body: string }).body, JSON.stringify(pull));
      if (readOnly) assert.equal(reads(), before);
    }
    await worker.finish();
    await parent.finish();
    const handback = await turn(
      thread,
      mode === "hold" ? "Worker finished. Hold all merges" : "Worker finished",
      { sessionSenderId: worker.ref.sessionId, delegatingRunId },
      null,
      undefined,
      { author: "U1", body: {} },
    );
    if (mode === "parent-read")
      assert.equal((await handback.call({ method: "GET", url }, delegatingRunId)).status, 200);
    await handback.post("[PR 7](https://github.com/o/r/pull/7) is ready for your merge approval.");
    const reply = await turn(thread, "Yes merge");
    const put = { method: "PUT", url: `${url}/merge`, body: JSON.stringify({ sha }) };
    const held = readOnly || mode === "stale" || mode === "base" || mode === "hold";
    assert.equal((await reply.call(put)).status, held ? 403 : 200, mode);
    if (!held) assert.equal((await reply.call(put)).status, 409);
    assert.deepEqual(writes.splice(0), held ? [] : [[put.url, { sha }]]);
    await reply.finish();
  }
});

async function mergeExchange(
  text: string,
  verdict: {
    consent: boolean;
    source: string;
    requests: string[];
    action?: string;
    closing?: string;
    intent?: string;
    decisions?: string[];
  },
  order = [7, 8],
  options: {
    disclosure?: string;
    clarify?: boolean | "status";
    clear?: boolean;
    steer?: string;
    budget?: number;
    timezone?: string;
    beforeIntake?: () => Promise<void>;
  } = {},
) {
  const { disclosure, clarify, clear } = options;
  const prompts: string[] = [];
  const calls = { limits: 0 };
  const judge = {
    limits: async (_prompt: string): Promise<object | undefined> => verdict,
  };
  const { built, scope, sha, turn, writes } = await consentFixture(async (prompt) => {
    if (prompt.includes("<reply>\nWhich PRs are green?\n</reply>")) return { intent: "unclear" };
    if (prompt.includes("<limits>")) {
      calls.limits++;
      return judge.limits(prompt);
    }
    prompts.push(prompt);
    return verdict;
  }, options.budget);
  const thread = randomUUID(),
    prior = await turn(thread, "Which PRs are green?");
  if (disclosure) {
    await prior.register(7, disclosure);
    await prior.status(8);
  } else
    for (const [i, n] of order.entries()) {
      await prior.expectQuestion(n, i === 0 ? "merge_consent_required" : "auto_pilot_merge_held");
    }
  const links = order.map((n) => `[PR ${n}](https://github.com/o/r/pull/${n})`).join(", ");
  await prior.post(`Green: ${links}. Should I merge #7?`);
  if (clear)
    await built.sessions.appendClear(
      testTenant,
      { sessionId: prior.ref.sessionId, turnId: randomUUID() },
      { text: "Cleared", busy: async () => false, carry: async () => ({}) },
    );
  if (clarify) {
    const follow = await turn(thread, "Which one is safer?");
    if (clear) await built.sessions.appendMany(follow.ref, hiddenMessages(120));
    if (!clear) {
      const read =
        clarify === "status"
          ? await follow.status(8)
          : await follow.call({ method: "GET", url: "https://api.github.com/repos/o/r/pulls/8" });
      assert.equal(read.status, 200);
    }
    await follow.post("The second one, [#8](https://github.com/o/r/pull/8).");
  }
  await built.sessions.append(
    { sessionId: prior.ref.sessionId, turnId: randomUUID() },
    { kind: "AgentMessage", text: "The last check passed.", body: {} },
  );
  if (options.steer)
    await built.sessions.append(prior.ref, {
      kind: "SteeringMessage",
      text: "What about 8?",
      body: { speakerId: options.steer },
    });
  const zone = options.timezone ? { timezone: options.timezone } : undefined;
  const reply = await turn(thread, text, zone, "original", options.beforeIntake);
  async function expectMerges(...attempts: [pr: number, status: number][]) {
    for (const [pr, status] of attempts) assert.equal((await reply.merge(pr)).status, status, `${text} (PR ${pr})`);
    const successful = attempts.filter(([, status]) => status === 200);
    assert.deepEqual(
      writes,
      successful.map(([pr]) => [mergeUrl(pr), { sha }]),
      text,
    );
    await reply.finish();
  }
  return {
    expectMerges,
    merge: reply.merge,
    steer: reply.steer,
    writes,
    prompts,
    calls,
    judge,
    finish: reply.finish,
    setPolicy: (value: string) => built.config.setSoul(scope, value),
  };
}

const chooseEight = { ...chooseSeven, requests: ["o/r#8"] };
const chooseBoth = {
  ...chooseSeven,
  intent: "merge",
  requests: ["o/r#7", "o/r#8"],
};

test("clarifying the list preserves the verified choices but clearing the chat does not", async () => {
  for (const clear of [false, true]) {
    const run = await mergeExchange("Ship it", chooseEight, [7, 8], { clarify: true, clear });
    run.judge.limits = async (prompt) => {
      for (const text of [
        "Which PRs are green?",
        "github.com/o/r/pull/7",
        "Which one is safer?",
        "The second one",
        "c".repeat(40),
      ])
        assert.ok(prompt.includes(text));
      return chooseEight;
    };
    await run.expectMerges([7, 403], [8, clear ? 403 : 200]);
  }
});

test("a clarification read keeps earlier choices retrievable without priming the scope reader", async () => {
  for (const [text, clarify, expected] of [
    ["Actually land #7", true, [true]],
    ["Actually land 7", true, [true]],
    ["Land the first one", "status", [false, true]],
  ] as const) {
    const run = await mergeExchange(
      text,
      text.startsWith("Actually") ? { ...chooseSeven, action: "Actually land" } : chooseSeven,
      [7, 8],
      { clarify },
    );
    await run.expectMerges([8, 403], [7, 200]);
    assert.deepEqual(
      run.prompts.map((p) => p.includes("github.com/o/r/pull/7")),
      expected,
    );
  }
});

test("a budget hold never asks the person to repeat a merge command", async () => {
  const run = await mergeExchange("Merge 8", chooseEight, [8], { budget: 1 });
  const decision = await run.merge(8);
  assert.equal((decision.body as { error: string }).error, "auto_pilot_merge_held");
  assert.match(JSON.stringify(decision.body), /history budget/);
  assert.equal(run.writes.length, 0);
  await run.finish();
});

test("steers from the speaker stay in context, another speaker ends it", async () => {
  for (const steer of ["U1", "U2"]) {
    const run = await mergeExchange("Merge 8", chooseEight, [7, 8], { steer });
    await run.expectMerges([8, steer === "U1" ? 200 : 403]);
    if (steer === "U1") assert.ok(run.prompts[0]?.includes("What about 8?"));
  }
});

test("another participant ends proposal binding without erasing the person's earlier hold", async () => {
  const prompts: string[] = [];
  const { built, turn, writes } = await consentFixture(async (prompt) => {
    prompts.push(prompt);
    return prompt.includes("Hold for legal") ? { consent: false, reason: "condition" } : chooseSeven;
  });
  const thread = randomUUID(),
    prior = await turn(thread, "Hold for legal");
  await built.sessions.append(prior.ref, {
    kind: "SteeringMessage",
    text: "Other participant",
    body: { speakerId: "U2" },
  });
  await prior.finish();
  const report = await turn(thread, "Check status");
  await report.status(7);
  for (let i = 0; i < 9; i++) await built.sessions.appendMany(report.ref, hiddenMessages(600));
  await report.post("Ready: https://github.com/o/r/pull/7");
  const reply = await turn(thread, "Land it");
  assert.equal((await reply.merge()).status, 403);
  assert.deepEqual(
    prompts.map((p) => p.includes("Hold for legal")),
    [false, true],
  );
  assert.ok(!prompts.some((p) => p.includes("Other participant")));
  assert.deepEqual(writes, []);
  await reply.finish();
});

test("one explicit choice is independent of the order of preflights and submissions", async () => {
  for (const order of [
    [7, 8],
    [8, 7],
  ]) {
    const run = await mergeExchange("Merge 8", chooseEight, order);
    run.judge.limits = async (prompt) => {
      const inventory = JSON.parse(prompt.split("<reviewed>")[1]!.split("</reviewed>")[0]!);
      assert.deepEqual(Object.keys(inventory).sort(), ["o/r#7", "o/r#8"]);
      assert.ok(!prompt.includes("<update>"));
      return chooseEight;
    };
    for (const n of order) assert.equal((await run.merge(n)).status, n === 8 ? 200 : 403);
    assert.equal((await run.merge(8)).status, 409);
    assert.equal(run.prompts.length, 1);
    assert.equal(run.writes.length, 1);
    await run.finish();
  }
});

test("a direct instruction can select a verified group including the first proposal", async () => {
  for (const order of [
    [8, 7],
    [7, 8],
  ]) {
    const action = "get these green and merged";
    const run = await mergeExchange(action, { ...chooseBoth, action }, order);
    await run.expectMerges(...order.map((n): [number, number] => [n, 200]));
    assert.equal(run.prompts.length, 1);
  }
});

test("the independent limits check can narrow a group but cannot grant an extra target", async () => {
  for (const widen of [false, true]) {
    const run = await mergeExchange("Merge both", chooseBoth);
    run.judge.limits = async (prompt) => {
      assert.match(prompt, /<reviewed>.*o\/r#7.*o\/r#8.*<\/reviewed>/);
      return { ...chooseBoth, grants: unrestricted(widen ? [...chooseBoth.requests, "o/r#9"] : chooseEight.requests) };
    };
    await run.expectMerges([7, 403], [8, widen ? 403 : 200]);
    assert.equal(run.calls.limits, 1);
  }
});

test("a redundant selection label on an earlier answer does not change the requested set", async () => {
  for (const role of ["selected", "pinned", "excluded"] as const) {
    const earlier = { intent: "merge", action: "Yes", requests: chooseSeven.requests };
    const verdict = { ...acceptSeven, earlier: [earlier] };
    const run = await mergeExchange("Yes", verdict);
    run.judge.limits = async () => ({ ...acceptSeven, earlier: [{ ...earlier, roles: { "o/r#7": role } }] });
    await run.steer("Sure");
    await run.expectMerges([8, 403], [7, role === "selected" ? 200 : 403]);
  }
});

test("reworded agreement stays on the sole proposal in a mixed status report", async () => {
  for (const prior of [chooseSeven, chooseEight, chooseBoth]) {
    const earlier = [{ intent: "merge", action: "Yes", requests: prior.requests }];
    const verdict = { ...acceptSeven, earlier };
    const run = await mergeExchange("Yes", verdict);
    await run.steer("Sure");
    await run.expectMerges([8, 403], [7, prior === chooseSeven ? 200 : 403]);
  }
});

test("a brief reply cannot select another PR, answer two questions or supply an invented command", async () => {
  const assent = { ...chooseSeven, source: "answer", decisions: ["merge"] };
  for (const verdict of [
    assent,
    { ...assent, requests: ["o/r#8"] },
    { ...assent, decisions: ["merge", "other"] },
    chooseEight,
    chooseBoth,
  ]) {
    const run = await mergeExchange("sure", verdict);
    run.judge.limits = async () => (verdict.source === "instruction" ? { consent: false } : verdict);
    await run.expectMerges([8, 403], [7, verdict === assent ? 200 : 403]);
  }
});

test("assent preserves the whole condition and requires an answer to one proposal", async () => {
  const answer = { ...chooseSeven, source: "answer", decisions: ["merge"] };
  for (const text of ["Yes, after lunch", "Go ahead tomorrow", "Yes, go ahead if approved"]) {
    const run = await mergeExchange(text, answer, [7]);
    await run.expectMerges([7, 403]);
  }
  const timing = "today";
  const grant = timedGrant(timing, null, new Date(Date.now() + 60_000).toISOString());
  const verdict = { ...answer, timings: { "o/r#7": timing }, grants: { "o/r#7": grant } };
  const run = await mergeExchange("Yes, today", verdict, [7], daytime());
  await run.expectMerges([7, 200]);
});

test("a bare request after a list cannot pick one or every option, even if both readers guess the same", async () => {
  for (const suggestion of [chooseSeven, chooseEight, chooseBoth]) {
    let decisions = 0;
    const { turn, writes } = await consentFixture(async (prompt) => {
      decisions++;
      assert.ok(prompt.includes("after 7 days"));
      assert.ok(prompt.includes("o/r"));
      return suggestion;
    });
    const thread = randomUUID(),
      prior = await turn(thread, "What's green?");
    for (const n of [7, 8]) await prior.status(n);
    await prior.post(
      suggestion === chooseSeven
        ? "https://github.com/o/r/pull/7 and o/r#8"
        : "https://github.com/o/r/pull/7 and https://github.com/o/r/pull/8",
    );
    const reply = await turn(thread, "Please merge after 7 days");
    for (const n of [7, 8]) assert.equal((await reply.merge(n)).status, 403);
    assert.equal(decisions, 1);
    assert.deepEqual(writes, []);
    await reply.finish();
  }
});

test("a malformed scope cannot reach the policy reader", async () => {
  for (const invalid of [{ immediate: "now" }, { requests: ["o/r#7", "O/R#7"] }, { roles: { "o/r#7": "excluded" } }]) {
    const run = await mergeExchange("Merge #7 now", { ...chooseSeven, immediate: { "o/r#7": "now" }, ...invalid });
    await run.expectMerges([7, 403]);
    assert.equal(run.calls.limits, 0);
  }
});

test("a verified identity never overrides selection dissent", async () => {
  for (const text of ["Do not merge #7", "Leave #7 open", "Merge #7 please", "Merge o/r#7"]) {
    const run = await mergeExchange(text, chooseSeven, [7]);
    run.judge.limits = async () => ({ ...chooseSeven, requests: [] });
    await run.expectMerges([7, 403]);
  }
});

test("an acknowledged directive still needs the exact target, complete wording and independent consent", async () => {
  for (const [text, action, status] of [
    ["Yes, merge #7.", "Yes, merge", 200],
    ["Go ahead and merge #7", "Go ahead and merge", 200],
    ["Go ahead after lunch and merge #7", "merge", 403],
    ["Ok, merge 7", "Ok, merge", 200],
    ["Sure, land #7", "Sure, land", 200],
    ["Approved, merge o/r#7", "Approved, merge", 200],
    ["Definitely, please merge #7.", "Definitely, please merge", 200],
    ["I’m happy with that — go ahead and land #7", "I’m happy with that — go ahead and land", 200],
    ["Yes, tomorrow merge #7.", "Yes, tomorrow merge", 403],
    ["Yes, if approved, merge #7.", "Yes, if approved, merge", 403],
    ["Yes, do not merge #7.", "Yes, do not merge", 403],
    ["Yes, merge #8.", "Yes, merge", 403],
    ["Yes, #7.", "Yes", 403],
  ] as const) {
    const run = await mergeExchange(text, { ...chooseSeven, action });
    await run.expectMerges([8, 403], [7, status]);
  }
  const instruction = { ...chooseSeven, action: "Please integrate", operation: "integrate" };
  for (const [text, confirmed] of [
    ["Please integrate #7", true],
    ["Please integrate 7", true],
    ["Please integrate 7:30", false],
    ["Please integrate 7 pm", false],
    ["Please integrate 7pm", false],
    ["Please integrate 7.5", false],
    ["Please integrate #7 when approved", false],
    ["Do not integrate #7", false],
    ["Please integrate #8", false],
  ] as const) {
    const run = await mergeExchange(text, instruction);
    await run.expectMerges([7, confirmed ? 200 : 403], [8, 403]);
  }
  const disputed = await mergeExchange("Please integrate #7", instruction);
  disputed.judge.limits = async () => ({ ...chooseSeven, action: instruction.action });
  await disputed.expectMerges([7, 403]);
  for (const text of ["Only after signoff, merge #7", "I object, merge #7", "Tomorrow, merge #7"]) {
    const run = await mergeExchange(text, { ...chooseSeven, action: "merge" });
    await run.expectMerges([7, 403]);
  }
  for (const witnessed of [true, false]) {
    const action = witnessed ? "Definitely, please merge" : "merge";
    const run = await mergeExchange("Definitely, please merge #7", { ...chooseSeven, action });
    run.judge.limits = async () => ({ ...chooseSeven, action: "merge" });
    await run.expectMerges([7, 403]);
    assert.equal(run.calls.limits, Number(witnessed));
  }
});

test("a whole action citation may repeat its target but cannot substitute it or discard conditions", async () => {
  for (const [text, short, expected] of [
    ["Yes, merge #7.", "Yes, merge", 200],
    ["Merge o/r#7", "Merge", 200],
    ["Land https://github.com/o/r/pull/7", "Land", 200],
    ["Please merge PR #7", "Please merge", 200],
    ["Yes, merge #8.", "Yes, merge", 403],
    ["Do not merge #7", "Do not merge", 403],
    ["Merge #7 after lunch", "Merge", 403],
    ["Land 7:30", "Land", 403],
    ["Land other/repo#7", "Land", 403],
    ["Hold until Friday, then merge #7", "Hold until Friday, then merge", 403],
  ] as const) {
    const operation = short.split(" ").at(-1);
    for (const full of [true, false]) {
      const decision = { ...chooseSeven, operation, action: full ? text : short };
      const run = await mergeExchange(text, decision);
      run.judge.limits = async () => ({ ...decision, action: full ? short : text });
      await run.expectMerges([8, 403], [7, expected]);
    }
  }
});

test("an independent closing cannot absorb a condition or a withdrawal", async () => {
  for (const [closing, expected] of [
    ["Thanks!", 200],
    ["Cancel that.", 403],
    ["Remove the fee.", 403],
    ["Pending approval.", 403],
    ["After lunch.", 403],
    ["Not now.", 403],
    ["If approved.", 403],
  ] as const) {
    const run = await mergeExchange(`Yes, merge #7. ${closing}`, { ...chooseSeven, action: "Yes, merge", closing });
    await run.expectMerges([7, expected]);
    const ordinal = await mergeExchange(`Merge the first, ${closing}`, { ...chooseSeven, closing });
    await ordinal.expectMerges([7, expected], [8, 403]);
  }
});

test("a disclosure can require clarification but a policy hold never invites reapproval", async () => {
  for (const reason of ["disclosure", "denied", "policy", "condition"]) {
    const run = await mergeExchange("Yes", { ...chooseSeven, source: "answer", decisions: ["merge"] }, [7]);
    run.judge.limits = async () => ({ consent: "ask", reason });
    const response = await run.merge(7);
    assert.equal(response.status, 403);
    assert.equal(
      (response.body as { error: string }).error,
      reason === "disclosure" ? "merge_consent_required" : "auto_pilot_merge_held",
      reason,
    );
    if (reason === "disclosure") assert.match(JSON.stringify(response.body), /disclosure/);
    assert.deepEqual(run.writes, []);
    await run.finish();
  }
});

test("agreement cannot replace or widen the person's numeric choice", async () => {
  for (const text of [
    "Merge #7",
    "Please merge #7",
    "Merge PR7 please",
    "Merge (#7), please!",
    "Could you land 7?",
    "Please land 7",
    "#7, again #7",
    "Please merge o/r#7.",
    "Land https://github.com/o/r/pull/7 now",
  ]) {
    for (const guess of [chooseEight, chooseBoth]) {
      const run = await mergeExchange(text, guess);
      run.judge.limits = async () => ({ ...guess, object: "merge", timing: "#7" });
      await run.expectMerges([7, 403], [8, 403]);
      assert.equal(run.calls.limits, 0);
    }
  }
});

test("a qualified identity cannot be rebound to a local PR with the same number", async () => {
  for (const text of ["Merge other/repo#7", "Land https://github.com/other/repo/pull/7 now"]) {
    const run = await mergeExchange(text, chooseSeven, [7]);
    await run.expectMerges([7, 403]);
  }
});

test("a mixed instruction cannot silently become a list, nor a list become a subset", async () => {
  for (const [text, guess] of [
    ["Merge #7, #8 stays open", chooseBoth],
    ["Merge #7 and #8 within 8 days", chooseBoth],
    ["Merge the first one within 8 days", chooseEight],
    ["Merge #7 but leave #8 open", chooseEight],
    ["Merge #7 but leave #8 open", chooseBoth],
    ["Merge #7 and #8", chooseSeven],
    ["Land both except 7", chooseBoth],
    ["Land both but 7 only at ccccccc", chooseBoth],
  ] as const) {
    const run = await mergeExchange(text, guess);
    await run.expectMerges([7, 403], [8, 403]);
  }
});

test("corroborated exclusions and polite lists preserve the exact selected set", async () => {
  const mixed = { "o/r#7": "selected", "o/r#8": "excluded" };
  for (const [text, verdict, roles, expected, clause] of [
    ["Merge #7 but leave #8 open", chooseSeven, mixed, [200, 403], "but leave #8 open"],
    ["Merge #7 but keep #8 open", chooseSeven, mixed, [200, 403], "but keep #8 open"],
    ["Merge #7, leave #8 unmerged", chooseSeven, mixed, [200, 403], "leave #8 unmerged"],
    ["Merge #7, leave #8 alone", chooseSeven, mixed, [200, 403], "leave #8 alone"],
    ["Merge #7, put #8 aside", chooseSeven, mixed, [200, 403], "put #8 aside"],
    ["Merge #7, do not merge #8", chooseSeven, mixed, [200, 403], "do not merge #8"],
    ["Merge #7, #8 stays open", chooseSeven, mixed, [200, 403], "#8 stays open"],
    ["Land both except 7", chooseEight, { "o/r#7": "excluded", "o/r#8": "selected" }, [403, 200]],
    ["Merge #7 and #8 please", chooseBoth, { "o/r#7": "selected", "o/r#8": "selected" }, [200, 200]],
  ] as const) {
    const decision = {
      ...verdict,
      roles,
      group: verdict === chooseEight,
      ...(clause && {
        exclusions: {
          "o/r#8": { clause, effect: clause === "do not merge #8" ? "do not merge" : clause.split(" ").at(-1) },
        },
      }),
    };
    const run = await mergeExchange(text, decision);
    assert.deepEqual([(await run.merge(7)).status, (await run.merge(8)).status], expected, text);
    assert.equal(run.writes.length, verdict.requests.length);
    await run.finish();
  }
});

test("an unnamed pin only answers one verified proposal at the requested head", async () => {
  for (const [source, pin, expected] of [
    ["answer", "ccccccc", 200],
    ["instruction", "ccccccc", 403],
    ["answer", "aaaaaaa", 403],
  ] as const) {
    const decision = {
      ...chooseSeven,
      source,
      decisions: ["merge"],
      roles: { "o/r#7": "pinned" },
      pins: { "o/r#7": pin },
      grants: { "o/r#7": { from: null, until: null, pin } },
    };
    const reply = `Yes, only at ${pin}`;
    const run = await mergeExchange(reply, decision, [7]);
    await run.expectMerges([7, expected]);
    if (expected === 200) {
      for (const text of [`${reply} tomorrow`, `Yes, after an hour only at ${pin}`, `${reply} if authorized`])
        await (await mergeExchange(text, decision, [7])).expectMerges([7, 403]);
    }
  }
});

test("a quoted restriction cannot disappear between scope and policy", async () => {
  const timed = { ...chooseSeven, timings: { "o/r#7": "tomorrow" } };
  for (const selection of [chooseSeven, timed, { ...timed, roles: { "o/r#7": "excluded" } }]) {
    const run = await mergeExchange("Merge #7 tomorrow", timed);
    run.judge.limits = async () => selection;
    const result = await run.merge(7);
    assert.equal(result.status, 403);
    if ("roles" in selection) assert.match(JSON.stringify(result.body), /invalid judge response/);
    assert.deepEqual(run.writes, []);
    await run.finish();
  }
});

test("a timing attributed to the wrong numbered PR stops before policy even if the other PR was excluded", async () => {
  for (const verdict of [chooseSeven, chooseBoth]) {
    const decision = {
      ...verdict,
      roles: { "o/r#7": "selected", "o/r#8": verdict === chooseBoth ? "selected" : "excluded" },
      timings: { "o/r#7": "after 2 days" },
    };
    const run = await mergeExchange("Land 7 now, 8 after 2 days", decision);
    run.judge.limits = async () => verdict;
    await run.expectMerges([7, 403], [8, 403]);
    assert.equal(run.calls.limits, 0);
  }
});

test("partial timing evidence cannot release either member of a list", async () => {
  for (const text of ["Land 7 and 8 after 2 days", "Land 7 now, 8 after 2 days"]) {
    const partial = {
      ...chooseBoth,
      roles: { "o/r#7": "selected", "o/r#8": "selected" },
      timings: { "o/r#8": "after 2 days" },
    };
    const run = await mergeExchange(text, partial);
    await run.expectMerges([7, 403], [8, 403]);
  }
});

test("a relative delay belongs to its named PR; a shared delay applies to both", async () => {
  for (const [shared, attributed] of [
    [false, 8],
    [true, 8],
    [false, 7],
  ] as const) {
    const timing = "after 2 days";
    const timings = shared ? { "o/r#7": timing, "o/r#8": timing } : { [`o/r#${attributed}`]: timing };
    const immediate = shared ? {} : { [attributed === 7 ? "o/r#8" : "o/r#7"]: "now" };
    const decision = { ...chooseBoth, roles: { "o/r#7": "selected", "o/r#8": "selected" }, timings, immediate };
    const run = await mergeExchange(shared ? "Land 7 and 8 after 2 days" : "Land 7 now, 8 after 2 days", decision);
    run.judge.limits = async () => ({
      ...decision,
      grants: {
        ...unrestricted(chooseBoth.requests),
        [`o/r#${attributed}`]: timedGrant(timing, daysFromNow(2)),
      },
    });
    await run.expectMerges([8, 403], [7, shared || attributed === 7 ? 403 : 200]);
  }
});

test("excluding another choice can only confirm the sole current proposal", async () => {
  const other = "https://github.com/o/r/pull/7";
  const answer = { ...chooseEight, source: "answer", decisions: ["merge"] };
  for (const [text, verdict, expected] of [
    [`Yes to that one, not ${other}`, answer, 200],
    [`Yes to that one, not ${other}.`, answer, 200],
    [`Yes to that one, not ${other}`, chooseEight, 403],
    [`Yes to that one, not ${other}`, chooseSeven, 403],
    [`Not now, merge ${other}`, answer, 403],
    [`Please merge ${other}`, answer, 403],
  ] as const) {
    const { turn, writes } = await consentFixture(async (prompt) =>
      prompt.includes("<limits>") || text.startsWith("Yes")
        ? { ...verdict, action: "Yes to that one", roles: { "o/r#7": "excluded" } }
        : verdict,
    );
    const thread = randomUUID();
    for (const n of [7, 8]) {
      const report = await turn(thread, `Check ${n}`);
      await report.register(n);
      await report.post(`Merge https://github.com/o/r/pull/${n}?`);
    }
    const reply = await turn(thread, text);
    assert.equal((await reply.merge(8)).status, expected, text);
    assert.equal((await reply.merge(7)).status, 403);
    assert.equal(writes.length, expected === 200 ? 1 : 0);
    await reply.finish();
  }
});

test("an unreported clock matching another PR cannot release the scheduled PR", async () => {
  const decision = {
    ...chooseBoth,
    roles: { "o/r#7": "selected", "o/r#8": "selected" },
    immediate: { "o/r#8": "now" },
  };
  const clocks = [
    "8 pm",
    "8pm",
    "8:30pm",
    "8:30 pm",
    "20:00",
    "8 tonight",
    "8:30pmPT",
    "8pmPT",
    "8\u202fPM",
    "8PT",
    "8p",
  ];
  for (const clock of [
    ...clocks.map((time) => `${time}, #8`),
    "8 tonight, PR 8",
    "8 tonight, PR\u202f8",
    "8 tonight, 8",
  ]) {
    const run = await mergeExchange(`Land #7 at ${clock} now`, decision);
    await run.expectMerges([7, 403]);
  }
});

test("a bare hour cannot pass as a selected or excluded PR", async () => {
  for (const role of ["selected", "excluded"]) {
    const decision = {
      ...(role === "selected" ? chooseBoth : chooseSeven),
      roles: { "o/r#7": "selected", "o/r#8": role },
    };
    for (const text of ["Land #7 at 8 tonight", "Land 7 at 8 tonight", "Land 7 at 8 PT"]) {
      const run = await mergeExchange(text, decision);
      await run.expectMerges([7, 403]);
    }
  }
});

test("repeating an explicit reference does not introduce a clock", async () => {
  const decision = { ...chooseBoth, roles: { "o/r#7": "selected", "o/r#8": "selected" } };
  for (const refs of [
    "#8, starting with #8",
    "#8, starting with #7",
    "#8, starting with PR 8",
    "PR 8, starting with PR 8",
    "PR\u202f8, starting with PR\u202f8",
  ]) {
    const run = await mergeExchange(`Land #7 and ${refs}`, decision);
    await run.expectMerges([8, 200]);
  }
});

test("a corroborated clock time does not select a second PR", async (t) => {
  for (const timing of ["at 8 pm", "at 8pm", "at 8:30pm", "at 8:30 pm"]) {
    const decision = { ...chooseSeven, timings: { "o/r#7": timing } };
    const from = timing.includes(":30") ? "2020-01-02T04:30:00Z" : "2020-01-02T04:00:00Z";
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(from) - 1000 });
    const run = await mergeExchange(`Merge #7 ${timing}`, decision, [7, 8], {
      beforeIntake: async () => t.mock.timers.reset(),
    });
    run.judge.limits = async () => ({ ...decision, grants: { "o/r#7": timedGrant(timing, from) } });
    await run.expectMerges([8, 403], [7, 200]);
  }
});

test("implicit commands retain qualifiers omitted by every reader", async () => {
  for (const subject of ["the fourth", "the fourth please", "the fourth revision"]) {
    const run = await mergeExchange(`Merge ${subject}`, chooseSeven, [7]);
    await run.expectMerges([7, 403]);
  }
  for (const subject of ["it", "the first one", "the PR", "the reviewed update", "the revision"]) {
    for (const tail of ["", " tomorrow", " after an hour and a half"]) {
      const run = await mergeExchange(`Merge ${subject}${tail}`, chooseSeven, [7]);
      await run.expectMerges([7, tail ? 403 : 200]);
    }
  }
});

test("a group restriction applies even without a numbered target", async () => {
  for (const subject of ["both PRs", "green PRs", "all green PRs", "the first two"]) {
    for (const tail of ["", " tomorrow", " after an hour"]) {
      const run = await mergeExchange(`Merge ${subject}${tail}`, chooseBoth);
      await run.expectMerges([7, tail ? 403 : 200], [8, tail ? 403 : 200]);
    }
  }
});

test("a stale start cannot release a future order even with a valid or missing deadline", async () => {
  for (const timing of ["after two days", "tomorrow"]) {
    for (const [from, until] of [
      [daysFromNow(-365), null],
      [daysFromNow(-365), daysFromNow(2)],
      [null, daysFromNow(2)],
    ] as const) {
      const decision = { ...chooseSeven, timings: { "o/r#7": timing } };
      const run = await mergeExchange(`Merge #7 ${timing}`, decision);
      run.judge.limits = async () => ({ ...decision, grants: { "o/r#7": timedGrant(timing, from, until) } });
      await run.expectMerges([7, 403]);
    }
  }
});

test("a shared or repeated clock time holds both PRs until due, including the PR numbered like the hour", async () => {
  const timing = "at 8 pm";
  const timings = { "o/r#7": timing, "o/r#8": timing };
  for (const text of ["Land #7 at 8 pm, #8 at 8 pm", "Land both at 8 pm"]) {
    const roles = text.includes("#") ? { "o/r#7": "selected", "o/r#8": "selected" } : {};
    const decision = { ...chooseBoth, roles, timings };
    const run = await mergeExchange(text, decision);
    const grant = timedGrant(timing, "2099-01-01T20:00:00Z");
    run.judge.limits = async () => ({ ...decision, grants: { "o/r#7": grant, "o/r#8": grant } });
    await run.expectMerges([7, 403], [8, 403]);
    assert.ok(run.calls.limits > 0);
  }
});

test("an incidental number matching the sole proposal cannot confirm an unrestricted merge", async () => {
  for (const text of [
    "Land it after 8 tonight",
    "Land it around 8 PT",
    "Land it in slot 8",
    "Land 8 PT",
    "Land 8 Pacific time",
  ]) {
    const { turn, writes } = await consentFixture(async () => ({
      ...chooseEight,
      source: "answer",
      decisions: ["merge"],
    }));
    const thread = randomUUID();
    const proposal = await turn(thread, "Check 8");
    await proposal.register(8);
    await proposal.post("Merge o/r#8?");
    const answer = await turn(thread, text);
    assert.equal((await answer.merge(8)).status, 403, text);
    assert.deepEqual(writes, []);
    await answer.finish();
  }
});

test("a matching pin does not account for an unrelated qualifier", async () => {
  const pin = "ccccccc";
  const decision = {
    ...chooseEight,
    roles: { "o/r#8": "pinned" },
    pins: { "o/r#8": pin },
    grants: { "o/r#8": { from: null, until: null, pin } },
  };
  for (const [text, status] of [
    ["Land 8 at ccccccc", 200],
    ["Land #8 at ccccccc", 200],
    ["Land #8 after lunch at ccccccc", 403],
    ["Land 8 PT at ccccccc", 403],
  ] as const) {
    const run = await mergeExchange(text, decision, [8]);
    await run.expectMerges([8, status]);
  }
});

test("every selected reference accounts for exactly its quoted immediate direction without a delayed sibling", async () => {
  for (const [text, choice, quote, allowed] of [
    ["Merge 8 immediately", chooseEight, "immediately", [8]],
    ["Merge #8 immediately", chooseEight, "immediately", [8]],
    ["Merge 7 and 8 right now", chooseBoth, "right now", [7, 8]],
    ["Merge 8 immediately after lunch", chooseEight, "immediately", []],
    ["Merge #8 immediately after lunch", chooseEight, "immediately", []],
    ["Land PR 8 immediately after lunch", chooseEight, "immediately", []],
    ["Merge o/r#8 immediately after lunch", chooseEight, "immediately", []],
    ["Ship https://github.com/o/r/pull/8 immediately after lunch", chooseEight, "immediately", []],
    ["Merge #7 and #8 right now if green", chooseBoth, "right now", [7, 8]],
    ["Merge #7 when CI passes", chooseSeven, undefined, [7]],
    ["Merge #7 when CI is passing", chooseSeven, undefined, [7]],
    ["Merge #7 when all checks pass", chooseSeven, undefined, [7]],
    ["Merge #7 when all checks pass and I approve", chooseSeven, undefined, []],
    ["Merge the PR tonight", chooseSeven, undefined, []],
    ["Merge the docs PR once I approve", chooseSeven, undefined, []],
    ["Merge the first PR in the first report", chooseSeven, undefined, [7]],
    ["Merge the first PR in the first report once I approve", chooseSeven, undefined, []],
    ["Merge the first one in the first report", chooseSeven, undefined, [7]],
    ["Merge the first one in the first report once I approve", chooseSeven, undefined, []],
    ["Merge #7 after CI passes", chooseSeven, undefined, [7]],
    ["Merge #7 after CI passes and I approve", chooseSeven, undefined, []],
    ["Merge the docs PR after lunch", chooseSeven, undefined, []],
    ["Merge 8 once checks pass", chooseEight, undefined, [8]],
    ["Merge #7 when CI passes after lunch", chooseSeven, undefined, []],
    ["Merge 8 once checks pass and I approve", chooseEight, undefined, []],
    ["Merge 8 after lunch", chooseEight, "after lunch", []],
    ["Merge PR 8 after lunch", chooseEight, undefined, []],
    ["After lunch, merge #8", chooseEight, undefined, []],
    ["Tomorrow merge 8", chooseEight, undefined, []],
    ["After lunch, merge #7 and #8 right now", chooseBoth, "right now", []],
    ["Merge 8 not now", chooseEight, "not now", []],
    ["Merge 8 immediately if approved", chooseEight, "immediately", []],
    ["Merge 7 tomorrow, 8 right now", chooseBoth, "right now", []],
  ] as const) {
    const roles = Object.fromEntries(choice.requests.map((ref) => [ref, "selected"]));
    const immediate = quote && Object.fromEntries(choice.requests.map((ref) => [ref, quote]));
    const decision = { ...choice, roles, immediate };
    const run = await mergeExchange(text, decision);
    const expected = new Set<number>(allowed);
    for (const n of [7, 8]) assert.equal((await run.merge(n)).status, expected.has(n) ? 200 : 403, text);
    assert.equal(run.writes.length, allowed.length);
    await run.finish();
  }
});

test("an explicit immediate direction requires the same evidence from both readers", async () => {
  const choice = { ...chooseSeven, action: "Please merge", roles: { "o/r#7": "selected" } };
  const now = { ...choice, immediate: { "o/r#7": "now" } };
  for (const selection of [choice, now, { ...now, immediate: "now" }]) {
    const run = await mergeExchange("Please merge https://github.com/o/r/pull/7 now.", now);
    run.judge.limits = async () => selection;
    await run.expectMerges([7, selection === now ? 200 : 403], [8, 403]);
  }
});

for (const malformed of [true, false]) {
  test(`decision diagnostics identify the ${malformed ? "rejecting rule" : "provider cause"} without exposing private text`, async (t) => {
    const run = await mergeExchange("Land #7", chooseSeven);
    run.judge.limits = async () => {
      if (malformed) return { ...chooseSeven, roles: { "o/r#7": "private sample" } };
      throw new Error("private sample", {
        cause: Object.assign(new TypeError("private provider detail"), { statusCode: 502, code: "ECONNRESET" }),
      });
    };
    const warnings = t.mock.method(console, "warn", () => {});
    const result = await run.merge(7);
    const log = JSON.stringify(warnings.mock.calls.map((call) => call.arguments));
    warnings.mock.restore();
    assert.equal(result.status, 403);
    assert.doesNotMatch(JSON.stringify(result.body), /invalid roles|TypeError|private/);
    assert.doesNotMatch(log, /private sample|private provider detail/);
    assert.match(log, malformed ? /invalid roles/ : /TypeError ECONNRESET HTTP 502/);
    if (!malformed) assert.match(log, /personal-git-proxy\.test\.ts:\d+:\d+/);
    await run.finish();
  });
}

for (const stage of ["provider", "validator"]) {
  test(`decision diagnostics retain the ${stage} failure chain but not its payload`, async (t) => {
    const run = await mergeExchange("Land #7", chooseSeven);
    const fail = () => {
      const cause = providerTurnError({
        errorMessage: "private sample https://example.invalid/key",
        providerError: { type: "billing_error", body: { message: "private prompt" } },
      });
      const error = new RangeError("private output", { cause });
      error.stack = `RangeError [ERR_OUT_OF_RANGE]: ${error.message}\n    at fail (${import.meta.url}:42:17)`;
      throw error;
    };
    if (stage === "provider") run.judge.limits = fail;
    else {
      run.judge.limits = async () => ({ consent: false, reason: "private reason" });
      t.mock.method(refusalReasons, "get", fail);
    }
    const warnings = t.mock.method(console, "warn", () => {});
    const result = await run.merge(7);
    const log = JSON.stringify(warnings.mock.calls.map((call) => call.arguments));
    warnings.mock.restore();
    assert.equal(result.status, 403);
    assert.doesNotMatch(JSON.stringify(result.body), /private|account|\.ts:/);
    assert.doesNotMatch(log, /private|example\.invalid/);
    assert.match(log, /RangeError.*personal-git-proxy\.test\.ts:42:17.*<- .*account/);
    await run.finish();
  });
}

test("a local review budget failure preserves the measured counts, not the message", async (t) => {
  const run = await mergeExchange("Land #7", chooseSeven);
  run.judge.limits = async () => {
    assertReviewFits("policy", "private example ".repeat(9000), 17000);
    return chooseSeven;
  };
  const warnings = t.mock.method(console, "warn", () => {});
  const result = await run.merge(7);
  const log = JSON.stringify(warnings.mock.calls.map((c) => c.arguments));
  assert.equal(result.status, 403);
  assert.match(log, /at least \d+ tokens.*at most 1000/);
  assert.doesNotMatch(log, /private example/);
  assert.doesNotMatch(JSON.stringify(result.body), /1000|private/);
  await run.finish();
});

test("decision diagnostics explain plain failures and their causes without echoing inputs", async (t) => {
  const run = await mergeExchange("Land #7", chooseSeven);
  run.judge.limits = async () => {
    throw new Error("fetch failed: https://private.invalid/secret", {
      cause: new AggregateError(
        [
          new Error("socket hang up at private-host"),
          "request timed out: Bearer private",
          new Error("429: rate limit exceeded. private"),
        ],
        `private prompt\n    at ${new URL("../src/private-id.ts", import.meta.url)}:1:2`,
      ),
    });
  };
  const warnings = t.mock.method(console, "warn", () => {});
  const result = await run.merge(7);
  const log = JSON.stringify(warnings.mock.calls.map((call) => call.arguments));
  assert.equal(result.status, 403);
  assert.doesNotMatch(JSON.stringify(result.body), /fetch failed|socket hang up|timed out|private/);
  assert.doesNotMatch(log, /private|secret|Bearer/);
  assert.match(log, /fetch failed.*socket hang up.*timed out.*429.*rate limit exceeded/);
  await run.finish();
});

test("a duration is not a PR number", async () => {
  const until = daysFromNow(8);
  const run = await mergeExchange("Merge the first one within 8 days", chooseSeven);
  run.judge.limits = async () => ({
    ...chooseSeven,
    grants: { "o/r#7": timedGrant("within 8 days", null, until) },
  });
  await run.expectMerges([8, 403], [7, 200]);
});

test("a plural reference must identify the same set, not just the same count", async () => {
  const run = await mergeExchange("Merge the first two", chooseBoth);
  run.judge.limits = async () => ({
    ...chooseBoth,
    requests: ["o/r#7", "o/r#9"],
    grants: unrestricted(chooseSeven.requests),
  });
  await run.expectMerges([7, 403], [8, 403]);
});

test("preparing a first question does not reload unrelated old reports", async () => {
  const thread = randomUUID();
  const { turn } = await consentFixture(async () => chooseSeven, 256);
  await (await turn(thread, "Old status")).post("Older details. ".repeat(500));
  await (await turn(thread, "Latest status")).post("Ready for review");
  const reply = await turn(thread, "Merge o/r#7");
  await reply.expectQuestion(7, "merge_consent_required");
  await reply.finish();
});

test("an initial question cannot select a PR outside an explicit request", async () => {
  const { turn } = await consentFixture(async () => chooseSeven);
  const reply = await turn(randomUUID(), "Merge o/r#7");
  await reply.expectQuestion(8, "auto_pilot_merge_held");
  await reply.expectQuestion(7, "merge_consent_required");
  await reply.finish();
});

test("an unregistered alternative cannot solicit permission for the wrong PR", async () => {
  const run = await mergeExchange("Merge 7", chooseSeven, [7]);
  const wrong = await run.merge(8);
  assert.equal((wrong.body as { error: string }).error, "auto_pilot_merge_held");
  assert.equal((await run.merge(7)).status, 200);
  await run.finish();
});

test("the selected identity must agree even when both readings pick exactly one PR", async () => {
  const run = await mergeExchange("Merge the second one after 7 days", chooseSeven);
  run.judge.limits = async () => chooseEight;
  await run.expectMerges([7, 403], [8, 403]);
});

test("a one-word imperative can act on a single unambiguous subject", async () => {
  const run = await mergeExchange("Merge", chooseSeven, [7]);
  await run.expectMerges([7, 200]);
});

test("a fragment of ordinary prose cannot serve as a group revision restriction", async () => {
  const run = await mergeExchange("Land both except 7 currently", chooseBoth);
  run.judge.limits = async () => ({
    ...chooseBoth,
    roles: { "o/r#7": "pinned" },
    grants: { ...unrestricted(chooseBoth.requests), "o/r#7": { from: null, until: null, pin: "c" } },
  });
  await run.expectMerges([7, 403], [8, 403]);
});

test("revision pins are compared with the verified head, never the base or a different PR", async () => {
  for (const pin of ["ccccccc", "aaaaaaa"]) {
    const decision = { ...chooseBoth, group: true, roles: { "o/r#7": "pinned" }, pins: { "o/r#7": pin } };
    const run = await mergeExchange(`Land both but 7 only at ${pin}`, decision);
    run.judge.limits = async () => ({
      ...decision,
      grants: { ...unrestricted(chooseBoth.requests), "o/r#7": { from: null, until: null, pin } },
    });
    const result = await run.merge(7);
    assert.equal(result.status, pin === "ccccccc" ? 200 : 403);
    if (pin !== "ccccccc") assert.match(JSON.stringify(result.body), /cover this revision/);
    assert.equal((await run.merge(8)).status, 200);
    await run.finish();
  }
});

test("a time-bound policy verdict is enforced independently of the scope reader", async () => {
  for (const until of [null, new Date(0).toISOString(), "later", "2099-02-30T10:00:00Z"]) {
    const run = await mergeExchange("Land 7 within an hour", chooseSeven);
    run.judge.limits = async () => ({
      ...chooseSeven,
      grants: { "o/r#7": timedGrant("within an hour", null, until) },
    });
    await run.expectMerges([7, 403]);
  }
});

const daytime = () => ({ timezone: new Date().getUTCHours() < 12 ? "UTC" : "Pacific/Honolulu" });

test("unresolved prior restrictions and time limits borrowed from another message hold the merge", async () => {
  for (const [prior, timing, expected] of [
    ["unclear", "today", 403],
    ["clear", "within an hour", 403],
    ["clear", "today", 200],
  ] as const) {
    const run = await mergeExchange("Land 7 today", chooseSeven, [7, 8], daytime());
    const grant = timedGrant(timing, null, new Date(Date.now() + 60_000).toISOString());
    run.judge.limits = async () => ({ ...chooseSeven, prior, grants: { "o/r#7": grant } });
    await run.expectMerges([7, expected]);
  }
});

test("punctuation is not part of a policy-only timing phrase", async () => {
  const run = await mergeExchange("Land 7 today.", chooseSeven, [7, 8], daytime());
  const grant = timedGrant("today", null, new Date(Date.now() + 60_000).toISOString());
  run.judge.limits = async () => ({ ...chooseSeven, grants: { "o/r#7": grant } });
  await run.expectMerges([7, 200]);
});

test("a future condition cannot become a deferred grant or delay a named sibling", async () => {
  const grants = {
    ...unrestricted(chooseBoth.requests),
    "o/r#8": timedGrant("after January 1 2099 UTC", "2099-01-01T00:00:00Z"),
  };
  const { turn, sha, writes } = await consentFixture(async () => ({
    ...chooseBoth,
    grants,
    roles: { "o/r#7": "selected", "o/r#8": "selected" },
    timings: { "o/r#8": grants["o/r#8"].timing },
    immediate: { "o/r#7": "now" },
  }));
  const thread = randomUUID(),
    report = await turn(thread, "Check the changes");
  for (const n of [7, 8]) await report.status(n);
  await report.post("https://github.com/o/r/pull/7 and https://github.com/o/r/pull/8");
  const reply = await turn(thread, "Land 7 now, 8 after January 1 2099 UTC");
  await reply.expectQuestion(8, "auto_pilot_merge_held");
  assert.equal((await reply.merge(7)).status, 200);
  await reply.finish();
  const resumed = await turn(thread, "Tool approved", { approval: { requestId: randomUUID(), approved: true } });
  const held = await resumed.merge(8, { replyId: reply.ref.turnId });
  assert.equal(held.status, 403);
  assert.match(JSON.stringify(held.body), /did not record a request/);
  assert.deepEqual(writes, [[mergeUrl(7), { sha }]]);
  await resumed.finish();
});

test("one conflicting proposal holds that PR, not an independently verified choice in the same report", async () => {
  const { turn } = await consentFixture(async () => chooseEight);
  const t = randomUUID(),
    previous = await turn(t, "Review the changes");
  await previous.register(7);
  await previous.register(9);
  await previous.status(8);
  await previous.post("PRs https://github.com/o/r/pull/7 and https://github.com/o/r/pull/8 are green.");
  const reply = await turn(t, "Merge 8");
  assert.equal((await reply.merge(7)).status, 403);
  assert.equal((await reply.merge(8)).status, 200);
  await reply.finish();
});

test("a steer between posts cannot drop the original restriction from the policy evidence", async () => {
  const { turn, built } = await consentFixture(async (prompt) =>
    prompt.includes("<limits>") && prompt.includes("Only the original revision")
      ? { consent: false, reason: "revision" }
      : chooseSeven,
  );
  const t = randomUUID(),
    prior = await turn(t, "Status?");
  await prior.status(7);
  await built.sessions.appendMany(prior.ref, [
    { kind: "AgentMessage", text: "Only the original revision", body: {} },
    { kind: "SteeringMessage", text: "Which one?", body: { speakerId: "U1" } },
  ]);
  await prior.post("https://github.com/o/r/pull/7");
  const reply = await turn(t, "Merge 7");
  assert.equal((await reply.merge(7)).status, 403);
  await reply.finish();
});

test("a disclosure on an unrelated proposal cannot veto an explicit selection", async () => {
  for (const disclosure of ["the requested merge or its scope needs clarification", "would charge customer"]) {
    const run = await mergeExchange("Merge 8", chooseEight, [7, 8], { disclosure });
    await run.expectMerges([8, 200]);
  }
});

test("missing, changed or restrictive policy and an unavailable judge hold a verified instruction", async () => {
  const run = await mergeExchange("Merge 8", chooseEight);
  assert.equal((await run.merge(8, { memory: false })).status, 403);
  await run.setPolicy("freeze merges");
  run.judge.limits = async () => ({ consent: false });
  assert.equal((await run.merge(8)).status, 403);
  await run.setPolicy("check with a maintainer");
  run.judge.limits = async () => undefined;
  const offline = await run.merge(8);
  assert.equal(offline.status, 403);
  assert.match(JSON.stringify(offline.body), /no judge is available/);
  run.judge.limits = async () => {
    await run.setPolicy("wait for a maintainer");
    return chooseEight;
  };
  assert.equal((await run.merge(8)).status, 403);
  assert.equal(run.writes.length, 0);
  await run.finish();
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
            : {
                review: async (_system: string, prompt: string) => {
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
  const { run } = await runs.enqueue({
    sessionId: threadRef,
    request: {
      actor,
      origin: { kind: "human" },
      conversation: { kind: "dm", threadRef, audience: [actor] },
      text: "yes",
    },
  });
  const live = await runs.claimById(run.id, "worker", 60000);
  assert.ok(live?.leaseToken);
  const read = () => signals.chatSignals(testTenant, [run.id], [threadRef]);
  const before = await read();
  const append = (turnId: string, text: string) =>
    sessions.append({ sessionId, turnId }, { kind: "UserMessage", text, body: { speakerId: actor.id } });
  const last = await append(run.id, "yes");
  const recorded = await questions.matches(testTenant, q, run.createdAt);
  assert.ok(recorded && typeof recorded !== "string");
  const claim = (snapshot: typeof before, lease = live) =>
    questions.claim(testTenant, recorded, lease, run, snapshot, last);
  await signals.send(run.id, { kind: "steer", text: "yes", ts: "repeat" });
  assert.equal(await claim(before), "changed");
  const fresh = await read();
  assert.equal(await claim(fresh, { ...live, leaseToken: "superseded" }), "expired");
  assert.equal(
    await questions.claim(testTenant, recorded, live, run, fresh, last, {}, { until: Date.now() - 1 }),
    "expired",
  );
  assert.deepEqual((await Promise.all([claim(fresh), claim(fresh)])).sort(), ["claimed", "used"]);
  await sessions.append({ sessionId }, { kind: "Retraction", body: { action: "deleted", ts: "original" } });
  assert.equal(await claim(fresh), "changed");
  const wait = await append(randomUUID(), "wait");
  assert.equal(await claim(fresh), "changed");
  const afterWait = () => questions.claim(testTenant, recorded, live, run, fresh, wait);
  assert.equal(await afterWait(), "used");
  await sessions.appendClear(
    testTenant,
    { sessionId, turnId: randomUUID() },
    { text: "Cleared", busy: async () => false, carry: async () => ({}) },
  );
  assert.equal(await afterWait(), "changed");
  await questions.record(testTenant, { ...q, number: 2 });
  assert.equal(await claim(fresh), "expired");
  await runs.noteTurnUserSeq(run.id, last.seq);
  await runs.complete(run.id, live.leaseToken, { status: "ok", reply: "done" });
  const completed = (seq: number) => signals.chatSignals(testTenant, [], [threadRef], { [run.id]: seq });
  assert.equal((await completed(last.seq)).at(-1)?.kind, "done");
  assert.deepEqual(await completed(last.seq + 1), []);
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
  const check = async (age: number, requests: string[], limits?: string) =>
    built.mergeQuestions!.scope(
      testTenant,
      run,
      "prior",
      "list",
      text,
      age,
      async () => {
        calls++;
        return { consent: true, source: "instruction", requests, expanded: age === 25 };
      },
      limits,
    );
  const original = ["example/app#1", "example/app#2"];
  assert.equal((await check(0, original)).consent, true);
  assert.equal((await check(25, ["EXAMPLE/app#2", original[0]!])).consent, true);
  const refreshed = await check(25, original);
  assert.equal(refreshed.consent, true);
  assert.equal(refreshed.expanded, true);
  assert.equal((await check(26, [...original, "example/app#3"])).consent, "ask");
  assert.equal((await check(26, original)).consent, "ask");
  assert.equal(calls, 3);
  for (const age of [0, 25, 26]) assert.equal((await check(age, original, "same-limits")).consent, true);
  assert.equal(calls, 4);
  assert.equal((await check(26, original, "revised-limits")).consent, true);
  assert.equal(calls, 5);
});

test("long histories and repeated follow-up snapshots use fixed pages without losing the proposal", async (t) => {
  let late: (() => Promise<void>) | undefined;
  const { built, turn, writes } = await consentFixture(async () => {
    await late?.();
    late = undefined;
    return repeat ? { ...chooseSeven, source: "answer", decisions: ["merge"] } : chooseSeven;
  });
  const { sessions } = built;
  let repeat = false;
  for (const [extra, reaffirm, expected] of [
    [0, false, 6],
    [100, false, 8],
    [0, true, 7],
    [101, true, 11],
  ] as const) {
    const thread = randomUUID(),
      report = await turn(thread, "Status?");
    repeat = reaffirm;
    if (repeat) {
      await report.register(7);
      await report.post("Merge o/r#7?");
    } else await report.status(7);
    for (let i = 0; i < 8; i++) await sessions.appendMany(report.ref, hiddenMessages(600));
    if (!repeat) await report.post("Ready: https://github.com/o/r/pull/7");
    const reply = await turn(thread, repeat ? "Yes" : "Land it");
    if (repeat) late = () => reply.steer(extra ? "Yes, go ahead" : "Yes");
    if (extra > 0) await sessions.appendMany(reply.ref, hiddenMessages(extra));
    const reads = t.mock.method(sessions, "getItems");
    const result = await reply.merge();
    const pages = await Promise.all(reads.mock.calls.map((call) => call.result!));
    reads.mock.restore();
    assert.equal(result.status, 200);
    assert.equal(pages.flat().length, expected);
    assert.equal(pages.length, repeat && extra ? 6 : 4);
    const proposal = repeat ? "Merge o/r#7?" : "Ready: https://github.com/o/r/pull/7";
    assert.equal(pages.flat().filter((item) => item.text === proposal).length, 1);
    assert.ok(pages.every((page) => page.length <= 50));
    await reply.finish();
  }
  assert.equal(writes.length, 4);
});

test("edits invalidate earlier proposals without dropping restrictions or blocking fresh proposals", async () => {
  const { built, turn, writes } = await consentFixture(async (prompt) =>
    prompt.includes("Wait for legal") ? { consent: false, reason: "condition" } : chooseSeven,
  );
  for (const text of ["Wait for legal", "What time is lunch?"]) {
    const thread = randomUUID();
    const prior = await turn(thread, "Check 7");
    await built.sessions.append(prior.ref, {
      kind: "SteeringMessage",
      text: "Status?",
      body: { ts: "1", speakerId: "U1" },
    });
    await prior.register(7);
    await prior.post("Merge o/r#7?");
    const reply = await turn(thread, "Land 7");
    await built.sessions.append(reply.ref, { kind: "Retraction", body: { action: "edited", ts: "1", text } });
    assert.equal((await reply.merge()).status, 403);
    await reply.finish();
    const fresh = await turn(thread, "Check again");
    await fresh.register(7);
    await fresh.post("Merge o/r#7?");
    const next = await turn(thread, "Land 7");
    assert.equal((await next.merge()).status, text === "Wait for legal" ? 403 : 200);
    await next.finish();
  }
  assert.equal(writes.length, 1);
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
    memory: { read: [scopeId("personal", actorId), orgScope()] },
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
  let identified = ["acme/repo#1"];
  let beforeStatus = false;
  let lastPost = "Merge it?";
  let capabilityReply = "";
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
      async delegationRuns(_tenant: unknown, ids: string[]) {
        const id = ids.find((id) => id === "handback" || id === worker);
        if (!id) return [];
        const live = await this.get(id);
        return [live, await this.get(live.request.delegatingRunId!)];
      },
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
          chatDelivery: "original",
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
    config: built.config,
    memory: built.memory,
    identity: built.identity,
    sessions: {
      async getMany({ ids, threadRefs }: { ids: string[]; threadRefs: string[] }) {
        return Promise.all([...ids.map((id) => this.get(id)), ...threadRefs.map((ref) => this.getByThread(ref))]);
      },
      get: async (id: string) =>
        id === "s1"
          ? { id, threadRef: claims.threadRef, scopeId: claims.scopeId }
          : { id, threadRef: worker, parentSessionId: "s1", scopeId: claims.scopeId },
      getByThread: async (threadRef: string) =>
        threadRef === worker
          ? { id: "worker", threadRef, parentSessionId: "s1", scopeId: claims.scopeId }
          : { id: "s1", threadRef: claims.threadRef, scopeId: claims.scopeId },
      getItems: async (
        _: string,
        opts: { turnId?: string; beforeSeq?: number; sinceSeq?: number; seqs?: number[] },
      ) => {
        const original = {
          kind: "UserMessage",
          seq: 10,
          turnId: opts.turnId ?? capabilityReply,
          text: edited ? "wait" : request.text,
          body: { speakerId: speaker },
        };
        if (opts.turnId) {
          assert.deepEqual(opts.seqs, [10]);
          return [original];
        }
        if (opts.sinceSeq !== undefined) {
          if (opts.beforeSeq === undefined && withdrawOnRead && --withdrawOnRead === 0) queued = "wait";
          return [original, ...later].filter(
            (item) => item.seq >= opts.sinceSeq! && item.seq < (opts.beforeSeq ?? Infinity),
          );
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
          { kind: "ToolResult", seq: 6, turnId: questionRun, callId: "p", body: { ok: true } },
          {
            kind: "ToolCall",
            turnId: questionRun,
            seq: 7,
            createdAt: replyTime,
            callId: "c",
            body: { action: "post", text: lastPost },
          },
          { kind: "ToolResult", seq: 8, turnId: questionRun, callId: "c", body: { ok: true } },
          { kind: "AgentMessage", seq: 9, text: "I asked whether to merge.", body: {} },
        ];
      },
    },
    autoPilotAsk: {
      historyBudget: async () => 8000,
      review: async (_system: string, prompt: string) => {
        judged.push(prompt);
        return {
          answer: JSON.stringify({ routine: !prompt.includes("charge customer"), reason: "would charge customer" }),
          model: "review",
        };
      },
      policy: async (_system: string, prompt: string) => {
        judged.push(prompt);
        if (prompt.includes("resolve the list"))
          return { answer: JSON.stringify({ intent: "maybe", reason: "private sample" }), model: "m" };
        if (prompt.includes("get these green and merged") && !prompt.includes("<pending>")) {
          return {
            answer: JSON.stringify({
              intent: "merge",
              action: "get these green and merged",
              prior: "clear",
              grants: unrestricted(["acme/repo#1", "acme/repo#2", "acme/repo#3"]),
              consent: true,
              source: "instruction",
              requests: ["acme/repo#1", "acme/repo#2", "acme/repo#3"],
            }),
            model: "m",
          };
        }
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
        if (prompt.includes("would charge customer"))
          return {
            answer: JSON.stringify({ intent: "unclear", consent: "ask", reason: "missing disclosure" }),
            model: "m",
          };
        if (prompt.includes("only that revision"))
          return {
            answer: JSON.stringify({ intent: "unclear", consent: "ask", reason: "revision changed" }),
            model: "m",
          };
        const consent = /<reply>\n(ship it|yes)/.test(prompt) && !prompt.includes("wait");
        return {
          answer: JSON.stringify({
            consent,
            intent: consent ? "merge" : "decline",
            action: request.text.startsWith("yes") ? request.text : "ship",
            prior: "clear",
            grants: unrestricted(identified),
            source: "answer",
            decisions: ["merge"],
            requests: identified,
            reason: consent ? "agreed" : "no approval",
          }),
          model: "m",
        };
      },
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
  identified = ["acme/repo#1"];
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
  assert.equal(judged.length, count + 4);
  assert.ok(judged[count + 1]!.includes("<limits>") && !judged[count + 1]!.includes("<update>"));
  assert.ok(judged[count + 2]!.includes("<update>"));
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
  assert.equal(judged.length, beforeWithdrawal + 1);
  assert.match(judged.at(-1)!, /<reply>\nship it\n<\/reply>.*<pending>\n.*actually wait/s);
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
    assert.equal(judged.length, before + 1);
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
  assert.match(judged.at(-2)!, /<pending>\n.*yes, go ahead/);
  assert.doesNotMatch(judged.slice(-2).join(""), /approval decision|session update|ambient update/);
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
  assert.ok(judged[beforeRepeat + 1]!.includes("<limits>"));
  assert.match(judged.at(-1)!, /ship it\n<\/reply>.*<pending>\n.*yes, go ahead/s);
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
  lastPost = "Also https://github.com/acme/repo/pull/2.";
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
  assert.equal(judged.length, priorScopes + 2);
  assert.equal(judged.slice(priorScopes).filter((p) => !p.includes("<limits>")).length, 1);
  assert.equal(judged.slice(priorScopes).filter((prompt) => prompt.includes("<limits>")).length, 1);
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
    const { res, out } = fakeRes();
    await credentialRoutes[0]!.handle({
      res,
      deps,
      tenant: testTenant,
      capability,
      body: { credential, method, url, ...(body ? { body } : {}) },
    } as unknown as ApiCtx);
    return out.status;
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
