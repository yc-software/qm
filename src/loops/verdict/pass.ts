import { recordErrorInBinding } from "../../admin/error-log.ts";
import type { Loop, LoopItem, LoopItemVerdict } from "../types.ts";
import type { LoopItemLedger } from "../item-ledger.ts";
import type { ErrorLog } from "../../admin/error-log.ts";
import { personalScope } from "../../types.ts";
import { errMessage } from "../../util/errors.ts";
import { redactSecrets } from "../../../plugins/chassis/src/redact-secrets.ts";
import { isResolved } from "../ledger-view.ts";
import { draftOf, isObj } from "../sources/adapter.ts";
import { INBOX_LEDGER_MAX_ITEMS, INBOX_LEDGER_RETENTION_MS } from "../inbox-loop.ts";
import { changedSinceLastLook, SourceRateLimited, type ConversationFetcher } from "./fetch.ts";
import { scanSince, type Discoverer } from "./discover.ts";
import type { ActivityProbe } from "./mirror-activity.ts";
import { conversationPayload, draftData, waitingMessage } from "./payload.ts";
import { newestTs } from "./transcript.ts";
import { runVerdict, writeDraft, type VerdictInput, type VerdictModel } from "./verdict.ts";

export interface InboxPassDeps {
  items: Pick<LoopItemLedger, "byLoop" | "ingest" | "recordVerdict" | "skip" | "prune">;
  fetch: ConversationFetcher;
  discover: Discoverer;
  activity?: ActivityProbe;
  model: VerdictModel;
  errors?: Pick<ErrorLog, "record">;
  ownerName?: (owner: string) => Promise<string | undefined>;
  now?: () => number;
}

export interface InboxPassOptions {
  discover: boolean;
  voiceProfile?: string;
}

export interface InboxPassSummary {
  discovered: number;
  checked: number;
  verdicts: number;
  deferred?: { count: number; budget: number };
  failures: string[];
  scanned: boolean;
  firstError?: unknown;
}

export type InboxPass = (loop: Loop, options: InboxPassOptions) => Promise<InboxPassSummary>;

const CONCURRENCY = 4;
const SWEEP_MS = 2 * 60 * 60 * 1000;
const SLACK_READS_PER_FIRE = 12;

function passOrder(a: LoopItem, b: LoopItem): number {
  const open = Number(isResolved(a)) - Number(isResolved(b));
  return open || (a.verdict?.at ?? 0) - (b.verdict?.at ?? 0);
}

function neverRead(item: LoopItem): boolean {
  return !item.verdict && item.status !== "skipped";
}

function requeued(item: LoopItem): boolean {
  return item.verdict !== undefined && item.status === "queued";
}

function unreachable(item: LoopItem): boolean {
  return item.status === "skipped" && item.parkedReason !== undefined;
}

function channelThread(item: LoopItem): boolean {
  const slack = isObj(item.sourcePayload?.slack) ? item.sourcePayload.slack : undefined;
  return slack !== undefined && typeof slack.threadTs === "string" && slack.isDirectMessage !== true;
}

function sweepOffset(id: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < id.length; index++) hash = Math.imul(hash ^ id.charCodeAt(index), 0x01000193);
  return (hash >>> 0) % SWEEP_MS;
}

function sweepDue(id: string, previousPass: number | undefined, now: number): boolean {
  if (previousPass === undefined || now - previousPass >= SWEEP_MS) return true;
  const offset = sweepOffset(id);
  return Math.floor((now + offset) / SWEEP_MS) > Math.floor((previousPass + offset) / SWEEP_MS);
}

function onlyOwnerSince(item: LoopItem, messages: Array<{ ts: string; at: number; owner: boolean }>): boolean {
  const index = item.verdict
    ? messages.findIndex((message) => message.ts === item.verdict!.lastSeenTs)
    : messages.findLastIndex((message) => message.at <= (item.sourceAt ?? 0));
  return index >= 0 && messages.slice(index + 1).every((message) => message.owner);
}

