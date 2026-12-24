import { marked } from "marked";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import type { Run } from "../runs/run-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { swallow } from "../util/errors.ts";
import { delegationBatch, liveBrokerRun, originalChatReply } from "./broker-chat-run.ts";
import { chatBefore, references } from "./merge-chat.ts";
import { pullRef, sameRange, type ReviewedTarget } from "./merge-gate.ts";
import { mergeIntent } from "./merge-intent.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";
import { isPullKey } from "./pull-watch.ts";
import type { MergeReviewers } from "./service.ts";

type Exchange = Extract<Awaited<ReturnType<typeof chatBefore>>, { posts: unknown }>;
type Receipt = Exclude<Awaited<ReturnType<MergeQuestionStore["bindings"]>>, string>[number];
type ExchangeStores = Parameters<typeof delegationBatch>[1];

export const questionKey = (id: string) => `chat-pr-question:${id}`;

function contextKey(runId: string, ref: string) {
  return `chat-pr-context:${runId}:${ref.toLowerCase()}`;
}

export async function recordMergeContext(
  tenant: Tenant,
  questions: MergeQuestionStore,
  deps: ExchangeStores & { runs: Parameters<typeof liveBrokerRun>[0] },
  claims: CapabilityClaims,
  context: ReviewedTarget | (() => Promise<ReviewedTarget | undefined>),
) {
  const { chatReplyRunId, actorId } = claims;
  if (!claims.autoPilot || !chatReplyRunId) return;
  const source = async () => {
    const live = await liveBrokerRun(deps.runs, claims);
    if (!live || live.request.approval) return;
    if (live.id === chatReplyRunId) return originalChatReply(deps.runs, live, chatReplyRunId);
    return (await delegationBatch(tenant, deps, [live.id])).evidence(live, chatReplyRunId);
  };
  const original = await source();
  if (!original) return;
  const target = typeof context === "function" ? await context() : context;
  if (!target || (typeof context === "function" && (await source())?.sessionId !== original.sessionId)) return;
  const key = contextKey(original.id, pullRef(target));
  if (!(await questions.record(tenant, { key, actorId, threadRef: original.sessionId, ...target })))
    swallow("auto-pilot: conflicting PR context", key);
}

export async function readExchange(
  tenant: Tenant,
  deps: ExchangeStores & { sessions: Parameters<typeof chatBefore>[0] },
  questions: MergeQuestionStore,
  ask: MergeReviewers,
  replied: Run,
  message: Parameters<typeof chatBefore>[1],
  deadline: number,
) {
  const budget = await ask.historyBudget();
  if (!budget) return { ok: false, why: "no verification history budget is available for the policy model" } as const;
  const chat = await chatBefore(deps.sessions, message, { deadline });
  if (chat.why) return { ok: false, why: chat.why } as const;
  const evidence = await visibleEvidence(tenant, deps, questions, chat, replied);
  if (typeof evidence === "string") return { ok: false, why: evidence } as const;
  return {
    ok: true,
    chat,
    evidence,
    intent: mergeIntent(tenant, questions, ask.policy, replied, { ...evidence, budget }),
  } as const;
}

interface Binding {
  opening: number;
  range: Receipt;
  conflict: boolean;
  proposal?: Receipt;
  status?: Receipt;
}

