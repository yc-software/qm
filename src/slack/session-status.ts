import { stepTitle, THINKING_STEP } from "../../plugins/chassis/src/work-step.ts";
import { SLACK_STATUS_TASK_PREFIX } from "./message-gating.ts";
import { botIdentityArgs } from "./delivery.ts";
import { slackSectionBlocks } from "./mrkdwn.ts";
import { randomUUID } from "node:crypto";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { LeaderLease } from "../persistence/leader-lease.ts";
import type { RunStore } from "../runs/run-store.ts";
import type { SessionWork, SessionWorkReader } from "../sessions/session-work.ts";
import type { WornPersona } from "../types.ts";
import { conversationWebUrl } from "../util/conversation-links.ts";
import { createKeyedQueue, sleep } from "../util/async.ts";
import { errMessage, swallowAs } from "../util/errors.ts";
import { parseBlockAction, parseInteractionBody } from "./payloads.ts";
import type { SlackCoreClient } from "../api/slack-core-client.ts";
import type { Directory } from "./directory.ts";

export interface SlackStatusHost {
  ts: string;
  at: number;
  text: string;
  blocks?: Record<string, unknown>[];
}

export interface SlackSessionStatusState {
  writer?: string;
  account: string;
  channel: string;
  threadTs: string;
  anchorRunId: string;
  startedAt?: number;
  cardId?: string;
  cardTs?: string;
  cardContent?: string;
  host?: SlackStatusHost;
}

interface StatusClient {
  apiCall(method: string, args: Record<string, unknown>): Promise<unknown>;
  personaId?: string;
}

export interface SlackStatusActivity {
  work?: Pick<SessionWorkReader, "of">;
  chatWebUrl?: string;
  persona?(runId: string): WornPersona | null;
}

