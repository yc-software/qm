import { indexChoices } from "./merge-choices.ts";
import { numericChoice, type Presentation, reportLabel } from "./merge-references.ts";
import { reportSlots } from "./merge-evidence.ts";
import { hashId } from "../util/crypto.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import type { Run } from "../runs/run-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { swallow } from "../util/errors.ts";
import { delegationBatch, liveBrokerRun, originalChatReply } from "./broker-chat-run.ts";
import { chatBefore } from "./merge-chat.ts";
import { pullRef, sameRange, type ReviewedTarget } from "./merge-gate.ts";
import { MergeDecisionError, mergeIntent } from "./merge-intent.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";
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
    return (
      await delegationBatch(tenant, deps, [live.id], Math.min(live.leaseExpiresAt!, claims.exp || Infinity))
    ).evidence(live, chatReplyRunId);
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
  deps: ExchangeStores & { sessions: Parameters<typeof chatBefore>[1] },
  questions: MergeQuestionStore,
  ask: MergeReviewers,
  replied: Run,
  message: Parameters<typeof chatBefore>[2],
  deadline: number,
  signal?: AbortSignal,
) {
  const policy = await ask.policy(signal);
  if (!policy?.budget)
    return { ok: false, why: "no verification history budget is available for the policy model" } as const;
  const chat = await chatBefore(tenant, deps.sessions, message, {
    budget: policy.budget,
    deadline,
    signal,
    workers: ask.workers,
  });
  if (chat.why !== undefined) return { ok: false, why: chat.why } as const;
  if (chat.posts.some((post) => !(post.deliveredAt <= replied.createdAt)))
    return { ok: false, why: "a message was delivered after the reply was submitted" } as const;
  const evidence = await visibleEvidence(tenant, deps, questions, chat, replied, deadline, signal);
  if (typeof evidence === "string") return { ok: false, why: evidence } as const;
  return {
    ok: true,
    chat,
    evidence,
    intent: mergeIntent(tenant, questions, policy.ask, replied, evidence),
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
  deadline: number,
  signal?: AbortSignal,
) {
  const party = { actorId: replied.request.actor.id, threadRef: replied.sessionId };
  const visible = new Set(chat.posts.flatMap((m) => (m.turnId ? [m.turnId] : [])));
  const { chain, evidence } = await delegationBatch(tenant, deps, [...visible], deadline, signal);
  const origins = new Map<string, string>();
  for (const run of chain) {
    if (!visible.has(run.id) || run.sessionId !== party.threadRef || run.request.actor.id !== party.actorId) continue;
    const parent = await evidence(run);
    if (parent) origins.set(run.id, parent.id);
  }
  const at = new Map<string, number>();
  const openings = new Map<string, number>();
  const subjects = new Map<string, string>();
  for (const { sourceSeq, turnId, createdAt, opening } of chat.posts) {
    if (!turnId) continue;
    const origin = origins.get(turnId);
    const links = chat.links.get(sourceSeq)!;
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
  let latest = rows.length ? 0 : chat.latestOpening,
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
  const reportsFor = (refs: ReadonlySet<string>) => {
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
    return selected;
  };
  const reports = new Map<number, string[]>();
  const members = new Map<number, Set<string>>();
  const include = (opening: number, ref: string, receipt = false) => {
    const refs = reports.get(opening) ?? [];
    const seen = members.get(opening) ?? new Set<string>();
    if (!receipt || !seen.has(ref)) refs.push(ref);
    reports.set(opening, refs);
    members.set(opening, seen.add(ref));
  };
  for (const { sourceSeq, opening } of chat.posts) for (const ref of chat.links.get(sourceSeq)!) include(opening, ref);
  for (const row of rows) include(openings.get(row.key)!, pullRef(row).toLowerCase(), true);
  const ordered = new Map([...reports].sort(([a], [b]) => a - b));
  const proposed = proposals[0] && pullRef(proposals[0]).toLowerCase();
  const unique =
    proposed && proposals.every((p) => pullRef(p).toLowerCase() === proposed && !p.ambiguous) ? proposed : undefined;
  const revision = () => {
    if (!unique || !ranges.has(unique)) return;
    const prior = proposals[0];
    if (proposalAt === latest) return { ref: unique, disclosure: prior?.disclosure };
    const current = bindings.get(unique);
    if (
      current?.opening === latest &&
      current.status &&
      prior?.disclosure &&
      current.status.sha !== prior.sha &&
      disclosures.get(unique)?.size === 1
    )
      return { ref: unique, disclosure: prior.disclosure };
    return;
  };
  const choices = indexChoices(replied.request.text, ordered, latest, revision());
  const referenced = reportsFor(choices.named);
  const comparison = new Set(ordered.keys());
  const selected = choices.scope && [...comparison][choices.scope.index];
  const presentation = (expanded: boolean, description?: string): Presentation => {
    const focused = (opening: number) =>
      selected !== undefined
        ? opening === selected
        : opening >= latest || (expanded ? comparison : referenced).has(opening);
    if (choices.qualified && chat.truncated)
      throw new MergeDecisionError("cannot verify presentation: incomplete delivery history");
    const ambiguous = new Set(rows.filter((row) => row.ambiguous).map((row) => openings.get(row.key)!));
    if (!choices.qualified && [...ambiguous].some(focused))
      throw new MergeDecisionError("cannot verify presentation: conflicting receipt");
    const receipts = new Map(rows.map((row) => [row.key, row]));
    const shown = new Map<number, (string | undefined)[]>();
    for (const post of chat.posts) {
      const { opening, sourceSeq, turnId } = post;
      if (selected !== undefined && opening < selected && !choices.scope?.latest && !comparison.has(opening)) {
        if (numericChoice(chat.focusedText(post)).mentions.some((m) => !m.bare))
          throw new MergeDecisionError("cannot verify presentation: missing report reference");
      }
      if ((selected !== undefined || !choices.qualified) && !focused(opening)) continue;
      if (ambiguous.has(opening)) {
        shown.set(opening, []);
        continue;
      }
      const mentioned = new Set<number | undefined>();
      const exact = new Set<number>();
      const label = (index: number | undefined, text: string) => {
        const normalized = reportLabel(text);
        if (` ${normalized} `.includes(` ${description} `)) mentioned.add(index);
        if (index !== undefined && normalized === description) exact.add(index);
      };
      const slots = reportSlots(chat.focusedText(post), description ? label : undefined);
      if (!slots) throw new MergeDecisionError("cannot verify presentation: ambiguous report slots");
      if (!slots.length) continue;
      const links = chat.links.get(sourceSeq)!;
      if (!turnId || !links.length)
        throw new MergeDecisionError("cannot verify presentation: missing report reference");
      if (shown.has(opening) || links.length !== reports.get(opening)?.length)
        throw new MergeDecisionError("cannot verify presentation: link inventory mismatch");
      const origin = origins.get(turnId) ?? turnId;
      const seen = new Set<string>();
      const eligible = slots.map((ref, index) => {
        if (!ref || seen.has(ref)) return undefined;
        seen.add(ref);
        if (description && (mentioned.size !== 1 || !exact.has(index))) return undefined;
        const binding = bindings.get(ref);
        if (slots[index + 1] === ref || !binding || binding.conflict) return undefined;
        const matches = (key: string) => {
          const row = receipts.get(key);
          return (
            row && openings.get(key) === opening && pullRef(row).toLowerCase() === ref && sameRange(row, binding.range)
          );
        };
        return [turnId, origin].some((id) => matches(contextKey(id, ref)) || matches(questionKey(id)))
          ? ref
          : undefined;
      });
      shown.set(opening, eligible);
    }
    if ([...comparison].some((opening) => focused(opening) && !shown.has(opening)))
      throw new MergeDecisionError("cannot verify presentation: registered report missing");
    if (selected !== undefined) return Array.from(comparison, (opening) => shown.get(opening) ?? []);
    if (expanded && !choices.qualified) shown.delete(latest);
    return [...shown.values()];
  };
  return {
    proposals,
    ranges,
    reportedCheck(quote: string, refs: ReadonlySet<string>) {
      return chat.posts.some((post) => {
        const turn = post.turnId;
        if (!turn || !chat.focusedText(post).includes(quote)) return false;
        const linked = new Set(chat.links.get(post.sourceSeq));
        for (const ref of refs) {
          const bound = bindings.get(ref);
          if (
            !bound?.status ||
            bound.conflict ||
            bound.opening !== post.opening ||
            !linked.has(ref) ||
            bound.status.key !== contextKey(turn, ref) ||
            bound.status.at > post.createdAt
          )
            return false;
        }
        return refs.size > 0;
      });
    },
    context: (refs: ReadonlySet<string>, expanded = false) =>
      chat.focus(latest, reportsFor(refs), expanded ? comparison : referenced),
    async dialogue(expanded = false) {
      const text = choices.qualified
        ? await chat.focus(0)
        : await chat.focus(latest, undefined, expanded ? comparison : referenced, { comparison: expanded });
      const displayed = choices.qualified && !choices.named.size ? presentation(expanded) : undefined;
      return { text, order: (label?: string) => (!label && displayed ? displayed : presentation(expanded, label)) };
    },
    complete: ![...comparison].some((opening) => opening < latest && !referenced.has(opening)),
    choices,
    fingerprint: hashId([chat.fingerprint, JSON.stringify(rows)], 64),
    questionRunId: chat.questionRunId,
    target(ref: string) {
      const b = bindings.get(ref);
      if (!b) return;
      if (b.conflict) return "conflicting registrations for this PR";
      const proposal = b.opening === proposalAt ? b.proposal : undefined;
      if (!proposal && !b.status) return;
      return {
        proposal,
        status: b.status,
        unique: !!proposal && unique === ref,
        required: [...(disclosures.get(ref) ?? [])].join("\n"),
      };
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