async function visibleEvidence(
  tenant: Tenant,
  deps: ExchangeStores,
  questions: MergeQuestionStore,
  chat: Exchange,
  replied: Run,
) {
  const party = { actorId: replied.request.actor.id, threadRef: replied.sessionId };
  const visible = new Set(chat.posts.flatMap((m) => (m.turnId ? [m.turnId] : [])));
  const { chain, evidence } = await delegationBatch(tenant, deps, [...visible]);
  const origins = new Map<string, string>();
  for (const run of chain) {
    if (!visible.has(run.id) || run.sessionId !== party.threadRef || run.request.actor.id !== party.actorId) continue;
    const parent = await evidence(run);
    if (parent) origins.set(run.id, parent.id);
  }
  const at = new Map<string, number>();
  const openings = new Map<string, number>();
  const subjects = new Map<string, string>();
  for (const { text, turnId, createdAt, opening } of chat.posts) {
    if (!turnId || !(createdAt <= replied.createdAt)) continue;
    const origin = origins.get(turnId);
    const links = linkedPulls(text);
    const start = openings.get(questionKey(origin ?? turnId)) ?? opening;
    for (const id of origin ? [turnId, origin] : [turnId]) {
      at.set(questionKey(id), createdAt);
      openings.set(questionKey(id), start);
      for (const ref of links) {
        const key = contextKey(id, ref);
        subjects.set(key, ref);
        at.set(key, createdAt);
        openings.set(key, start);
      }
    }
  }
  const rows = await questions.bindings(tenant, at, party);
  if (typeof rows === "string") return rows;
  const bindings = new Map<string, Binding>();
  const disclosures = new Map<string, Set<string>>();
  let latest = 0,
    proposalAt = -1;
  for (const record of rows) {
    const ref = pullRef(record).toLowerCase(),
      opening = openings.get(record.key)!;
    const prior = bindings.get(ref);
    const current: Binding = prior?.opening === opening ? prior : { opening, range: record, conflict: false };
    latest = Math.max(latest, opening);
    current.conflict ||= !!record.ambiguous || !sameRange(current.range, record);
    if (subjects.has(record.key)) {
      if (subjects.get(record.key) !== ref) return "the registered status belongs to a different PR";
      current.status = record;
    } else {
      proposalAt = Math.max(proposalAt, opening);
      if (current.proposal && current.proposal.disclosure !== record.disclosure) current.conflict = true;
      current.proposal = record;
      if (record.disclosure) {
        const pending = disclosures.get(ref) ?? new Set<string>();
        for (const change of record.disclosure.split("\n")) pending.add(change);
        disclosures.set(ref, pending);
      }
    }
    bindings.set(ref, current);
  }
  const proposals = rows.filter((row) => !subjects.has(row.key) && openings.get(row.key) === proposalAt);
  const ranges = new Map<string, { base: string; head: string }>();
  for (const [ref, b] of bindings) if (!b.conflict) ranges.set(ref, { base: b.range.from, head: b.range.sha });
  const context = (refs: ReadonlySet<string>, expanded = false) => {
    if (expanded) return chat.text;
    const selected = new Set<number>();
    for (const row of rows) {
      const ref = pullRef(row).toLowerCase();
      const opening = openings.get(row.key)!;
      const current = bindings.get(ref)!;
      if (
        refs.has(ref) &&
        (row.disclosure || opening === current.opening || (opening === proposalAt && sameRange(row, current.range)))
      )
        selected.add(opening);
    }
    return chat.focus(latest, selected);
  };
  const choices = new Set<string>();
  for (const [key, ref] of subjects) if (openings.get(key) === latest) choices.add(ref);
  for (const row of proposals) if (proposalAt === latest) choices.add(pullRef(row).toLowerCase());
  const last = chat.posts.at(-1)?.opening;
  const clarification =
    last !== undefined && last > latest
      ? references(
          chat.posts
            .filter((m) => m.opening === last)
            .map((m) => m.text)
            .join("\n"),
        )
      : undefined;
  const clarified = [...choices].filter((ref) => clarification?.has(ref.split("#")[1]!));
  const cited = new Set<number>();
  for (const { range, opening } of bindings.values()) {
    if (opening < latest && chat.references.has(String(range.number))) cited.add(opening);
  }
  return {
    proposals,
    ranges,
    context,
    dialogue: chat.focus(latest, cited.size ? cited : undefined),
    needsSelection(requests: readonly string[], expanded: boolean) {
      if (requests.every((ref) => chat.references.has(ref.split("#")[1]!))) return false;
      if (requests.length !== 1) return true;
      const [ref] = requests;
      if (clarified.length === 1 && clarified[0] === ref) return false;
      if (proposalAt === latest && proposals.length === 1 && pullRef(proposals[0]!).toLowerCase() === ref) return false;
      return expanded ? bindings.size > 1 : choices.size > 1 || !choices.has(ref!);
    },
    transcript: chat.text,
    questionRunId: chat.questionRunId,
    target(ref: string) {
      const b = bindings.get(ref);
      if (!b) return;
      if (b.conflict) return "conflicting registrations for this PR";
      const proposal = b.opening === proposalAt ? b.proposal : undefined;
      if (!proposal && !b.status) return;
      const unique = !!proposal && proposals.every((p) => pullRef(p).toLowerCase() === ref && !p.ambiguous);
      return { proposal, status: b.status, unique, required: [...(disclosures.get(ref) ?? [])].join("\n") };
    },
  };
}

export async function requestEvidence(
  tenant: Tenant,
  questions: MergeQuestionStore,
  recorded: Receipt | undefined,
  resumeAt: number | undefined,
  replied: Run,
  target: ReviewedTarget,
) {
  if (!recorded) return "no verified status for this person, conversation and PR";
  const { at: _at, ...binding } = recorded;
  const request = { ...binding, key: `chat-pr-request:${replied.id}:${pullRef(target).toLowerCase()}` };
  if (resumeAt !== undefined) {
    const receipt = await questions.matches(tenant, request, resumeAt);
    if (!receipt || typeof receipt === "string")
      return receipt ?? "the original turn did not record a request for this PR";
    if (!sameRange(receipt, recorded)) return "the verified PR changed since the request";
  }
  return { recorded, save: async () => resumeAt !== undefined || questions.record(tenant, request) };
}

function linkedPulls(text: string) {
  const links = new Set<string>();
  marked.walkTokens(marked.lexer(text), (token) => {
    if (token.type !== "link" || !token.text.trim()) return;
    const url = URL.parse(token.href);
    if (url?.origin !== "https://github.com") return;
    const [, owner, repo, resource, number, extra] = url.pathname.toLowerCase().split("/");
    if (resource !== "pull" || !number || extra !== undefined) return;
    const ref = `${owner}/${repo}#${number}`;
    if (isPullKey(`github.com/${ref}`)) links.add(ref);
  });
  return links;
}
