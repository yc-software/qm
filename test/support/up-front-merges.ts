import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { fakeRes } from "./route-response.ts";
import { clearedReview, githubPull, gitlabMergeRequest } from "./reviewed-pull.ts";
import { buildApp, signedConfig } from "./orchestrator-app.ts";
import { testMap } from "./test-database.ts";
import { testTenant } from "./test-tenant.ts";
import { createControlService } from "../../src/api/control-service.ts";
import type { BrokerFetch } from "../../src/api/credential-broker.ts";
import { credentialRoutes } from "../../src/api/routes/credentials.ts";
import type { ApiCtx } from "../../src/api/routes/route.ts";
import { readApprovalPolicy } from "../../src/auto-pilot/approval-policy.ts";
import { fullAutonomyKey } from "../../src/auto-pilot/full-autonomy.ts";
import type { MergeQuestionStore } from "../../src/auto-pilot/merge-questions.ts";
import { ReviewTooLarge } from "../../src/auto-pilot/service.ts";
import { orgScope } from "../../src/config.ts";
import { credentialHandle } from "../../src/credentials/keychain.ts";
import { createPostgresMap } from "../../src/persistence/durable-map.ts";
import { createPgPool } from "../../src/persistence/pg-pool.ts";
import type { Run } from "../../src/runs/run-store.ts";
import { createSessionMailbox, type SessionMessage } from "../../src/sessions/session-mailbox.ts";
import { USER_STOP } from "../../src/sessions/session-syscalls.ts";
import { wakeOwnParent } from "../../src/sessions/subagent-mail.ts";
import { scopeId } from "../../src/types.ts";

export const MERGE_REQUEST = "Build it and merge it when green";
export type Kickoff = Awaited<ReturnType<Awaited<ReturnType<typeof upFrontMerges>>["kickoff"]>>;