export function createSlackSessionStatus(
  store: DurableMap<SlackSessionStatusState>,
  lease: LeaderLease,
  runs: Pick<RunStore, "get">,
  now = Date.now,
  activity: SlackStatusActivity = {},
) {
  const update = store.update.bind(store);
  const deleteIf = store.deleteIf.bind(store);
  const queue = createKeyedQueue<string>();
  const key = (account: string, channel: string, threadTs: string) => JSON.stringify([account, channel, threadTs]);
  async function sync(client: StatusClient, id: string, next?: SlackSessionStatusState, released?: string) {
    await queue(id, async () => {
      for (let attempt = 0; attempt < 300; attempt++) {
        const applied = await lease.hold(`slack:session-status:${id}`, async (lost) => {
          let leaseLost = false;
          void lost.then(() => {
            leaseLost = true;
          });
          const writer = randomUUID();
          const anchor = await runs.get((next ?? (await store.get(id)))?.anchorRunId ?? "");
          const replying = !!next?.host || !!anchor?.deliveryState?.replying;
          if (next && (!replying || anchor?.request.privateSessionMessage)) return true;
          if (leaseLost) return true;
          if (next) await store.putIfAbsent(id, { ...next, writer });
          if (leaseLost) {
            await deleteIf(id, (row) => row.writer === writer && !row.cardTs);
            return true;
          }
          let current = await store.get(id);
          if (!current || leaseLost) return true;
          const posted = next?.host && next.host.ts !== current.host?.ts ? next.host : undefined;
          if (posted || (released && [current.cardTs, current.host?.ts].includes(released))) {
            if (posted) await erase(client, current);
            const cleared = { host: posted, cardTs: undefined, cardContent: undefined, cardId: randomUUID() };
            current = await update(id, (row) => ({ ...row, ...cleared }));
            if (!current || leaseLost) return true;
          }
          const work = anchor ? await activity.work?.of(anchor.sessionId, "slack") : undefined;
          if (work?.delivering) return true;
          const startedAt = current.startedAt ?? now();
          const cardId = current.cardId ?? randomUUID();
          const elapsed = now() - startedAt;
          const followUrl = work?.sessionId ? conversationWebUrl(activity.chatWebUrl, work.sessionId) : undefined;
          const card = renderCard(work, { cardId, elapsed, followUrl, runId: anchor?.id });
          const blocks = current.host ? [...hostBlocks(current.host), ...card.blocks] : card.blocks;
          const quiet = now() - (current.host?.at ?? startedAt);
          const ongoing = !!work?.busy;
          const content = JSON.stringify(blocks);
          const post = current.cardContent !== content && (!!current.cardTs || (ongoing && quiet >= SHOW_AFTER_MS));
          if (!next && ongoing && !post && current.startedAt && current.cardId) return true;
          let state = await update(id, (row) =>
            leaseLost ? row : { ...row, writer, ...(next ? { anchorRunId: next.anchorRunId } : {}) },
          );
          if (!state || leaseLost || state.writer !== writer) return true;
          const persist = async (patch: Partial<SlackSessionStatusState>) => {
            const saved = await update(id, (row) => (!leaseLost && row.writer === writer ? { ...row, ...patch } : row));
            if (!saved || leaseLost || saved.writer !== writer) return false;
            state = saved;
            return true;
          };
          if (!(await persist({ startedAt, cardId }))) return true;
          try {
            if (post && ongoing) {
              const target = state.cardTs ?? state.host?.ts;
              const identity = botIdentityArgs(activity.persona?.(state.anchorRunId) ?? undefined, client.personaId);
              const result = (await client.apiCall(target ? "chat.update" : "chat.postMessage", {
                channel: state.channel,
                ...(target ? { ts: target } : { thread_ts: state.threadTs, client_msg_id: state.cardId, ...identity }),
                text: state.host?.text ?? card.headline,
                blocks,
                unfurl_links: false,
                unfurl_media: false,
              })) as { ts?: string };
              const cardTs = target ?? result.ts;
              if (!cardTs) throw new Error("Slack task card response missing timestamp");
              if (leaseLost) {
                await update(id, (row) => (row.cardId === state!.cardId && !row.cardTs ? { ...row, cardTs } : row));
                state = { ...state, cardTs };
                return true;
              }
              if (!(await persist({ cardTs, cardContent: content }))) return true;
            }
            if (!ongoing) {
              await erase(client, state);
              await deleteIf(id, (row) => !leaseLost && row.writer === writer);
            }
          } catch (error) {
            const code = (error as { data?: { error?: string } }).data?.error;
            if (
              [
                "channel_not_found",
                "not_authorized",
                "no_permission",
                "thread_ts_not_allowed",
                "message_not_found",
              ].includes(code ?? "") &&
              !leaseLost
            )
              await deleteIf(id, (row) => !leaseLost && row.writer === writer);
            throw error;
          } finally {
            if (leaseLost) {
              await store.putIfAbsent(id, state);
              await update(id, (row) => ({ ...row, cardContent: undefined }));
            }
          }
          return true;
        });
        if (applied) return;
        await sleep(50);
      }
      throw new Error("Slack session status lock timed out");
    });
  }
  return {
    async start(client: StatusClient, account: string, runId: string, channel: string, threadTs?: string) {
      if (!threadTs) return;
      const startedAt = now();
      await sync(client, key(account, channel, threadTs), {
        account,
        channel,
        threadTs,
        anchorRunId: runId,
        startedAt,
        cardId: randomUUID(),
      }).catch(swallowAs("slack: start session status", undefined));
    },
    card(client: StatusClient, account: string, channel: string, threadTs: string) {
      const id = key(account, channel, threadTs);
      return {
        posted(message: Pick<SlackStatusHost, "text" | "blocks">, ts: string, runId: string) {
          const at = now();
          const next = { account, channel, threadTs, anchorRunId: runId, startedAt: at, cardId: randomUUID() };
          return sync(client, id, { ...next, host: { ...message, ts, at } }).catch(
            swallowAs("slack: session status after a post", undefined),
          );
        },
        async release(ts: string) {
          const row = await store.get(id);
          if (!row || ![row.cardTs, row.host?.ts].includes(ts)) return;
          await sync(client, id, undefined, ts).catch(swallowAs("slack: release session status", undefined));
        },
      };
    },
    async reconcile(client: StatusClient, account: string) {
      for (const [id, state] of await store.entries())
        if (state.account === account)
          await sync(client, id).catch(swallowAs("slack: reconcile session status", undefined));
    },
  };
}

const SHOW_AFTER_MS = 15_000;
const STOP_ACTION = "session_status_stop";
const OPEN_ACTION = "session_status_open";
const STOP_REFUSALS: Record<string, string> = {
  terminal: "That work had already finished.",
  not_found: "Only people in this conversation can stop its work.",
};
const BACKGROUND_STEP = { watch: "Watching for updates", job: "Background job" } as const;

function hostBlocks(host: SlackStatusHost): Record<string, unknown>[] {
  return host.blocks ?? slackSectionBlocks(host.text);
}

