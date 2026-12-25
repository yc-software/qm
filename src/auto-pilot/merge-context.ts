import { indexChoices } from "./merge-choices.ts";
import { reportPresentation, type Exchange, type Receipt } from "./merge-presentation.ts";
import { steerKey } from "./merge-evidence.ts";
import { matchesUpdate, type ChatSignals, type currentInstruction } from "./merge-instruction.ts";
import { samePerson } from "../directory/person.ts";
import { hashId } from "../util/crypto.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import type { Run } from "../runs/run-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { swallow } from "../util/errors.ts";
import { delegationBatch, liveBrokerRun, originalChatReply } from "./broker-chat-run.ts";
import { chatBefore, interruptedReply } from "./merge-chat.ts";
import { pullRef, reviewedHead, sameRange, type ReviewedTarget } from "./merge-gate.ts";
import { mergeIntent } from "./merge-intent.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";
import type { MergeReviewers } from "./service.ts";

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
  deps: ExchangeStores & {
    sessions: Parameters<typeof chatBefore>[1];
    signals: ChatSignals;
    questions: MergeQuestionStore;
    reviews: Parameters<typeof reviewedHead>[1];
  },
  ask: MergeReviewers,
  replied: Run,
  message: ReturnType<typeof currentInstruction>,
  target: ReviewedTarget,
  deadline: number,
  signal?: AbortSignal,
) {
  const { questions } = deps;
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
  if (chat.late) return { ok: false, why: interruptedReply } as const;
  if (chat.steers.size) {
    const receipts = await deps.signals.steerReceipts(tenant, [...chat.steers.values()], signal);
    const matched = new Set<string>();
    for (const input of receipts) {
      const key = steerKey(input.runId, input.ts ?? "");
      const item = chat.steers.get(key);
      if (!item || matched.has(key) || !matchesUpdate(input, item, replied))
        return { ok: false, why: "the earlier steer does not match its receipt" } as const;
      matched.add(key);
    }
    if (matched.size !== chat.steers.size) return { ok: false, why: "missing earlier steering receipt" } as const;
  }
  const evidence = await visibleEvidence(tenant, deps, chat, replied, message, target, deadline, signal);
  if (typeof evidence === "string") return { ok: false, why: evidence } as const;
  const binding = evidence.target(pullRef(target).toLowerCase());
  if (typeof binding === "string") return { ok: false, why: binding } as const;
  return {
    ok: true,
    binding,
    linkReview: evidence.linkReview,
    evidence,
    intent: mergeIntent(tenant, questions, policy.ask, replied, evidence, message),
  } as const;
}

interface Binding {
  opening: number;
  range: Receipt;
  conflict: boolean;
  proposal?: Receipt;
  status?: Receipt;
}

type Party = Pick<Receipt, "actorId" | "threadRef">;
type EvidenceStores = ExchangeStores & { questions: MergeQuestionStore; reviews: Parameters<typeof reviewedHead>[1] };

async function verifiedOrigins(
  tenant: Tenant,
  deps: ExchangeStores,
  chat: Exchange,
  party: Party,
  deadline: number,
  signal?: AbortSignal,
) {
  const visible = new Set(chat.posts.flatMap((m) => (m.turnId ? [m.turnId] : [])));
  for (const id of chat.handbacks.keys()) visible.add(id);
  const { chain, evidence } = await delegationBatch(tenant, deps, [...visible], deadline, signal);
  const origins = new Map<string, string>();
  for (const run of chain) {
    if (!visible.has(run.id) || run.sessionId !== party.threadRef || run.request.actor.id !== party.actorId) continue;
    const handback = chat.handbacks.get(run.id);
    if (
      handback &&
      (run.turnUserSeq !== handback.seq ||
        run.request.text !== handback.text ||
        run.request.attachments?.length ||
        !(run.createdAt <= handback.createdAt))
    )
      return "the worker handback does not match its turn";
    const parent = await evidence(run);
    if (parent) origins.set(run.id, parent.id);
  }
  for (const id of chat.handbacks.keys()) if (!origins.has(id)) return "cannot verify who sent a worker handback";
  return origins;
}