export async function upFrontMerges(t: TestContext) {
  const config = signedConfig();
  const built = buildApp(config);
  const pool = createPgPool(config.databaseUrl!);
  const db = pool.forTenant(testTenant);
  const actor = { id: "U1", type: "internal" as const },
    scope = scopeId("personal", actor.id),
    sha = "c".repeat(40),
    from = "a".repeat(40);
  const secret = { ownerId: actor.id, service: "github", secret: "ghp-owner-token", envKey: "GITHUB_TOKEN" };
  const github = credentialHandle(await built.keychain!.save(secret));
  const theirs = credentialHandle(await built.keychain!.save({ ...secret, ownerId: "U2" }));
  const gitlab = credentialHandle(
    await built.keychain!.save({ ...secret, service: "gitlab", secret: "glpat-owner", envKey: "GITLAB_TOKEN" }),
  );
  const review = (await clearedReview(sha, from).get(sha))!;
  const world: {
    number: number;
    within: unknown;
    readable: boolean;
    tooLong: number;
    queued: boolean;
    judged: number;
    drafted: boolean;
    lost: boolean;
    autonomous: boolean;
    woken: false | "job" | "helper" | "secret" | "stranger" | "both";
    onGitLab: boolean;
    late: boolean;
    forked: boolean;
    turnedAway: boolean;
    steered: boolean;
    enrolled?: unknown;
    compared?: string;
    aged?: string | undefined;
    reviewing?: (() => Promise<unknown>) | undefined;
    claiming?: (() => Promise<unknown>) | undefined;
    lateLink?: (() => Promise<unknown>) | undefined;
  } = {
    number: 0,
    within: true,
    readable: true,
    tooLong: Infinity,
    queued: false,
    judged: 0,
    drafted: false,
    lost: false,
    autonomous: false,
    woken: false,
    onGitLab: false,
    late: false,
    forked: false,
    turnedAway: false,
    steered: false,
  };
  await built.featureFlags.setEnabled("auto_pilot", scope, true, actor.id);
  await built.uiState.put(fullAutonomyKey(actor.id), { value: true, updatedAt: Date.now() });
  let count = 0;
  let writes = 0;
  const questions = built.mergeQuestions!;
  const mergeQuestions: MergeQuestionStore = {
    ...questions,
    claim: async (...evidence) => {
      await world.claiming?.();
      return questions.claim(...evidence);
    },
    matches: async (...asked) => {
      const found = await questions.matches(...asked);
      if (!world.lost) await world.lateLink?.();
      return found;
    },
    link: async (...opening) => {
      if (world.lost) {
        world.lateLink = () => questions.link(...opening);
        throw new Error("write failed");
      }
      return questions.link(...opening);
    },
  };
  const { getItems } = built.sessions;
  t.mock.method(built.sessions, "getItems", async (...read: Parameters<typeof getItems>) =>
    (await getItems(...read)).map((item) =>
      item.turnId === world.aged ? { ...item, createdAt: item.createdAt - 8 * 24 * 60 * 60_000 } : item,
    ),
  );
  const gitlabAnswer = (url: string) => {
    const project = {
      source_project_id: world.forked ? 4 : 3,
      target_project_id: 3,
      references: { full: `g/sub/r!${world.number}` },
    };
    const mr = { iid: world.number, sha, state: "opened", draft: world.drafted, target_branch: "main", ...project };
    if (url.endsWith("/graphql")) {
      const sourceProject = { fullPath: world.forked ? "me/r" : "g/sub/r" };
      return gitlabMergeRequest(sha, { sourceBranch: `b${world.number}`, sourceProject });
    }
    if (url.includes("/merge_base?")) return { id: from };
    const diffs = [{ old_path: "a.ts", new_path: "a.ts", new_file: true, diff: "+1" }];
    if (url.includes("/compare?")) return { diffs, compare_timeout: false };
    return /merge_requests/.test(url) ? mr : { merge_method: "ff" };
  };
  const upstream: BrokerFetch = async (url, init) => {
    if (init.method === "PUT") writes++;
    if (url.startsWith("https://gitlab.com/")) {
      const status = init.method === "POST" && url.endsWith("/merge_requests") ? 201 : 200;
      return { status, text: async () => JSON.stringify(gitlabAnswer(url)) };
    }
    if (init.method === "POST" && url.endsWith("/pulls")) {
      const repo = { full_name: "o/r" };
      const pull = { number: world.number, state: "open", draft: world.drafted, base: { repo }, head: { repo, sha } };
      return { status: 201, text: async () => JSON.stringify(pull) };
    }
    if (String(init.body).includes("enqueuePullRequest(")) {
      writes++;
      const data = { enqueuePullRequest: { mergeQueueEntry: { id: "entry" } } };
      return { status: 200, text: async () => JSON.stringify({ data }) };
    }
    const files = [{ filename: "a.ts", status: "added", patch: "+1" }];
    const compared = { merge_base_commit: { sha: from }, files };
    const pull = githubPull(sha, from, world.queued);
    Object.assign(pull.data.repository.pullRequest, {
      headRefName: `b${world.number}`,
      headRepositoryOwner: { login: "O" },
    });
    return { status: 200, text: async () => JSON.stringify(url.endsWith("/graphql") ? pull : compared) };
  };
  const ask = async (_: string, prompt: string) => {
    world.judged++;
    if (!world.readable) return { model: "test", answer: "unclear" };
    if (prompt.split(/Use (?:blue|red)/).length > world.tooLong) throw new ReviewTooLarge();
    let answer: object = {
      consent: prompt.includes("merge it when green"),
      requests: [`${world.onGitLab ? "g/sub/r!" : "o/r#"}${world.number}`],
    };
    const [, history = "[]"] = /<chat_before>\n(.*)\n<\/chat_before>/.exec(prompt) ?? [];
    if (prompt.includes("Opened for this request") && !/<reply>\n.*merge it when green/.test(prompt)) {
      const lines: [number, string, string][] = JSON.parse(history);
      const [asked] =
        lines.findLast(([, from, said]) => from === "person" && said.includes("merge it when green")) ?? [];
      answer = { ...answer, asked };
    } else answer = { ...answer, asked: "reply" };
    if (prompt.includes("maybe merge")) answer = { consent: "ask" };
    if (prompt.includes("<revisions>")) {
      world.compared = prompt;
      await world.reviewing?.();
    }
    if (prompt.includes("<revisions>")) answer = { routine: world.within, reason: "adds billing" };
    else if (prompt.includes("<pending>")) answer = { consent: !prompt.includes("hold off"), reason: "asked to hold" };
    if (prompt.startsWith("{")) world.enrolled = JSON.parse(prompt).mergeRequested;
    return { model: "test", answer: JSON.stringify(prompt.startsWith("{") ? { scope: "submit" } : answer) };
  };
  async function kickoff(text: string, tier: "low-risk" | "needs-human" = "needs-human", ...earlier: string[]) {
    const number = ++count;
    world.number = number;
    const forge = world.onGitLab
      ? { repo: "gitlab.com/g/sub/r", pulls: "https://gitlab.com/api/v4/projects/g%2Fsub%2Fr/merge_requests" }
      : { repo: "o/r", pulls: "https://api.github.com/repos/o/r/pulls" };
    const credential = world.onGitLab ? gitlab : github;
    const audience = { audienceScopeId: scope, internalAudience: true };
    const mode = world.autonomous ? { fullAutonomy: true as const } : {};
    const claims = { actorId: actor.id, scopeId: scope, personAuthority: true, autoPilot: true, ...mode, ...audience };
    const memory = { read: [scope, orgScope()] };
    const { revision } = await readApprovalPolicy(
      testTenant,
      forge.repo,
      claims as never,
      built.memory,
      built.config,
      memory,
    );
    const subject = { ...review.subject, repo: forge.repo } as typeof review.subject;
    const judged = { ...review, subject, approvalRevision: revision, tier: { ...review.tier!, decision: tier } };
    await built.autoPilotReviews!.put(sha, judged);
    const threadRef = randomUUID();
    const session = await built.sessions.getOrCreateByThread(threadRef, "dm", scope, undefined, "web");
    await built.sessions.addParticipant(session.id, actor.id);
    const act = (run: Run, lease: string, inThread: string) => {
      const call = async (body: object, chatReplyRunId?: string) => {
        const { res, out } = fakeRes();
        const by = run.request.actor.id;
        const held = by === actor.id ? credential : theirs;
        const capability = {
          ...claims,
          actorId: by,
          chatReplyRunId,
          memory,
          credentials: [held],
          threadRef: inThread,
          runId: run.id,
          runLeaseToken: lease,
        };
        await credentialRoutes[0]!.handle({
          tenant: testTenant,
          body: { credential: held, ...body },
          capability: { ...capability, exp: Date.now() + 60000 },
          res,
          req: {},
          app: built.app,
          deps: {
            ...built,
            crons: {
              ...built.crons,
              admitWatchWrite: async (...write: Parameters<typeof built.crons.admitWatchWrite>) =>
                !world.turnedAway && built.crons.admitWatchWrite(...write),
            },
            mergeQuestions,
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
    const typo = world.woken === "both" ? await queue("Fix a typo", {}, randomUUID()) : undefined;
    const second = typo ? { delegatingRunId: typo.run.id } : {};
    const first = await start(text);
    const create = { method: "POST", url: world.forked ? forge.pulls.replace("g%2Fsub%2Fr", "me%2Fr") : forge.pulls };
    if (world.steered) {
      const asking = (await queue("Fix a typo", {}, randomUUID())).run;
      const request = { ...first.run.request, delegatingRunId: asking.id, spawned: true } as never;
      await built.signals.send(first.run.id, { kind: "steer", text: "Also this", request });
    }
    if (world.woken || world.late) await first.finish();
    const colleague = world.woken === "secret" || world.woken === "stranger";
    const other = colleague ? { actor: { id: "U2", type: "internal" as const } } : {};
    const wake = { origin: { kind: "automation" }, continuesRunId: first.run.id, ...second, ...other };
    const job = world.woken === "helper" ? await queue("Job done", wake, `agent:main:subagent:${randomUUID()}`) : first;
    const helped = { origin: { kind: "automation" }, delegatingRunId: job.run.id };
    const opener = world.woken
      ? await start(
          "Job done",
          world.woken === "helper" ? helped : wake,
          world.woken === "secret" ? threadRef : `agent:main:subagent:${randomUUID()}`,
        )
      : first;
    const opened = await opener.call(
      { ...create, body: JSON.stringify({ [world.onGitLab ? "source_branch" : "head"]: `b${number}` }) },
      world.woken ? undefined : first.run.id,
    );
    const { watchId } = opened.body as { watchId: string };
    if (world.autonomous || world.tooLong === Infinity)
      assert.equal(
        !watchId,
        world.drafted || world.lost || !!world.woken || world.late || world.forked || world.steered,
        JSON.stringify(opened),
      );
    await (world.woken ? opener : first).finish();
    const put = {
      method: "PUT",
      url: `${forge.pulls}/${number}/merge`,
      body: JSON.stringify({ sha }),
    };
    const submit = async (turn: ReturnType<typeof act>, chatReplyRunId?: string) => {
      const before = writes;
      const answered = await turn.call(put, chatReplyRunId);
      assert.equal(writes, before + (answered.status === 200 ? 1 : 0), "only a merge reaches GitHub");
      return answered;
    };
    return {
      id: first.run.id,
      sessionId: session.id,
      run: first.run,
      before: before?.run,
      past,
      queue,
      start,
      say: async (said: string) => (await start(said)).finish(),
      live: async (said: string) => {
        const turn = await start(said);
        return (await submit(turn, turn.run.id)).status;
      },
      elsewhere: async () => {
        const other = randomUUID();
        const elsewhere = await built.sessions.getOrCreateByThread(other, "dm", scope, undefined, "web");
        await built.sessions.addParticipant(elsewhere.id, actor.id);
        return (await submit(await start("Check my PRs", {}, other))).status;
      },
      delegate,
      watchId,
      watchFrom: async (said: string) => {
        const other = await built.sessions.getOrCreateByThread(randomUUID(), "dm", scope, undefined, "web");
        await built.sessions.addParticipant(other.id, actor.id);
        await db.q(
          `UPDATE crons SET json = jsonb_set(json, '{sessionRef}', to_jsonb($3::text)) WHERE tenant_id = $1 AND id = $2`,
          [testTenant.id, watchId, other.threadRef],
        );
        const message = { kind: "UserMessage" as const, text: said, body: { speakerId: actor.id } };
        await built.sessions.append({ sessionId: other.id, turnId: randomUUID() }, message);
      },
      wake: async (_said?: string) => {
        const { child, request, run } = await delegate(first.run);
        const from = { ...request, runId: run.id };
        const mail = { ...built, mailbox: createSessionMailbox(testMap<SessionMessage>()), maxAttempts: 3 };
        await wakeOwnParent(mail, child.id, session, from, { id: child.id, text: "Checks are green" });
        const [queued] = await built.runs.inFlightForThread(threadRef);
        const woken = (await built.runs.claimById(queued!.id, "parent", 60000))!;
        return (await submit(act(woken, woken.leaseToken!, threadRef), first.run.id)).status;
      },
      watch: async (_said?: string, surface = "cron") => {
        const fire = await start(
          "Check",
          { surface, origin: { kind: "automation" } },
          `cron:${watchId}:fire:${randomUUID()}`,
        );
        const { status, body } = await submit(fire);
        await fire.finish();
        return status === 200
          ? "merged"
          : (body as { reason?: string; message: string }).reason || JSON.stringify(body);
      },
    };
  }
  const stop = async (run: Run) => {
    await built.signals.abort(testTenant, [{ runId: run.id, signal: { reason: USER_STOP } }], {
      in: run.sessionId,
      reason: USER_STOP,
    });
  };
  const stopQueued = async (run: { id: string }) => {
    await built.app.signalRun(testTenant, run.id, { kind: "abort" }, actor.id);
    assert.equal(await built.runs.get(run.id), null, "stopping a queued run deletes it");
  };
  const worked = async (delegated: Promise<{ child: { threadRef: string }; run: Run }>) => {
    const { child, run } = await delegated;
    await db.q("UPDATE runs SET status = 'done', returned_at = 1 WHERE tenant_id = $1 AND id = $2", [
      testTenant.id,
      run.id,
    ]);
    return { threadRef: child.threadRef, runId: run.id };
  };
  const forgetSignals = (run: { id: string }) =>
    db.q("DELETE FROM run_signals WHERE tenant_id = $1 AND run_id = $2", [testTenant.id, run.id]);
  const expire = () =>
    createPostgresMap<{ at: number }>(pool, "idempotency", [], { versioned: false }).deleteBefore("at", Date.now() + 1);
  return { built, world, kickoff, stop, stopQueued, worked, forgetSignals, expire };
}
