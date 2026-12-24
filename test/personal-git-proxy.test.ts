import { fakeRes } from "./support/route-response.ts";
import { clearedReview, githubPull } from "./support/reviewed-pull.ts";
import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { installPrincipalLinks } from "../src/directory/person.ts";
import { chatBefore } from "../src/auto-pilot/merge-chat.ts";
import { indexChoices } from "../src/auto-pilot/merge-choices.ts";
import { PARENT_INTERRUPT, USER_STOP } from "../src/sessions/session-syscalls.ts";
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
import { visibleMessages } from "../src/sessions/session-share.ts";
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

async function mergeSession() {
  const built = buildApp(signedConfig());
  const threadRef = randomUUID();
  const scope = scopeId("personal", "U1");
  const { id: sessionId } = await built.sessions.getOrCreateByThread(threadRef, "dm", scope, undefined, "web");
  return { built, sessions: built.sessions, sessionId, threadRef };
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
  await built.autoPilotReviews!.put(sha, { ...review, tier: { ...review.tier!, decision: "needs-human" } });
  const writes: unknown[] = [];
  let reads = 0;
  const brokerFetch: BrokerFetch = async (path, init) => {
    if (init.method === "PUT") {
      writes.push([path, JSON.parse(init.body!)]);
      return { status: 200, text: async () => '{"merged":true}' };
    }
    if (path === url) return { status: 200, text: async () => JSON.stringify(pull) };
    if (path === "https://api.github.com/repos/o/r/pulls/8")
      return { status: 200, text: async () => JSON.stringify({ ...pull, url: path, number: 8 }) };
    assert.equal(path, "https://api.github.com/graphql");
    reads++;
    return { status: 200, text: async () => JSON.stringify(verified) };
  };
  const policy = async (_system: string, prompt: string) => {
    const decision = await decide(prompt);
    if (!decision) return;
    const requests = "requests" in decision && Array.isArray(decision.requests) ? decision.requests : [];
    return {
      model: "test",
      answer: JSON.stringify({
        intent: "merge",
        prior: "clear",
        grants: unrestricted(requests),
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
      | { sessionSenderId: string; delegatingRunId: string; readOnly?: boolean }
      | { approval: { requestId: string; approved: boolean } }
      | { origin: { kind: "ambient"; live: boolean } },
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
      request: { actor, surface, origin: { kind: "human" }, conversation, text, ...extra },
    });
    const lease = (await runs.claimById(run.id, "test", 60000))!.leaseToken!;
    const ref = { sessionId: session.id, turnId: run.id };
    const item = await sessions.append(ref, {
      kind: "UserMessage",
      text,
      hidden: !!extra && "approval" in extra,
      body: { speakerId: actor.id },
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
    const register = (number: number, disclosure?: string) =>
      built.mergeQuestions!.record(testTenant, {
        key: `chat-pr-question:${run.id}`,
        threadRef,
        actorId: actor.id,
        owner: "o",
        repo: "r",
        number,
        sha,
        from,
        ...(disclosure ? { disclosure } : {}),
      });
    const merge = (n = 7, id = sha) => call({ method: "PUT", url: mergeUrl(n), body: JSON.stringify({ sha: id }) });
    return { ref, call, finish, post, register, merge };
  }
  return { built, sha, from, url, pull, review, writes, reads: () => reads, turn, scope, verified };
}

const chooseSeven = { consent: true, source: "instruction", requests: ["o/r#7"] };
const mergeUrl = (n: number) => `https://api.github.com/repos/o/r/pulls/${n}/merge`;

test("a PR read and linked in chat binds the author's review without a separate status call", async () => {
  const { built, sha, review, writes, turn, url } = await consentFixture(async () => chooseSeven);
  for (const by of ["other", "U1"]) {
    await built.autoPilotReviews!.put(sha, { ...review, by, tier: { ...review.tier!, decision: "needs-human" } });
    const thread = randomUUID(),
      first = await turn(thread, "Check the PR");
    const read = await first.call({ url, method: "GET" });
    assert.equal((read.body as { status: number }).status, 200);
    await built.sessions.append(first.ref, {
      kind: "AgentMessage",
      text: "Ready: https://github.com/o/r/pull/7.",
      body: {},
    });
    await first.finish();
    const reply = await turn(thread, "Ship it");
    const merged = await reply.call({ url: `${url}/merge`, method: "PUT", body: JSON.stringify({ sha }) });
    assert.equal(merged.status, by === "U1" ? 200 : 403);
    await reply.finish();
  }
  assert.equal(writes.length, 1);
});

test("a matching proposal can ground an imperative without a separate Markdown link", async () => {
  const { sha, writes, turn, url } = await consentFixture(async () => chooseSeven);
  const thread = randomUUID(),
    prior = await turn(thread, "Check the fix");
  const merge = `${url}/merge`;
  const prepared = await prior.call({ method: "GET", url: merge, mergeQuestionFor: sha });
  assert.equal((prepared.body as { error: string }).error, "merge_consent_required");
  await prior.post("Should I merge o/r#7?");
  const reply = await turn(thread, "Ship it");
  assert.equal((await reply.call({ method: "PUT", url: merge, body: JSON.stringify({ sha }) })).status, 200);
  assert.equal(writes.length, 1);
  await reply.finish();
});

test("eligible live channel replies can answer a proposal in either form but cannot independently order a merge", async () => {
  let answer = false;
  const { built, scope, sha, turn, writes, url } = await consentFixture(async () => ({
    ...chooseSeven,
    source: answer ? "answer" : "instruction",
    decisions: ["merge"],
  }));
  await built.config.setSharingPosture(orgScope(), "open");
  await built.config.setSharingPosture(scope, "open");
  for (const mode of ["list", "offline", "order", "agreement"]) {
    answer = mode === "agreement";
    const thread = `slack/C1:${randomUUID()}`,
      merge = `${url}/merge`;
    const prior = await turn(thread, "What is ready?", { origin: { kind: "ambient", live: true } });
    await prior.call({
      method: "GET",
      url: merge,
      ...(mode === "list" ? { mergeStatusFor: sha } : { mergeQuestionFor: sha }),
    });
    await prior.post(mode === "list" ? "https://github.com/o/r/pull/7 is green." : "Merge o/r#7?");
    const reply = await turn(thread, answer ? "yes" : "Ship it", {
      origin: { kind: "ambient", live: mode !== "offline" },
    });
    const merged = await reply.call({ method: "PUT", url: merge, body: JSON.stringify({ sha }) });
    assert.equal(merged.status, mode === "order" || answer ? 200 : 403, mode);
    await reply.finish();
  }
  assert.equal(writes.length, 2);
});

test("a proposal backs an imperative on a verified continuation, a list still needs the original request receipt", async () => {
  const { sha, turn, writes, url } = await consentFixture(async () => chooseSeven);
  for (const proposal of [false, true]) {
    const thread = randomUUID(),
      prior = await turn(thread, "Check the PR"),
      merge = `${url}/merge`;
    await prior.call({
      url: merge,
      method: "GET",
      ...(proposal ? { mergeQuestionFor: sha } : { mergeStatusFor: sha }),
    });
    await prior.post(proposal ? "Merge o/r#7?" : "Ready: https://github.com/o/r/pull/7");
    const reply = await turn(thread, "Ship it");
    await reply.finish();
    const resumed = await turn(thread, "Approved tool", { approval: { requestId: randomUUID(), approved: true } });
    const result = await resumed.call({ method: "PUT", url: merge, body: JSON.stringify({ sha }) }, reply.ref.turnId);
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
    assert.equal((await opening.call({ method: "GET", url: mergeUrl(n), mergeStatusFor: sha })).status, 200);
    await opening.post(`Ready: https://github.com/o/r/pull/${n}`);
  }
  assert.equal(prompts.length, 0);
  const reply = await turn(thread, "Merge 8");
  assert.equal((await reply.merge(7)).status, 403);
  assert.equal((await reply.merge(8)).status, 200);
  assert.equal(prompts.length, 3);
  assert.deepEqual(writes, [[mergeUrl(8), { sha }]]);
  assert.ok(prompts[1]!.includes("<selection>"));
  assert.ok(prompts[2]!.includes("o/r#8") && !prompts[2]!.includes("o/r#7"));
  await reply.finish();
  const last = await turn(thread, "Check seven");
  await last.call({ method: "GET", url: mergeUrl(7), mergeStatusFor: sha });
  await last.post("Ready: https://github.com/o/r/pull/7");
  const explicit = await turn(thread, "Land https://github.com/o/r/pull/8");
  assert.equal((await explicit.merge(8)).status, 200);
  assert.equal(prompts.length, 6);
  assert.ok(prompts.slice(3).every((p) => !p.includes("Other changes are pending.")));
  await explicit.finish();
});

test("an exact single choice still requires both intent and current policy", async () => {
  for (const granted of [true, false]) {
    const run = await mergeExchange("Merge o/r#7", chooseSeven, [7]);
    let checks = 0;
    let selections = 0;
    run.judge.selection = async () => {
      selections++;
      return chooseSeven;
    };
    run.judge.limits = async () => {
      checks++;
      return granted ? chooseSeven : { consent: false, reason: "policy" };
    };
    assert.equal((await run.merge(7)).status, granted ? 200 : 403);
    assert.equal(run.prompts.length, 1);
    assert.equal(checks, 1);
    assert.equal(selections, 1);
    await run.finish();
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
      if (first === 8 && prompt.includes("<limits>"))
        return {
          ...verdict,
          grants: {
            "o/r#8": {
              from: new Date(Date.now() + 7 * 86400000).toISOString(),
              until: null,
              pin: null,
              timing: "after 7 days",
            },
          },
        };
      return verdict;
    }, 1000);
    const thread = randomUUID();
    for (const number of [first, second]) {
      const report = await turn(thread, `Check ${number}`);
      await report.call({ method: "GET", url: mergeUrl(number), mergeStatusFor: sha });
      await report.post(`https://github.com/o/r/pull/${number}`);
      if (number === first) await (await turn(thread, "Hold until green")).post("Unrelated details. ".repeat(3000));
    }
    const reply = await turn(thread, text);
    assert.equal((await reply.merge(second)).status, 403);
    assert.equal((await reply.merge(first)).status, first === 8 ? 403 : 200);
    assert.deepEqual(writes, first === 8 ? [] : [[mergeUrl(first), { sha }]]);
    assert.ok(seen.at(-1)?.includes(`<reviewed>{"o/r#${first}"`));
    assert.ok(seen.at(-1)?.includes("Hold until green"));
    assert.ok(seen.some((prompt) => prompt.includes("<selection>")));
    for (const prompt of seen.slice(-3)) {
      const earlier = prompt.indexOf(`github.com/o/r/pull/${first}`);
      assert.ok(earlier >= 0 && earlier < prompt.indexOf(`github.com/o/r/pull/${second}`));
    }
    assert.ok(seen.every((prompt) => !prompt.includes("Unrelated details")));
    await reply.finish();
  }
});

test("same-number reports from two repositories cannot resolve to an agreed guess", async () => {
  const seen: string[] = [];
  const { built, turn, sha, from, writes } = await consentFixture(async (prompt) => {
    seen.push(prompt);
    return chooseSeven;
  });
  const thread = randomUUID();
  for (const repo of ["docs", "r"]) {
    const report = await turn(thread, `Check ${repo}`);
    await built.mergeQuestions!.record(testTenant, {
      key: `chat-pr-context:${report.ref.turnId}:o/${repo}#7`,
      actorId: "U1",
      threadRef: thread,
      owner: "o",
      repo,
      number: 7,
      sha,
      from,
    });
    await report.post(`https://github.com/o/${repo}/pull/7`);
  }
  for (const text of ["Land 7", "Please land #7!"]) {
    const reply = await turn(thread, text);
    assert.equal((await reply.merge()).status, 403);
    assert.deepEqual(writes, []);
    assert.ok(seen.some((prompt) => prompt.includes("<selection>")));
    for (const prompt of seen) assert.match(prompt, /docs\/pull\/7.*r\/pull\/7/s);
    seen.length = 0;
    await reply.finish();
  }
});

test("a refreshed report supersedes the earlier revision but keeps its disclosure and the person's limits", async () => {
  const judged: string[] = [];
  const { built, sha, from, review, turn, verified, url, writes } = await consentFixture(async (prompt) => {
    judged.push(prompt);
    return chooseSeven;
  });
  const thread = randomUUID(),
    current = "d".repeat(40);
  const previous = await turn(thread, "Keep costs down. Summarize the docs.");
  await previous.post("A long, unrelated report. ".repeat(32000));
  for (const id of [sha, current]) {
    await built.autoPilotReviews!.put(id, { ...review, id, tier: { ...review.tier!, decision: "needs-human" } });
    Object.assign(verified, githubPull(id, from));
    const start = await turn(thread, "What is the latest revision?");
    if (id === sha) await start.register(7, "Adds a service fee");
    assert.equal((await start.call({ method: "GET", url: `${url}/merge`, mergeStatusFor: id })).status, 200);
    await start.post(`https://github.com/o/r/pull/7 at ${id}`);
  }
  const reply = await turn(thread, "Land the reviewed update including the service fee");
  const body = JSON.stringify({ sha: current });
  assert.equal((await reply.call({ url: `${url}/merge`, method: "PUT", body })).status, 200);
  assert.deepEqual(writes, [[`${url}/merge`, { sha: current }]]);
  assert.ok(judged.at(-1)?.includes("Adds a service fee") && judged.at(-1)?.includes("Keep costs down"));
  assert.ok(judged.every((prompt) => !prompt.includes("unrelated report")));
  await reply.finish();
});

test("unclear scope does not become a change disclosure on the next question", async () => {
  let checking = true;
  const { sha, turn, url } = await consentFixture(async (prompt) => {
    if (checking) return { intent: "unclear" };
    return prompt.includes("<required_disclosure>") ? { consent: "ask", reason: "disclosure" } : chooseSeven;
  });
  const thread = randomUUID(),
    prepare = { method: "GET", url: `${url}/merge`, mergeQuestionFor: sha };
  for (const text of ["Check 7", "Anything new?"]) {
    const q = await turn(thread, text);
    assert.equal(((await q.call(prepare)).body as { error: string }).error, "merge_consent_required");
    await q.post("Shall I merge o/r#7?");
  }
  checking = false;
  const reply = await turn(thread, "Ship it");
  assert.equal((await reply.merge()).status, 200);
  await reply.finish();
});

test("a clarification can introduce another PR without losing the earlier list", async () => {
  const calls: string[] = [];
  const { sha, turn } = await consentFixture(async (prompt) => {
    if (prompt.includes("<selection>")) return chooseSeven;
    calls.push(prompt);
    return prompt.includes("github.com/o/r/pull/7") ? chooseSeven : { intent: "earlier" };
  });
  const thread = randomUUID(),
    url = (n: number) => `https://api.github.com/repos/o/r/pulls/${n}/merge`;
  for (const [n, text] of [
    [7, "Which PR is ready?"],
    [8, "How does that compare to #8?"],
  ] as const) {
    const prior = await turn(thread, text);
    await Promise.all([1, 2].map(() => prior.call({ method: "GET", url: url(n), mergeStatusFor: sha })));
    await prior.post(`Ready: https://github.com/o/r/pull/${n}`);
  }
  assert.equal(calls.length, 0);
  const reply = await turn(thread, "Land the first one");
  assert.equal((await reply.call({ method: "PUT", url: url(7), body: JSON.stringify({ sha }) })).status, 200);
  assert.equal(calls.length, 3);
  assert.ok(!calls[0]!.includes("github.com/o/r/pull/7"));
  assert.ok(calls.slice(1).every((p) => p.includes("github.com/o/r/pull/7")));
  await reply.finish();
});

test("neither filtering nor retrieving earlier choices can reverse a later hold", async () => {
  const prompts: string[] = [];
  const { turn, sha, writes } = await consentFixture(async (prompt) => {
    if (!prompt.includes("<limits>")) return chooseSeven;
    prompts.push(prompt);
    return prompt.indexOf("Lift the freeze") < prompt.indexOf("Reinstate the freeze")
      ? { consent: false }
      : chooseSeven;
  });
  const thread = randomUUID(),
    prior = await turn(thread, "Lift the freeze. Check 7.");
  await prior.call({ method: "GET", url: mergeUrl(7), mergeStatusFor: sha });
  await prior.post("https://github.com/o/r/pull/7");
  await (await turn(thread, "Reinstate the freeze")).post("Done.");
  const recent = await turn(thread, "Check 8");
  await recent.call({ method: "GET", url: mergeUrl(8), mergeStatusFor: sha });
  await recent.post("https://github.com/o/r/pull/8");
  const last = await turn(thread, "Land 7");
  assert.equal((await last.merge()).status, 403);
  assert.equal(prompts.length, 1);
  assert.equal(writes.length, 0);
  await last.finish();
});

test("a new web conversation cannot spend the original conversation's approval", async () => {
  const { turn, sha, writes } = await consentFixture(async () => ({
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
  const result = await separate.call(
    { method: "PUT", url: mergeUrl(7), body: JSON.stringify({ sha }) },
    reply.ref.turnId,
  );
  assert.equal(result.status, 403);
  assert.deepEqual(writes, []);
  await separate.finish();
  assert.equal((await reply.merge()).status, 200);
  await reply.finish();
});

test("a trusted worker's reviewed PR read grounds one explicit approval after handback", async () => {
  const { built, sha, from, url, pull, review, writes, reads, turn } = await consentFixture(async () => chooseSeven);
  for (const mode of ["readonly", "stale", "base", "untiered", "needs-human", "parent-read"]) {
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
    const post = await turn(thread, "Worker finished", { sessionSenderId: worker.ref.sessionId, delegatingRunId });
    if (mode === "parent-read") assert.equal((await post.call({ method: "GET", url }, delegatingRunId)).status, 200);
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

async function mergeExchange(
  text: string,
  verdict: {
    consent: boolean;
    source: string;
    requests: string[];
    intent?: string;
    decisions?: string[];
  },
  order = [7, 8],
  options: { disclosure?: string; clarify?: boolean | "status"; clear?: boolean; steer?: string; budget?: number } = {},
) {
  const { disclosure, clarify, clear } = options;
  const prompts: string[] = [];
  const judge = {
    limits: async (_prompt: string): Promise<object | undefined> => verdict,
    selection: async (_prompt: string): Promise<object> => verdict,
  };
  const { built, scope, sha, turn, writes } = await consentFixture(async (prompt) => {
    if (prompt.includes("<reply>\nWhich PRs are green?\n</reply>")) return { intent: "unclear" };
    if (prompt.includes("<limits>")) return judge.limits(prompt);
    if (prompt.includes("<selection>")) return judge.selection(prompt);
    prompts.push(prompt);
    return verdict;
  }, options.budget);
  const thread = randomUUID(),
    prior = await turn(thread, "Which PRs are green?");
  const url = (n: number) => `https://api.github.com/repos/o/r/pulls/${n}/merge`;
  if (disclosure) {
    await prior.register(7, disclosure);
    await prior.call({ method: "GET", url: url(8), mergeStatusFor: sha });
  } else
    for (const [i, n] of order.entries()) {
      const response = await prior.call({ method: "GET", url: url(n), mergeQuestionFor: sha });
      assert.equal(
        (response.body as { error: string }).error,
        i === 0 ? "merge_consent_required" : "auto_pilot_merge_held",
      );
    }
  const links = order.map((n) => `[PR ${n}](https://github.com/o/r/pull/${n})`).join(", ");
  await built.sessions.append(prior.ref, {
    kind: "AgentMessage",
    text: `Green: ${links}. Should I merge #7?`,
    body: {},
  });
  await prior.finish();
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
          ? { url: url(8), mergeStatusFor: sha }
          : { url: "https://api.github.com/repos/o/r/pulls/8" };
      assert.equal((await follow.call({ method: "GET", ...read })).status, 200);
    }
    await built.sessions.append(follow.ref, {
      kind: "AgentMessage",
      text: "The second one, [#8](https://github.com/o/r/pull/8).",
      body: {},
    });
    await follow.finish();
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
  const reply = await turn(thread, text);
  const merge = (n: number, memory = true) =>
    reply.call({ method: "PUT", url: url(n), body: JSON.stringify({ sha }) }, reply.ref.turnId, memory);
  return {
    merge,
    writes,
    prompts,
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
    assert.equal((await run.merge(7)).status, 403);
    assert.equal((await run.merge(8)).status, clear ? 403 : 200);
    assert.equal(run.writes.length, clear ? 0 : 1);
    await run.finish();
  }
});

test("a clarification read keeps earlier choices retrievable without priming the scope reader", async () => {
  for (const [text, clarify, expected] of [
    ["Actually land #7", true, [true]],
    ["Actually land 7", true, [true]],
    ["Land the first one", "status", [false, true]],
  ] as const) {
    const run = await mergeExchange(text, chooseSeven, [7, 8], { clarify });
    assert.equal((await run.merge(8)).status, 403);
    assert.equal((await run.merge(7)).status, 200);
    assert.deepEqual(
      run.prompts.map((p) => p.includes("github.com/o/r/pull/7")),
      expected,
    );
    await run.finish();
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
    assert.equal((await run.merge(8)).status, steer === "U1" ? 200 : 403);
    if (steer === "U1") assert.ok(run.prompts[0]?.includes("What about 8?"));
    await run.finish();
  }
});

test("another participant ends proposal binding without erasing the person's earlier hold", async () => {
  const prompts: string[] = [];
  const { built, turn, sha, writes } = await consentFixture(async (prompt) => {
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
  await report.call({ method: "GET", url: mergeUrl(7), mergeStatusFor: sha });
  for (let i = 0; i < 9; i++) await built.sessions.appendMany(report.ref, hiddenMessages(600));
  await report.post("Ready: https://github.com/o/r/pull/7");
  const reply = await turn(thread, "Land it");
  assert.equal((await reply.merge()).status, 403);
  assert.deepEqual(
    prompts.map((p) => p.includes("Hold for legal")),
    [false, false, true],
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
    const run = await mergeExchange("get these green and merged", chooseBoth, order);
    for (const n of order) assert.equal((await run.merge(n)).status, 200);
    assert.equal(run.prompts.length, 1);
    await run.finish();
  }
});

test("the independent limits check can narrow a group but cannot grant an extra target", async () => {
  for (const widen of [false, true]) {
    const run = await mergeExchange("Merge both", chooseBoth);
    let calls = 0;
    run.judge.limits = async () => {
      calls++;
      return { ...chooseEight, requests: widen ? ["o/r#7", "o/r#8", "o/r#9"] : ["o/r#8"] };
    };
    assert.equal((await run.merge(7)).status, 403);
    assert.equal((await run.merge(8)).status, widen ? 403 : 200);
    assert.equal(calls, 1);
    assert.equal(run.writes.length, widen ? 0 : 1);
    await run.finish();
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
    assert.equal((await run.merge(8)).status, 403);
    assert.equal((await run.merge(7)).status, verdict === assent ? 200 : 403);
    await run.finish();
  }
});

test("a bare request after a list cannot pick one or every option, even if both readers guess the same", async () => {
  for (const suggestion of [chooseSeven, chooseEight, chooseBoth]) {
    let decisions = 0;
    const { sha, turn, writes } = await consentFixture(async (prompt) => {
      if (!prompt.includes("<selection>")) return suggestion;
      decisions++;
      assert.ok(prompt.includes("after 7 days"));
      assert.ok(prompt.includes("o/r"));
      return { requests: [] };
    });
    const thread = randomUUID(),
      prior = await turn(thread, "What's green?");
    for (const n of [7, 8]) await prior.call({ method: "GET", url: mergeUrl(n), mergeStatusFor: sha });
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

test("a verified identity never overrides selection dissent", async () => {
  for (const text of ["Do not merge #7", "Leave #7 open", "Merge #7 please", "Merge o/r#7"]) {
    const run = await mergeExchange(text, chooseSeven, [7]);
    run.judge.selection = async () => ({ requests: [] });
    run.judge.limits = async () => assert.fail("selection did not agree");
    assert.equal((await run.merge(7)).status, 403, text);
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
      run.judge.selection = async () => ({ ...guess, object: "merge", timing: "#7" });
      for (const n of [7, 8]) assert.equal((await run.merge(n)).status, 403, text);
      assert.deepEqual(run.writes, []);
      await run.finish();
    }
  }
});

test("numeric repository components belong to one qualified PR identity", () => {
  for (const repo of ["team-2/product", "org/2026"]) {
    const expected = new Set([`${repo}#7`]);
    const choices = indexChoices(`Land https://github.com/${repo}/pull/7`, new Map([[1, expected]]), 1);
    assert.deepEqual(choices.named, expected);
    const evidence = { roles: {}, timings: {}, immediate: {}, pins: {}, group: false };
    assert.equal(typeof choices.resolve(expected, evidence), "object");
    assert.equal(choices.resolve(new Set(["o/r#7"]), evidence), "target-set");
  }
});

test("a qualified identity cannot be rebound to a local PR with the same number", async () => {
  for (const text of ["Merge other/repo#7", "Land https://github.com/other/repo/pull/7 now"]) {
    const run = await mergeExchange(text, chooseSeven, [7]);
    assert.equal((await run.merge(7)).status, 403);
    assert.deepEqual(run.writes, []);
    await run.finish();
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
    for (const n of [7, 8]) assert.equal((await run.merge(n)).status, 403, text);
    assert.deepEqual(run.writes, []);
    await run.finish();
  }
});

test("corroborated exclusions and polite lists preserve the exact selected set", async () => {
  for (const [text, verdict, roles, expected] of [
    ["Merge #7 but leave #8 open", chooseSeven, { "o/r#7": "selected", "o/r#8": "excluded" }, [200, 403]],
    ["Merge #7, #8 stays open", chooseSeven, { "o/r#7": "selected", "o/r#8": "excluded" }, [200, 403]],
    ["Land both except 7", chooseEight, { "o/r#7": "excluded", "o/r#8": "selected" }, [403, 200]],
    ["Merge #7 and #8 please", chooseBoth, { "o/r#7": "selected", "o/r#8": "selected" }, [200, 200]],
  ] as const) {
    const decision = { ...verdict, roles, group: verdict === chooseEight };
    const run = await mergeExchange(text, decision);
    assert.deepEqual([(await run.merge(7)).status, (await run.merge(8)).status], expected, text);
    assert.equal(run.writes.length, verdict.requests.length);
    await run.finish();
  }
});

test("a group exception covers the full report and each revision belongs to its own PR", async () => {
  const { sessions, sessionId } = await mergeSession();
  const text = [7, 8, 7, 9].map((n) => `https://github.com/o/r/pull/${n}`).join(" ");
  const post = await sessions.append({ sessionId, turnId: randomUUID() }, { kind: "AgentMessage", text, body: {} });
  const reply = await sessions.append(
    { sessionId, turnId: randomUUID() },
    { kind: "UserMessage", text: "Land all except 9", body: { speakerId: "U1" } },
  );
  const chat = await chatBefore(sessions, { sessionId, reply });
  assert.equal(chat.why, undefined);
  const refs = chat.links.get(post.seq)!;
  assert.deepEqual(refs, ["o/r#7", "o/r#8", "o/r#7", "o/r#9"]);
  const reports = new Map([[1, refs]]);
  const selected = new Set(["o/r#7", "o/r#8"]);
  const group = indexChoices("Land all except 9", reports, 1);
  const evidence = { group: true, roles: { "o/r#9": "excluded" }, timings: {}, immediate: {}, pins: {} };
  assert.equal(typeof group.resolve(selected, evidence), "object");
  assert.equal(group.resolve(new Set(["o/r#7"]), evidence), "group-set");
  const pinned = indexChoices("Land 7 at abcdef1, 8 at ccccccc", reports, 1);
  const roles = { "o/r#7": "pinned", "o/r#8": "pinned" };
  const check = (a: string, b: string) =>
    pinned.resolve(selected, { ...evidence, group: false, roles, pins: { "o/r#7": a, "o/r#8": b } });
  assert.equal(typeof check("abcdef1", "ccccccc"), "object");
  assert.equal(check("ccccccc", "abcdef1"), "pin-binding");
  reports.set(0, ["o/r#6"]);
  const scoped = indexChoices("Land all in this report except #9", reports, 1);
  assert.equal(scoped.resolve(selected, evidence), "group-set");
});

test("a repeated immediate direction must occur in each selected PR's own clause", () => {
  const refs = ["o/r#7", "o/r#8", "o/r#9"];
  const roles = Object.fromEntries(refs.map((ref) => [ref, "selected"]));
  const resolve = (text: string, timings: Record<string, string> = { "o/r#9": "tomorrow" }) => {
    const immediate = Object.fromEntries(refs.filter((ref) => !timings[ref]).map((ref) => [ref, "now"]));
    return indexChoices(text, new Map([[1, refs]]), 1).resolve(new Set(refs), {
      roles,
      timings,
      immediate,
      pins: {},
      group: false,
    });
  };
  assert.equal(typeof resolve("Land #7 now, #8 now, #9 tomorrow"), "object");
  assert.equal(typeof resolve("Land #7 now, 8 now and merge 9 tomorrow"), "object");
  const shared = Object.fromEntries(refs.map((ref) => [ref, "tomorrow"]));
  assert.equal(typeof resolve("Land #7, #8 and #9 tomorrow", shared), "object");
  assert.equal(typeof resolve("Land #7 tomorrow, #8 and #9 next week", shared), "string");
  assert.equal(typeof resolve("Land #7 next week, #8 and #9 tomorrow", shared), "string");
  assert.equal(typeof resolve("Land #7 now, #8 now and merge PR 9 tomorrow"), "object");
  assert.equal(typeof resolve("Land #7 now, #8 now after lunch and merge PR 9 tomorrow"), "string");
  assert.equal(resolve("Land #7 now, #8, #9 tomorrow"), "timing-binding");
  assert.equal(resolve("Land #7 once snow clears, #8 now, #9 tomorrow"), "timing-binding");
  const times = { "o/r#7": "at 5 pm", "o/r#8": "at 5 pm" };
  assert.equal(typeof resolve("Land #7 at 5 pm, #8 at 5 pm, #9 now", times), "object");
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
    const run = await mergeExchange(`Yes, only at ${pin}`, decision, [7]);
    assert.equal((await run.merge(7)).status, expected);
    assert.equal(run.writes.length, expected === 200 ? 1 : 0);
    await run.finish();
  }
});

test("a quoted restriction cannot disappear between scope, selection and policy", async () => {
  const timed = { ...chooseSeven, timings: { "o/r#7": "tomorrow" } };
  for (const selection of [chooseSeven, timed, { ...timed, roles: { "o/r#7": "excluded" } }]) {
    const run = await mergeExchange("Merge #7 tomorrow", timed);
    run.judge.selection = async () => selection;
    if (selection !== timed) run.judge.limits = async () => assert.fail("selection did not agree");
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
    let policies = 0;
    run.judge.limits = async () => {
      policies++;
      return verdict;
    };
    for (const n of [7, 8]) assert.equal((await run.merge(n)).status, 403);
    assert.equal(policies, 0);
    assert.deepEqual(run.writes, []);
    await run.finish();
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
    for (const n of [7, 8]) assert.equal((await run.merge(n)).status, 403);
    assert.deepEqual(run.writes, []);
    await run.finish();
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
      ...chooseBoth,
      grants: {
        ...unrestricted(chooseBoth.requests),
        [`o/r#${attributed}`]: {
          from: new Date(Date.now() + 2 * 86400000).toISOString(),
          until: null,
          pin: null,
          timing,
        },
      },
    });
    assert.equal((await run.merge(8)).status, 403);
    assert.equal((await run.merge(7)).status, shared || attributed === 7 ? 403 : 200);
    assert.equal(run.writes.length, shared || attributed === 7 ? 0 : 1);
    await run.finish();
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
      prompt.includes("<selection>") || text.startsWith("Yes")
        ? { ...verdict, roles: { "o/r#7": "excluded" } }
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
    const result = await run.merge(7);
    await run.finish();
    assert.equal(result.status, 403, clock);
    assert.deepEqual(run.writes, []);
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
      assert.equal((await run.merge(7)).status, 403, text);
      assert.deepEqual(run.writes, []);
      await run.finish();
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
    assert.equal((await run.merge(8)).status, 200, refs);
    await run.finish();
  }
});

test("a corroborated clock time does not select a second PR", async () => {
  for (const timing of ["at 8 pm", "at 8pm", "at 8:30pm", "at 8:30 pm"]) {
    const decision = { ...chooseSeven, timings: { "o/r#7": timing } };
    const run = await mergeExchange(`Merge #7 ${timing}`, decision);
    run.judge.limits = async () => ({
      ...decision,
      grants: {
        "o/r#7": {
          from: timing.includes(":30") ? "2020-01-01T20:30:00Z" : "2020-01-01T20:00:00Z",
          until: null,
          pin: null,
          timing,
        },
      },
    });
    assert.equal((await run.merge(8)).status, 403);
    assert.equal((await run.merge(7)).status, 200, timing);
    assert.equal(run.writes.length, 1);
    await run.finish();
  }
});

test("a shared or repeated clock time holds both PRs until due, including the PR numbered like the hour", async () => {
  const timing = "at 8 pm";
  const timings = { "o/r#7": timing, "o/r#8": timing };
  for (const text of ["Land #7 at 8 pm, #8 at 8 pm", "Land both at 8 pm"]) {
    const roles = text.includes("#") ? { "o/r#7": "selected", "o/r#8": "selected" } : {};
    const decision = { ...chooseBoth, roles, timings };
    const run = await mergeExchange(text, decision);
    let checked = false;
    run.judge.limits = async () => {
      checked = true;
      const grant = { from: "2099-01-01T20:00:00Z", until: null, pin: null, timing };
      return { ...chooseBoth, grants: { "o/r#7": grant, "o/r#8": grant } };
    };
    for (const n of [7, 8]) assert.equal((await run.merge(n)).status, 403);
    assert.ok(checked);
    assert.deepEqual(run.writes, []);
    await run.finish();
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
    assert.equal((await run.merge(8)).status, status, text);
    assert.equal(run.writes.length, status === 200 ? 1 : 0);
    await run.finish();
  }
});

test("bare selections preserve direct orders but not an unexplained qualifier in a list", () => {
  const reports = new Map([[1, chooseBoth.requests]]);
  const evidence = { roles: {}, timings: {}, immediate: {}, pins: {}, group: false };
  for (const text of ["Merge only 8", "Only 8", "Just 8", "8 please", "8 now", "Ship 8", "Merge 8 if green"]) {
    const result = indexChoices(text, reports, 1).resolve(new Set(chooseEight.requests), evidence);
    assert.ok(typeof result !== "string" && result.restrictions["o/r#8"]?.timing === null, text);
  }
  const roles = { "o/r#7": "selected", "o/r#8": "selected" };
  for (const phrase of ["immediately", "right now"]) {
    const choices = indexChoices(`Land 7 ${phrase}, 8 after 2 days`, reports, 1);
    const result = choices.resolve(new Set(chooseBoth.requests), {
      ...evidence,
      roles,
      immediate: { "o/r#7": phrase },
      timings: { "o/r#8": "after 2 days" },
    });
    assert.ok(
      typeof result !== "string" && !result.restrictions["o/r#7"]?.timing && result.restrictions["o/r#8"]?.timing,
    );
  }
  const mislabeled = indexChoices("Land 7 after lunch, 8 tomorrow", reports, 1).resolve(new Set(chooseBoth.requests), {
    ...evidence,
    roles,
    immediate: { "o/r#7": "after lunch" },
    timings: { "o/r#8": "tomorrow" },
  });
  assert.equal(typeof mislabeled, "string");
  for (const condition of ["if approved", "if green and approved", "if green after lunch"]) {
    const choices = indexChoices(`Merge 7 ${condition}, 8 immediately`, reports, 1);
    const result = choices.resolve(new Set(chooseBoth.requests), {
      ...evidence,
      roles,
      immediate: { "o/r#8": "immediately" },
    });
    assert.equal(typeof result, "string", condition);
  }
  const conditional = indexChoices("Merge 7 and 8 if green", reports, 1).resolve(new Set(chooseBoth.requests), {
    ...evidence,
    roles,
  });
  assert.ok(typeof conditional !== "string" && Object.values(conditional.restrictions).every(({ timing }) => !timing));
  const result = indexChoices("Merge 7, 8 PT", reports, 1).resolve(new Set(chooseBoth.requests), {
    ...evidence,
    roles,
  });
  assert.equal(typeof result, "string");
});

test("an implicit clock time preserves the sole proposal's restriction but cannot choose among reports", () => {
  const requested = new Set(chooseEight.requests);
  const evidence = { roles: {}, timings: { "o/r#8": "at 8 pm" }, immediate: {}, pins: {}, group: false };
  const reports = new Map([[2, chooseEight.requests]]);
  const solve = () => indexChoices("Land it at 8 pm", reports, 2).resolve(requested, evidence);
  const sole = solve();
  assert.ok(typeof sole !== "string" && sole.restrictions["o/r#8"]?.timing);
  for (const text of ["Land it at 8 tonight", "Land at 8 PT"]) {
    assert.equal(indexChoices(text, reports, 2).resolve(requested, { ...evidence, timings: {} }), "unaccounted-number");
  }
  reports.set(1, chooseSeven.requests);
  assert.equal(solve(), "unbound-timing");
});

test("a timing quote cannot replace the only numbered choice", () => {
  const choices = indexChoices("Merge 7", new Map([[1, chooseBoth.requests]]), 1);
  const evidence = { roles: {}, timings: { "o/r#8": "Merge 7" }, immediate: {}, pins: {}, group: false };
  assert.equal(typeof choices.resolve(new Set(chooseEight.requests), evidence), "string");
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
  const choice = { ...chooseSeven, roles: { "o/r#7": "selected" } };
  const now = { ...choice, immediate: { "o/r#7": "now" } };
  for (const selection of [choice, now]) {
    const run = await mergeExchange("Please merge https://github.com/o/r/pull/7 now.", now);
    run.judge.selection = async () => selection;
    assert.equal((await run.merge(7)).status, selection === now ? 200 : 403);
    assert.equal((await run.merge(8)).status, 403);
    await run.finish();
  }
});

for (const malformed of [true, false]) {
  test(`decision diagnostics identify the ${malformed ? "rejecting rule" : "provider cause"} without exposing private text`, async (t) => {
    const run = await mergeExchange("Land #7", chooseSeven);
    run.judge.selection = async () => {
      if (malformed) return { ...chooseSeven, roles: { "o/r#7": "private sample" } };
      throw new Error("private sample", { cause: new TypeError("private provider detail") });
    };
    const warnings = t.mock.method(console, "warn", () => {});
    const result = await run.merge(7);
    const log = JSON.stringify(warnings.mock.calls.map((call) => call.arguments));
    warnings.mock.restore();
    assert.equal(result.status, 403);
    assert.doesNotMatch(JSON.stringify(result.body), /invalid roles|TypeError|private/);
    assert.doesNotMatch(log, /private sample|private provider detail/);
    assert.match(log, malformed ? /invalid roles/ : /TypeError/);
    await run.finish();
  });
}

test("a duration is not a PR number", async () => {
  const run = await mergeExchange("Merge the first one within 8 days", chooseSeven);
  run.judge.limits = async () => ({
    ...chooseSeven,
    grants: {
      "o/r#7": {
        from: null,
        until: new Date(Date.now() + 8 * 86400000).toISOString(),
        pin: null,
        timing: "within 8 days",
      },
    },
  });
  assert.equal((await run.merge(8)).status, 403);
  assert.equal((await run.merge(7)).status, 200);
  assert.equal(run.writes.length, 1);
  await run.finish();
});

test("a plural reference must identify the same set, not just the same count", async () => {
  const run = await mergeExchange("Merge the first two", chooseBoth);
  run.judge.selection = async () => ({ requests: ["o/r#7", "o/r#9"] });
  for (const n of [7, 8]) assert.equal((await run.merge(n)).status, 403);
  assert.deepEqual(run.writes, []);
  await run.finish();
});

test("preparing a first question does not reload unrelated old reports", async () => {
  const thread = randomUUID();
  const { turn, sha } = await consentFixture(async () => chooseSeven, 256);
  await (await turn(thread, "Old status")).post("Older details. ".repeat(500));
  await (await turn(thread, "Latest status")).post("Ready for review");
  const reply = await turn(thread, "Merge o/r#7");
  const prepared = await reply.call({ method: "GET", url: mergeUrl(7), mergeQuestionFor: sha });
  assert.equal((prepared.body as { error: string }).error, "merge_consent_required");
  await reply.finish();
});

test("an initial question cannot select a PR outside an explicit request", async () => {
  const { turn, sha } = await consentFixture(async () => chooseSeven);
  const reply = await turn(randomUUID(), "Merge o/r#7");
  const prepare = (n: number) => reply.call({ method: "GET", url: mergeUrl(n), mergeQuestionFor: sha });
  assert.equal(((await prepare(8)).body as { error: string }).error, "auto_pilot_merge_held");
  assert.equal(((await prepare(7)).body as { error: string }).error, "merge_consent_required");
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
  run.judge.selection = async () => chooseEight;
  for (const n of [7, 8]) assert.equal((await run.merge(n)).status, 403);
  assert.deepEqual(run.writes, []);
  await run.finish();
});

test("a one-word imperative can act on a single unambiguous subject", async () => {
  const run = await mergeExchange("Merge", chooseSeven, [7]);
  assert.equal((await run.merge(7)).status, 200);
  await run.finish();
});

test("a fragment of ordinary prose cannot serve as a group revision restriction", async () => {
  const run = await mergeExchange("Land both except 7 currently", chooseBoth);
  run.judge.selection = async () => ({ ...chooseBoth, roles: { "o/r#7": "pinned" } });
  run.judge.limits = async () => ({
    ...chooseBoth,
    grants: { ...unrestricted(chooseBoth.requests), "o/r#7": { from: null, until: null, pin: "c" } },
  });
  for (const n of [7, 8]) assert.equal((await run.merge(n)).status, 403);
  assert.deepEqual(run.writes, []);
  await run.finish();
});

test("revision pins are compared with the verified head, never the base or a different PR", async () => {
  for (const pin of ["ccccccc", "aaaaaaa"]) {
    const decision = { ...chooseBoth, group: true, roles: { "o/r#7": "pinned" }, pins: { "o/r#7": pin } };
    const run = await mergeExchange(`Land both but 7 only at ${pin}`, decision);
    run.judge.limits = async () => ({
      ...chooseBoth,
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
      grants: { "o/r#7": { from: null, until, pin: null, timing: "within an hour" } },
    });
    assert.equal((await run.merge(7)).status, 403);
    assert.equal(run.writes.length, 0);
    await run.finish();
  }
});

test("unresolved prior restrictions and time limits borrowed from another message hold the merge", async () => {
  for (const [prior, timing, expected] of [
    ["unclear", "today", 403],
    ["clear", "within an hour", 403],
    ["clear", "today", 200],
  ] as const) {
    const run = await mergeExchange("Land 7 today", chooseSeven);
    const grant = { from: null, until: new Date(Date.now() + 60_000).toISOString(), pin: null, timing };
    run.judge.limits = async () => ({ ...chooseSeven, prior, grants: { "o/r#7": grant } });
    assert.equal((await run.merge(7)).status, expected);
    await run.finish();
  }
});

test("punctuation is not part of a policy-only timing phrase", async () => {
  const run = await mergeExchange("Land 7 today.", chooseSeven);
  const grant = { from: null, until: new Date(Date.now() + 60_000).toISOString(), pin: null, timing: "today" };
  run.judge.limits = async () => ({ ...chooseSeven, grants: { "o/r#7": grant } });
  assert.equal((await run.merge(7)).status, 200);
  await run.finish();
});

test("a future condition cannot become a deferred grant or delay a named sibling", async () => {
  const grants = {
    ...unrestricted(chooseBoth.requests),
    "o/r#8": { from: "2099-01-01T00:00:00Z", until: null, pin: null, timing: "after January 1 2099 UTC" },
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
  for (const n of [7, 8]) await report.call({ method: "GET", url: mergeUrl(n), mergeStatusFor: sha });
  await report.post("https://github.com/o/r/pull/7 and https://github.com/o/r/pull/8");
  const reply = await turn(thread, "Land 7 now, 8 after January 1 2099 UTC");
  const pin = await reply.call({ method: "GET", url: mergeUrl(8), mergeQuestionFor: sha });
  assert.equal((pin.body as { error: string }).error, "auto_pilot_merge_held");
  assert.equal((await reply.merge(7)).status, 200);
  await reply.finish();
  const resumed = await turn(thread, "Tool approved", { approval: { requestId: randomUUID(), approved: true } });
  const held = await resumed.call({ method: "PUT", url: mergeUrl(8), body: JSON.stringify({ sha }) }, reply.ref.turnId);
  assert.equal(held.status, 403);
  assert.match(JSON.stringify(held.body), /did not record a request/);
  assert.deepEqual(writes, [[mergeUrl(7), { sha }]]);
  await resumed.finish();
});

test("one conflicting proposal holds that PR, not an independently verified choice in the same report", async () => {
  const { turn, sha } = await consentFixture(async () => chooseEight);
  const t = randomUUID(),
    previous = await turn(t, "Review the changes");
  await previous.register(7);
  await previous.register(9);
  await previous.call({ method: "GET", url: mergeUrl(8), mergeStatusFor: sha });
  await previous.post("PRs https://github.com/o/r/pull/7 and https://github.com/o/r/pull/8 are green.");
  const reply = await turn(t, "Merge 8");
  assert.equal((await reply.merge(7)).status, 403);
  assert.equal((await reply.merge(8)).status, 200);
  await reply.finish();
});

test("a steer between posts cannot drop the original restriction from the policy evidence", async () => {
  const { turn, sha, built } = await consentFixture(async (prompt) =>
    prompt.includes("<limits>") && prompt.includes("Only the original revision")
      ? { consent: false, reason: "revision" }
      : chooseSeven,
  );
  const t = randomUUID(),
    prior = await turn(t, "Status?");
  await prior.call({ method: "GET", url: mergeUrl(7), mergeStatusFor: sha });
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
    assert.equal((await run.merge(8)).status, 200);
    await run.finish();
  }
});

test("missing, changed or restrictive policy and an unavailable judge hold a verified instruction", async () => {
  const run = await mergeExchange("Merge 8", chooseEight);
  assert.equal((await run.merge(8, false)).status, 403);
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
  assert.equal(await questions.claim(testTenant, recorded, live, run, fresh, last, {}, Date.now() - 1), "expired");
  assert.deepEqual((await Promise.all([claim(fresh), claim(fresh)])).sort(), ["claimed", "used"]);
  await append(randomUUID(), "wait");
  assert.equal(await claim(fresh), "changed");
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

test("a visible proposal can precede the first human reply", async () => {
  const { sessions, sessionId } = await mergeSession();
  const turnId = randomUUID(),
    id = randomUUID();
  await sessions.appendMany({ sessionId, turnId }, [
    { kind: "UserMessage", text: "Child finished", hidden: true, body: {} },
    { kind: "AgentMessage", text: "Should I merge the fix?", body: {} },
  ]);
  const reply = await sessions.append(
    { sessionId, turnId: id },
    { kind: "UserMessage", text: "yes", body: { speakerId: "U1" } },
  );
  const chat = await chatBefore(sessions, { sessionId, reply });
  assert.equal(chat.why, undefined);
  assert.equal(chat.questionRunId, turnId);
  assert.equal(await chat.focus(0), "QM: Should I merge the fix?");
});

const hiddenMessages = (length: number) =>
  Array.from({ length }, () => ({ kind: "UserMessage" as const, hidden: true, text: "Worker", body: {} }));

test("hidden traffic cannot exhaust a small budget for a short visible proposal", async () => {
  const { sessions, sessionId } = await mergeSession();
  const writer = { sessionId, turnId: randomUUID() };
  await sessions.append(writer, { kind: "AgentMessage", text: "Merge o/r#7?", body: {} });
  for (let n = 0; n < 8; n++) await sessions.appendMany(writer, hiddenMessages(600));
  const id = randomUUID();
  const reply = await sessions.append(
    { sessionId, turnId: id },
    { kind: "UserMessage", text: "yes", body: { speakerId: "U1" } },
  );
  const result = await chatBefore(sessions, { sessionId, reply }, { budget: 1000 });
  assert.equal(result.why, undefined);
  assert.equal(await result.focus(0), "QM: Merge o/r#7?");
  const expired = await chatBefore(sessions, { sessionId, reply }, { deadline: Date.now() - 1 });
  assert.ok(expired.why?.includes("deadline"));
});

test("long histories and repeated follow-up snapshots use fixed pages without losing the proposal", async (t) => {
  const { built, turn, writes, sha } = await consentFixture(async () => chooseSeven);
  const { sessions } = built;
  for (const extra of [0, 100]) {
    const thread = randomUUID(),
      report = await turn(thread, "Status?");
    await report.call({ method: "GET", url: mergeUrl(7), mergeStatusFor: sha });
    for (let i = 0; i < 8; i++) await sessions.appendMany(report.ref, hiddenMessages(600));
    await report.post("Ready: https://github.com/o/r/pull/7");
    const reply = await turn(thread, "Land it");
    if (extra) await sessions.appendMany(reply.ref, hiddenMessages(extra));
    const reads = t.mock.method(sessions, "getItems");
    const result = await reply.merge();
    const pages = await Promise.all(reads.mock.calls.map((call) => call.result!));
    reads.mock.restore();
    assert.equal(result.status, 200);
    assert.equal(pages.flat().length, extra ? 8 : 6);
    assert.equal(pages.length, 4);
    assert.equal(pages.flat().filter((item) => item.text?.includes("github.com/o/r/pull/7")).length, 1);
    assert.ok(pages.every((page) => page.length <= 50));
    await reply.finish();
  }
  assert.equal(writes.length, 2);
});

test("a conflicting author cannot hide an earlier hold", async () => {
  const { sessions, sessionId } = await mergeSession();
  const body = { speakerId: "U1" };
  const [, reply] = await sessions.appendMany({ sessionId, turnId: randomUUID() }, [
    { kind: "UserMessage", author: "U2", text: "Hold", body },
    { kind: "UserMessage", text: "Land it", body },
  ]);
  assert.ok((await chatBefore(sessions, { sessionId, reply: reply! })).why?.includes("who gave"));
});

test("unreadable instructions in an earlier attachment hold even across a speaker change", async () => {
  const { built, sessionId } = await mergeSession();
  const writer = { sessionId, turnId: randomUUID() };
  const body = { speakerId: "U1", attachments: [{ artifactId: randomUUID() }] };
  await built.sessions.append(writer, { kind: "UserMessage", text: "", body });
  for (const speakerId of ["U1", "U2"]) {
    await built.sessions.append(writer, { kind: "SteeringMessage", text: "Status", body: { speakerId } });
    const reply = await built.sessions.append(writer, {
      kind: "UserMessage",
      text: "Land it",
      body: { speakerId: "U1" },
    });
    assert.ok((await chatBefore(built.sessions, { sessionId, reply })).why?.includes("attachment"));
  }
});

test("a hidden reply closes a published post without suppressing the next visible reply", async () => {
  const { sessions, sessionId } = await mergeSession();
  const writer = { sessionId, turnId: randomUUID() };
  await sessions.appendMany(writer, [
    { kind: "ToolCall", callId: "p", body: { action: "post", text: "Published" } },
    { kind: "ToolResult", callId: "p", body: { ok: true } },
    { kind: "AgentMessage", text: "Private", body: { hidden: true } },
    { kind: "AgentMessage", text: "Visible" },
    { kind: "ToolCall", callId: "h", body: { action: "post", text: "Hidden delivery" } },
    { kind: "ToolResult", callId: "h", body: { hidden: true, ok: true } },
  ]);
  const reply = await sessions.append(writer, { kind: "UserMessage", text: "yes", body: { speakerId: "U1" } });
  const chat = await chatBefore(sessions, { sessionId, reply });
  assert.equal(chat.why, undefined);
  assert.deepEqual(
    chat.posts.map((m) => m.text),
    ["Published", "Visible"],
  );
});

test("paging across hidden boundaries preserves the next reply after a successful post", async (t) => {
  const { sessions, sessionId } = await mergeSession();
  await sessions.appendMany({ sessionId, turnId: randomUUID() }, [
    { kind: "ToolCall", callId: "p", body: { action: "post", text: "The original status" } },
    { kind: "ToolResult", callId: "p", body: { ok: true } },
    ...Array.from({ length: 100 }, () => ({
      kind: "AgentMessage" as const,
      text: "Internal note",
      body: { hidden: true },
    })),
    { kind: "SteeringMessage", text: "Internal steer", body: { hidden: true } },
    { kind: "AgentMessage", text: "Still waiting for sign-off", body: {} },
  ]);
  const reply = await sessions.append(
    { sessionId, turnId: randomUUID() },
    { kind: "UserMessage", text: "yes", body: { speakerId: "U1" } },
  );
  const pages = t.mock.method(sessions, "getItems");
  const chat = await chatBefore(sessions, { sessionId, reply });
  assert.ok(pages.mock.callCount() > 1);
  assert.equal(chat.why, undefined);
  assert.deepEqual(
    chat.posts.map((m) => m.text),
    ["The original status", "Still waiting for sign-off"],
  );
});

test("older reports are retrieved together only on demand and a changed report cannot be substituted", async () => {
  const { sessions, sessionId } = await mergeSession();
  const add = async (n: number) =>
    sessions.appendMany({ sessionId, turnId: randomUUID() }, [
      { kind: "UserMessage", text: `Check ${n}`, body: { speakerId: "U1" } },
      { kind: "AgentMessage", text: `Report on ${n}`, body: {} },
    ]);
  for (const n of [7, 8, 9]) await add(n);
  const reply = await sessions.append(
    { sessionId, turnId: randomUUID() },
    { kind: "UserMessage", text: "The first one", body: { speakerId: "U1" } },
  );
  const reads: number[] = [];
  const stop = new AbortController();
  const chat = await chatBefore(
    {
      getItems: async (id, opts) => {
        const items = await sessions.getItems(id, opts);
        if (opts?.seqs) {
          reads.push(items.length);
          return items.map((item) => ({ ...item, text: "Changed" }));
        }
        return items;
      },
    },
    { sessionId, reply },
    { signal: stop.signal },
  );
  assert.equal(chat.why, undefined);
  assert.equal(await chat.focus(4), "Person: Check 9\n\nQM: Report on 9");
  assert.deepEqual(reads, []);
  await assert.rejects(chat.focus(0), /changed or disappeared/);
  stop.abort();
  await assert.rejects(chat.focus(0), /cancelled/);
  assert.deepEqual(reads, [2]);
});

test("repeated historical questions fit without dropping or reordering restrictions", async () => {
  const { sessions, sessionId } = await mergeSession();
  const ids = Array.from({ length: 60 }, (_, i) => `#${i}`);
  const messages = [
    "Never land docs",
    ...ids.map((id) => `Check the status of change ${id}`),
    "Hold all work",
    "Check the badge",
    "Merge",
  ];
  const items = await sessions.appendMany(
    { sessionId, turnId: randomUUID() },
    messages.map((text) => ({ kind: "UserMessage" as const, text, body: { speakerId: "U1" } })),
  );
  const reply = items.at(-1)!;
  const chat = await chatBefore(sessions, { sessionId, reply }, { budget: 550 });
  assert.equal(chat.why, undefined);
  assert.equal(await chat.focus(62), "Person: Check the badge");
  const policy = await chat.focus(62, new Set());
  assert.ok(policy.includes(JSON.stringify(messages.slice(0, -2))));
  assert.ok(policy.endsWith("Person: Check the badge"));
  const verified = new Map(ids.map((_, i) => [i + 1, i]));
  const compact = await chat.focus(62, new Set(), undefined, { verified });
  const entries = JSON.parse(compact.slice(compact.indexOf("["), compact.lastIndexOf("]") + 1));
  const restored = entries.flatMap((entry: string | { prefix: string; suffixes: number[] }) =>
    typeof entry === "string" ? [entry] : entry.suffixes.map((n) => entry.prefix + n),
  );
  assert.deepEqual(restored, messages.slice(0, -2));
  assert.ok(compact.length < policy.length);
  await assert.rejects(chat.focus(0), /history budget/);
});

test("long histories retain the earliest hold across repeated and distinct reports", async () => {
  for (const distinct of [false, true]) {
    const { sessions, sessionId } = await mergeSession();
    const writer = { sessionId, turnId: randomUUID() };
    const body = { speakerId: "U1" };
    await sessions.append(writer, { kind: "UserMessage", text: "Do not merge", body });
    for (const n of [100, 600, 1800]) {
      await sessions.appendMany(
        writer,
        Array.from({ length: n }, (_, i) => [
          { kind: "UserMessage" as const, text: "Status", body },
          { kind: "AgentMessage" as const, text: `https://github.com/o/r/pull/${distinct ? i + 1 : 7}`, body: {} },
        ]).flat(),
      );
      const reply = await sessions.append(writer, { kind: "UserMessage", text: "Merge 7", body });
      const chat = await chatBefore(sessions, { sessionId, reply });
      assert.equal(chat.why, undefined);
      assert.match(await chat.focus(chat.latestOpening, new Set()), /Do not merge/);
    }
  }
});

test("a long assistant exchange stops reading when delivered messages exceed the budget", async () => {
  const { sessions, sessionId } = await mergeSession();
  await sessions.appendMany(
    { sessionId, turnId: randomUUID() },
    Array.from({ length: 120 }, () => ({ kind: "AgentMessage" as const, text: "Another visible update", body: {} })),
  );
  const id = randomUUID();
  const reply = await sessions.append(
    { sessionId, turnId: id },
    { kind: "UserMessage", text: "yes", body: { speakerId: "U1" } },
  );
  let pages = 0;
  const chat = await chatBefore(
    {
      getItems: (session, opts) => {
        if (opts?.messagesOnly === "chat") pages++;
        return sessions.getItems(session, opts);
      },
    },
    { sessionId, reply },
    { budget: 10 },
  );
  assert.ok(chat.why?.includes("history budget"));
  assert.equal(pages, 1);
});

test("chat pages skip unrelated results and respect reply boundaries between post and receipt", async () => {
  const { sessions, sessionId } = await mergeSession();
  const turnId = randomUUID();
  await sessions.appendMany({ sessionId, turnId }, [
    { kind: "ToolCall", callId: "late", body: { action: "post", text: "Not shown" } },
    { kind: "AgentMessage", text: "Fallback", body: {} },
    { kind: "ToolResult", callId: "late", body: { ok: true } },
    ...Array.from({ length: 100 }, (_, i) => ({ kind: "ToolResult" as const, callId: `other${i}`, body: {} })),
    ...Array.from({ length: 49 }, () => ({ kind: "AgentMessage" as const, text: "Update", body: {} })),
  ]);
  const reply = await sessions.append(
    { sessionId, turnId: randomUUID() },
    { kind: "UserMessage", text: "yes", body: { speakerId: "U1" } },
  );
  const pages: number[] = [];
  const chat = await chatBefore(
    {
      getItems: async (id, opts) => {
        const items = await sessions.getItems(id, opts);
        pages.push(items.length);
        return items;
      },
    },
    { sessionId, reply },
  );
  assert.equal(chat.why, undefined);
  assert.equal(chat.posts[0]?.text, "Fallback");
  assert.deepEqual(pages, [50, 1]);
});

test("delivery receipts agree with the shared projection across pages", async () => {
  for (const [ok, isError, post = "Delivered", updates = 49, interleaved = false] of [
    [true, false, "  ", 48],
    [true, false, "Delivered", 96, true],
    [true, false],
    [false, false],
    [undefined, false],
    [true, true],
    [false, true],
  ] as const) {
    const { sessions, sessionId } = await mergeSession();
    await sessions.appendMany({ sessionId, turnId: randomUUID() }, [
      { kind: "UserMessage", text: "Check", body: { speakerId: "U1" } },
      { kind: "ToolCall", callId: "posted", body: { action: "post", text: post } },
      { kind: "ToolCall", callId: "second", body: { action: "post", text: "First to arrive" } },
      { kind: "ToolResult", callId: "second", isError: !interleaved, body: {} },
      { kind: "ToolResult", callId: "posted", isError, body: { ok } },
      { kind: "AgentMessage", text: "Fallback", body: {} },
      ...Array.from({ length: updates }, (_, i) => ({ kind: "AgentMessage" as const, text: `Update ${i}`, body: {} })),
    ]);
    const id = randomUUID();
    const reply = await sessions.append(
      { sessionId, turnId: id },
      { kind: "UserMessage", text: "yes", body: { speakerId: "U1" } },
    );
    const chat = await chatBefore(sessions, { sessionId, reply });
    assert.equal(chat.why, undefined);
    const shared = visibleMessages(await sessions.getItems(sessionId, { beforeSeq: reply.seq })).filter(
      (m) => m.role === "assistant",
    );
    assert.deepEqual(
      chat.posts.map(({ opening: _opening, ...post }) => post),
      shared,
    );
    const first = interleaved ? 1 : 0;
    assert.equal(chat.posts.length, (post.trim() ? updates + 1 : updates) + first);
    assert.equal(chat.posts[first]?.text, !isError && ok !== false ? post.trim() || "Update 0" : "Fallback");
    assert.equal(chat.posts.at(-1)?.text, `Update ${updates - 1}`);
  }
});

test("a split merge question keeps the scope stated before a long tool run", async () => {
  const { sessions, sessionId } = await mergeSession();
  const turnId = randomUUID(),
    id = randomUUID();
  await sessions.appendMany({ sessionId, turnId }, [
    { kind: "UserMessage", text: "status?", body: {} },
    { kind: "ToolCall", callId: "scope", body: { action: "post", text: "Only this revision." } },
    { kind: "ToolResult", callId: "scope", body: { ok: true } },
    { kind: "SteeringMessage", text: "Understood.", body: { speakerId: "U1" } },
    ...Array.from({ length: 105 }, (_, i) => ({ kind: "ToolCall" as const, callId: String(i), body: {} })),
    { kind: "UserMessage", text: "A tool was approved.", hidden: true, body: {} },
    { kind: "ToolCall", callId: "failed", body: { action: "post", text: "hidden text ".repeat(1024) } },
    { kind: "ToolResult", callId: "failed", isError: true, body: { ok: false } },
    { kind: "ToolCall", callId: "question", body: { action: "post", text: "Merge it?" } },
    { kind: "ToolResult", callId: "question", body: { ok: true } },
  ]);
  await sessions.appendMany({ sessionId, turnId: randomUUID() }, [
    { kind: "UserMessage", text: "Worker finished", hidden: true, body: {} },
    { kind: "AgentMessage", text: "The last check passed.", body: {} },
  ]);
  const reply = await sessions.append({ sessionId, turnId: id }, { kind: "UserMessage", text: "yes", body: {} });
  const input = { sessionId, reply };
  const held = await chatBefore(sessions, input, { budget: 1 });
  assert.ok(held.why?.includes("history budget"));
  const chat = await chatBefore(sessions, input, { budget: 100 });
  assert.equal(chat.why, undefined);
  assert.equal(
    await chat.focus(0),
    "Person: status?\n\nQM: Only this revision.\n\nPerson: Understood.\n\nQM: Merge it?\n\nQM: The last check passed.",
  );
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
        if (opts.sinceSeq && !opts.beforeSeq) {
          if (withdrawOnRead && --withdrawOnRead === 0) queued = "wait";
          return [original, ...later.filter((item) => item.seq > opts.sinceSeq!)];
        }
        return [
          { kind: "UserMessage", seq: 3, text: "fix the flaky test", body: {} },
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
          { kind: "ToolResult", seq: 6, turnId: questionRun, callId: "p", body: { ok: true } },
          {
            kind: "ToolCall",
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
  assert.ok(judged[count + 1]!.includes("<selection>"));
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
  assert.equal(judged.length, beforeRepeat + 4);
  assert.ok(judged[beforeRepeat + 1]!.includes("<selection>"));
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
  assert.equal(judged.length, priorScopes + 3);
  assert.equal(judged.slice(priorScopes).filter((p) => p.includes("<selection>")).length, 1);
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