async function linkedReview(
  tenant: Tenant,
  { questions, reviews }: EvidenceStores,
  party: Party,
  key: string,
  target: ReviewedTarget,
  issuedAt: number,
) {
  const status = await questions.matches(tenant, { key, ...party, ...target }, Date.now());
  if (typeof status === "string") return status;
  if (!status) return null;
  if (!sameRange(status, target)) return "the linked PR does not match the reviewed revision";
  const review = await reviewedHead(status, reviews);
  if (typeof review === "string") return review;
  const { record, subject } = review;
  if (
    record.id !== status.sha ||
    record.by !== party.actorId ||
    subject.from !== status.from ||
    !Number.isSafeInteger(record.at) ||
    record.at > issuedAt
  )
    return "the linked revision has no earlier accepted review by this person";
  return { status, record };
}

async function visibleEvidence(
  tenant: Tenant,
  deps: EvidenceStores,
  chat: Exchange,
  replied: Run,
  { at: issuedAt, text, direct, prior }: ReturnType<typeof currentInstruction>,
  target: ReviewedTarget,
  deadline: number,
  signal?: AbortSignal,
) {
  const party = { actorId: replied.request.actor.id, threadRef: replied.sessionId };
  const origins = await verifiedOrigins(tenant, deps, chat, party, deadline, signal);
  if (typeof origins === "string") return origins;
  const at = new Map<string, number>();
  const openings = new Map<string, number>();
  const subjects = new Map<string, string>();
  for (const { sourceSeq, turnId, createdAt, deliveredAt, opening } of chat.posts) {
    if (!turnId || !(deliveredAt <= issuedAt)) continue;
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
  const rows = await deps.questions.bindings(tenant, at, party);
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
  const linked = pullRef(target).toLowerCase();
  const existing = bindings.get(linked);
  const bound = existing?.status ?? (existing?.opening === proposalAt ? existing.proposal : undefined);
  const named = direct && !bound && !existing?.conflict && chat.literal.has(linked);
  const link = named
    ? await linkedReview(tenant, deps, party, contextKey(replied.id, linked), target, issuedAt)
    : undefined;
  if (typeof link === "string") return link;
  if (link === null)
    return "verify the linked PR and reviewed head with a read-only mergeQuestionFor check on this turn";
  if (link)
    bindings.set(linked, { opening: chat.replyOpening, range: link.status, status: link.status, conflict: false });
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
  const required = (ref: string) => [...(disclosures.get(ref) ?? [])].join("\n");
  const { comparison, ordered, freshStatus, order } = reportPresentation(chat, rows, openings, latest, ranges);
  const refreshed = freshStatus(prior?.at(-1)?.seq, replied.id, (ref) => {
    const status = bindings.get(ref)?.status;
    return status?.key === contextKey(replied.id, ref) ? status : undefined;
  });
  const relevant = Math.min(latest, proposalAt < 0 ? latest : proposalAt);
  const delivered = chat.posts.find((post) => post.opening === relevant)?.deliveredSeq ?? 0;
  const crossedSender =
    chat.crossedSender ||
    [...chat.steers.values()].some((s) => s.seq > delivered && !samePerson(s.author, party.actorId));
  const pending = proposals[0];
  const proposed = pending && pullRef(pending).toLowerCase();
  const unique =
    proposed && proposals.every((p) => !p.ambiguous && pullRef(p).toLowerCase() === proposed) ? proposed : undefined;
  const revision = () => {
    if (!unique || !ranges.has(unique)) return;
    if (proposalAt === latest) return { ref: unique, disclosure: pending?.disclosure };
    const current = bindings.get(unique);
    if (
      current?.opening === latest &&
      current.status &&
      pending?.disclosure &&
      current.status.sha !== pending.sha &&
      disclosures.get(unique)?.size === 1
    )
      return { ref: unique, disclosure: pending.disclosure };
    return;
  };
  const choices = indexChoices(text, ordered, latest, revision());
  const continuity = ({ intervened, changed } = { intervened: false, changed: false }) => {
    const inventory = !crossedSender && !intervened;
    if (changed && (!inventory || chat.interrupted)) return interruptedReply;
    const ref = choices.explicit;
    if (inventory && !chat.overflow) {
      if (!chat.interrupted) return { agreement: chat.continuous, anchor: undefined, independent: false };
      if (refreshed && (!ref || ref === refreshed)) return { agreement: false, anchor: refreshed, independent: false };
    }
    if (!ref || !ranges.has(ref) || (choices.identifier !== ref && (!inventory || chat.truncated)))
      return "the interrupted exchange needs a unique verified target";
    return { agreement: false, anchor: ref, independent: true };
  };
  const initial = continuity();
  if (typeof initial === "string") return initial;
  const referenced = reportsFor(choices.named);
  const span = pending && !choices.explicit && proposalAt < latest;
  if (span && !referenced.has(proposalAt)) choices.offered.delete(pullRef(pending).toLowerCase());
  const dialogueStart = (expanded: boolean) => {
    if (!expanded && choices.explicit) return chat.overflow ? chat.replyOpening : Math.max(latest, chat.latestOpening);
    return span && (expanded || referenced.has(proposalAt)) ? proposalAt : latest;
  };
  const presentation = (expanded: boolean, qualified: boolean, collectLabels: boolean, scope?: "latest") =>
    order(
      referenced,
      expanded,
      qualified,
      collectLabels,
      (opening, turnId, ref, receipts) => {
        const binding = bindings.get(ref);
        if (!binding || binding.conflict) return false;
        const matches = (key: string) => {
          const row = receipts.get(key);
          return (
            row && openings.get(key) === opening && pullRef(row).toLowerCase() === ref && sameRange(row, binding.range)
          );
        };
        return [turnId, origins.get(turnId) ?? turnId].some(
          (id) => matches(contextKey(id, ref)) || matches(questionKey(id)),
        );
      },
      scope,
    );
  return {
    groups: chat.groups,
    linkReview: link?.record,
    anchor: initial.anchor,
    agreement: initial.agreement,
    continuity,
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
      chat.focus(
        dialogueStart(expanded),
        choices.explicit && !expanded ? referenced : reportsFor(refs),
        expanded ? comparison : referenced,
      ),
    async priorOrder(collectLabels: boolean) {
      if (chat.interrupted || chat.overflow || !prior?.length) return;
      await chat.focus(0, undefined, undefined, { beforeSeq: prior[0]!.seq });
      return presentation(true, true, collectLabels);
    },
    async dialogue(expanded = false, beforeSeq?: number) {
      const text = choices.qualified
        ? await chat.focus(0, undefined, undefined, { beforeSeq })
        : await chat.focus(dialogueStart(expanded), undefined, expanded ? comparison : referenced, {
            comparison: expanded,
            beforeSeq,
          });
      const scope = choices.latestOnly ? "latest" : undefined;
      let displayed =
        choices.qualified && choices.displayRequired ? presentation(expanded, true, true, scope) : undefined;
      return {
        text,
        order: (label?: string, report?: "latest") =>
          report !== scope
            ? presentation(expanded, choices.qualified, true, report)(label)
            : (displayed ??= presentation(expanded, choices.qualified, true, scope))(label),
      };
    },
    complete: ![...comparison].some((opening) => opening < dialogueStart(false) && !referenced.has(opening)),
    choices,
    fingerprint: hashId(
      [
        chat.fingerprint,
        JSON.stringify(rows),
        String(dialogueStart(false)),
        String(dialogueStart(true)),
        JSON.stringify(initial),
      ],
      64,
    ),
    questionRunId: chat.questionRunId,
    target(ref: string) {
      const b = bindings.get(ref);
      if (!b) return;
      if (b.conflict) return "conflicting registrations for this PR";
      const proposal = b.opening === proposalAt ? b.proposal : undefined;
      if (!proposal && !b.status) return;
      return { proposal, status: b.status, unique: !!proposal && unique === ref, required: required(ref) };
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
  steeringSeq?: number,
) {
  if (!recorded) return "no verified status for this person, conversation and PR";
  const { at: _at, ...binding } = recorded;
  const source = steeringSeq === undefined ? replied.id : `${replied.id}:${steeringSeq}`;
  const request = { ...binding, key: `chat-pr-request:${source}:${pullRef(target).toLowerCase()}` };
  if (resumeAt !== undefined) {
    const receipt = await questions.matches(tenant, request, resumeAt);
    if (!receipt || typeof receipt === "string")
      return receipt ?? "the original turn did not record a request for this PR";
    if (!sameRange(receipt, recorded)) return "the verified PR changed since the request";
  }
  return { recorded, save: async () => resumeAt !== undefined || questions.record(tenant, request) };
}