export function createInboxPass(deps: InboxPassDeps): InboxPass {
  const now = deps.now ?? Date.now;

  function record(owner: string, code: string, message: string, error: unknown): void {
    recordErrorInBinding(
      deps.errors,
      { category: "inbox", code, message: redactSecrets(message), scopeLabel: personalScope(owner) },
      error,
    );
  }

  async function one(
    loop: Loop,
    item: LoopItem,
    ownerName: string | undefined,
    voiceProfile?: string,
  ): Promise<boolean> {
    const owner = loop.owner;
    const outcome = await deps.fetch(owner, item);
    if (outcome.kind === "skipped") {
      if (outcome.reason === "bad_item")
        await deps.items.skip(item.id, "This item has no link back to its Slack or Gmail conversation.");
      if (outcome.reason === "source_gone") await deps.items.skip(item.id, outcome.message);
      return false;
    }
    const { conversation } = outcome;
    if (!changedSinceLastLook(item, conversation) && !requeued(item)) return false;
    if (isResolved(item) && onlyOwnerSince(item, conversation.messages)) return false;
    const lastSeenTs = newestTs(conversation)!;
    const previousDraft = draftOf(item)?.body;
    const input: VerdictInput = {
      owner: { id: owner, ...(ownerName ? { name: ownerName } : {}) },
      conversation,
      ...(previousDraft ? { previousDraft } : {}),
      ...(voiceProfile ? { voiceProfile } : {}),
      now: now(),
    };
    const result = await runVerdict(deps.model, input);
    const waiting = waitingMessage(conversation, result.waitingTs);
    let draft: string | undefined;
    let draftFailure: unknown;
    if (result.state === "needs_reply")
      try {
        draft = await writeDraft(deps.model, input, result.waitingTs);
      } catch (error) {
        draftFailure = error;
      }
    const verdict: LoopItemVerdict = { ...result, lastSeenTs, at: now() };
    const newest = conversation.messages.at(-1)!;
    await deps.items.recordVerdict(item.id, {
      verdict,
      sourcePayload: conversationPayload(item.sourcePayload, conversation, result.waitingTs),
      sourceAt: newest.at,
      ...(draft ? { draft: draftData(conversation, waiting, draft) } : {}),
      ...(result.state === "resolved" && newest.owner ? { replied: newest.text } : {}),
    });
    if (draftFailure !== undefined)
      record(owner, "draft_failed", `Inbox draft for item ${item.id}: ${errMessage(draftFailure)}`, draftFailure);
    return true;
  }

  return async (loop, options) => {
    const summary: InboxPassSummary = { discovered: 0, checked: 0, verdicts: 0, failures: [], scanned: false };
    const fail = (code: string, message: string, error: unknown) => {
      summary.failures.push(errMessage(error));
      summary.firstError ??= error;
      record(loop.owner, code, message, error);
    };
    let active: Map<string, number | undefined> | undefined;
    let sourceLimited: unknown;
    if (options.discover)
      try {
        const tracked = new Set((await deps.items.byLoop(loop.id)).map((item) => item.sourceKey));
        const found = await deps.discover(loop, scanSince(loop, now()));
        active = new Map(found.map((entry) => [entry.dedupeKey, entry.sourceAt]));
        const fresh = found.filter((entry) => !tracked.has(entry.dedupeKey));
        if (fresh.length) summary.discovered = (await deps.items.ingest(fresh)).created;
        summary.scanned = true;
      } catch (error) {
        if (error instanceof SourceRateLimited) sourceLimited = error;
        fail("discover_failed", `Inbox scan for loop ${loop.id}: ${errMessage(error)}`, error);
      }
    const everything = options.discover && !summary.scanned;
    const startedAt = now();
    const ledger = sourceLimited ? [] : await deps.items.byLoop(loop.id);
    const searched = (item: LoopItem) => {
      if (!item.verdict || !active?.has(item.sourceKey)) return false;
      const at = active.get(item.sourceKey);
      return at === undefined || at > (item.sourceAt ?? 0);
    };
    const moved = deps.activity
      ? await deps
          .activity(
            loop.owner,
            ledger.filter((item) => item.verdict && !unreachable(item) && !searched(item)),
          )
          .catch((error: unknown) => {
            record(
              loop.owner,
              "activity_failed",
              `Inbox mirror check for loop ${loop.id}: ${errMessage(error)}`,
              error,
            );
            return new Set<string>();
          })
      : new Set<string>();
    const tier = (item: LoopItem): number => {
      if (searched(item) || moved.has(item.id) || requeued(item)) return 0;
      if (neverRead(item)) return 1;
      return (everything || channelThread(item)) && sweepDue(item.id, loop.lastScanAt, startedAt) ? 2 : 3;
    };
    const ranked = ledger
      .filter((item) => tier(item) < 3)
      .sort((a, b) => tier(a) - tier(b) || passOrder(a, b) || (b.sourceAt ?? 0) - (a.sourceAt ?? 0));
    const items = loop.sources?.[0] === "slack" ? ranked.slice(0, SLACK_READS_PER_FIRE) : ranked;
    if (ranked.length > items.length)
      summary.deferred = { count: ranked.length - items.length, budget: SLACK_READS_PER_FIRE };
    if (ranked.slice(items.length).some(searched)) summary.scanned = false;
    const ownerName = await deps.ownerName?.(loop.owner).catch((error: unknown) => {
      record(loop.owner, "owner_name_failed", `Inbox owner name for loop ${loop.id}: ${errMessage(error)}`, error);
      return undefined;
    });
    let limited: SourceRateLimited | undefined;
    for (let index = 0; index < items.length && !limited; index += CONCURRENCY) {
      await Promise.all(
        items.slice(index, index + CONCURRENCY).map(async (item) => {
          try {
            if (await one(loop, item, ownerName, options.voiceProfile)) summary.verdicts++;
            summary.checked++;
          } catch (error) {
            if (error instanceof SourceRateLimited) {
              limited ??= error;
              return;
            }
            summary.checked++;
            fail("verdict_failed", `Inbox verdict for item ${item.id}: ${errMessage(error)}`, error);
          }
        }),
      );
    }
    if (limited) {
      summary.scanned = false;
      const deferred = items.length - summary.checked;
      fail(
        "verdict_deferred",
        `Inbox pass for loop ${loop.id}: ${errMessage(limited)} (${deferred} of ${items.length} conversations deferred)`,
        limited,
      );
    }
    await deps.items
      .prune(loop.id, { maxItems: INBOX_LEDGER_MAX_ITEMS, retentionMs: INBOX_LEDGER_RETENTION_MS, now: now() })
      .catch((error: unknown) => fail("prune_failed", `Inbox prune for loop ${loop.id}: ${errMessage(error)}`, error));
    return summary;
  };
}