async function erase(client: StatusClient, row: SlackSessionStatusState) {
  if (!row.cardTs) return;
  const at = { channel: row.channel, ts: row.cardTs };
  if (row.host) await client.apiCall("chat.update", { ...at, text: row.host.text, blocks: row.host.blocks ?? [] });
  else await client.apiCall("chat.delete", at);
}

function headlineOf(work: SessionWork | undefined): [string, string] {
  if (work?.running) return [stepTitle(work.running.purpose ?? THINKING_STEP), "Working on it"];
  if (work?.queued) return [work.queued.purpose ?? "Queued", "Picking back up shortly"];
  const branch = work?.branches.find((b) => b.step) ?? work?.branches[0];
  if (branch)
    return [
      stepTitle(branch.step ?? (branch.background ? BACKGROUND_STEP[branch.background] : THINKING_STEP)),
      "Working on it",
    ];
  if (work?.returning) return ["Wrapping up", "Working on it"];
  if (work?.background?.kind === "watch") return [work.background.purpose ?? BACKGROUND_STEP.watch, "Keeping watch"];
  if (work?.background) return [work.background.purpose ?? BACKGROUND_STEP.job, "Running in the background"];
  return ["", ""];
}

function renderCard(
  work: SessionWork | undefined,
  card: { cardId: string; elapsed: number; followUrl?: string | undefined; runId?: string | undefined },
) {
  const [title, phrase] = headlineOf(work);
  const elapsed = card.elapsed >= 60_000 ? minutes(card.elapsed) : "";
  const details = card.followUrl ? elapsed : [phrase, elapsed].filter(Boolean).join(" · ");
  const buttons = [
    ...(card.followUrl ? [{ action_id: OPEN_ACTION, text: "Open in QM", url: card.followUrl }] : []),
    ...(card.runId ? [{ action_id: STOP_ACTION, text: "Stop", value: card.runId }] : []),
  ];
  const blocks: Record<string, unknown>[] = [
    {
      type: "task_card",
      task_id: `${SLACK_STATUS_TASK_PREFIX}${card.cardId}`,
      title,
      status: "in_progress",
      ...(details ? { details: richText(details) } : {}),
    },
    ...(buttons.length
      ? [
          {
            type: "actions",
            block_id: `${SLACK_STATUS_TASK_PREFIX}${card.cardId}:actions`,
            elements: buttons.map(({ text, ...button }) => ({
              type: "button",
              text: { type: "plain_text", text },
              ...button,
            })),
          },
        ]
      : []),
  ];
  return { blocks, headline: title };
}

function minutes(ms: number): string {
  const total = Math.floor(ms / 60_000);
  return total >= 60 ? `${Math.floor(total / 60)}h ${total % 60}m` : `${total}m`;
}

function richText(text: string) {
  return { type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text }] }] };
}

export function registerSessionStatusActions(
  app: { action(actionId: string, handler: (args: any) => Promise<void>): void },
  deps: { core: Pick<SlackCoreClient, "stopWork">; directory: Pick<Directory, "classifyActor"> },
): void {
  app.action(OPEN_ACTION, async ({ ack }) => ack());
  app.action(STOP_ACTION, async ({ ack, body, action, client }) => {
    await ack();
    const stop = parseBlockAction(action, [STOP_ACTION]);
    const { clickerId, channel, messageTs, messageThreadTs } = parseInteractionBody(body);
    if (!stop || !clickerId || !channel) {
      console.error(`[slack] status card Stop click missing run, clicker or channel: ch=${channel} user=${clickerId}`);
      return;
    }
    const thread = messageThreadTs ?? messageTs;
    const tell = (text: string) =>
      client.chat
        .postEphemeral({ channel, user: clickerId, text, ...(thread ? { thread_ts: thread } : {}) })
        .catch(swallowAs("slack: status card Stop notice", undefined));
    try {
      const actor = await deps.directory.classifyActor(client, clickerId);
      const { accepted, reason } = await deps.core.stopWork(stop.value, actor);
      if (accepted) return await tell("Stopped.");
      console.error(`[slack] status card Stop refused run=${stop.value} user=${clickerId}: ${reason}`);
      await tell(STOP_REFUSALS[reason ?? ""] ?? "I couldn't stop that work.");
    } catch (error) {
      console.error(`[slack] status card Stop failed run=${stop.value} user=${clickerId}: ${errMessage(error)}`);
      await tell(`I couldn't stop that work: ${errMessage(error)}`);
    }
  });
}

export type SlackSessionStatus = ReturnType<typeof createSlackSessionStatus>;

export type SlackStatusCard = ReturnType<SlackSessionStatus["card"]>;
