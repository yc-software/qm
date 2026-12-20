import type { SlackCoreClient } from "../api/slack-core-client.ts";
import type { KeychainApprovalView } from "../credentials/keychain-approval.ts";
import type { Directory } from "./directory.ts";
import { parseBlockAction, parseInteractionBody } from "./payloads.ts";
import { updateSlackMessage } from "./messaging.ts";
import { escapeSlackText } from "./mrkdwn.ts";
import {
  findPostedByKey,
  openConversationFor,
  postWithVerify,
  slackReplyArgs,
  slackRetryAfterMs,
  slackUserIdFor,
} from "./delivery.ts";
import { clip } from "./util.ts";
import { parseScopeId, type Destination } from "../types.ts";
import { samePerson } from "../directory/person.ts";
import { errMessage, swallow, swallowAs } from "../util/errors.ts";
import { approvalOriginUrl, contextBlock, decisionLine, slackButton, slackLink } from "./approval-cards.ts";
import {
  KEYCHAIN_ACTION_IDS,
  keychainCardWording,
  keychainDecision,
  type ApprovalDecisionRecord,
} from "../surfaces/approval-cards.ts";

function keychainDecided(view: KeychainApprovalView): ApprovalDecisionRecord {
  if (view.ask.status === "approved") return { decision: view.mode === "standing" ? "always" : "once", state: "done" };
  return { decision: "deny", state: view.ask.status === "declined" ? "done" : "inactive" };
}

export function keychainApprovalMessage(
  view: KeychainApprovalView,
  originUrl?: string,
): { text: string; blocks: Array<Record<string, unknown>> } {
  const { ask } = view;
  const { pending, standing } = keychainCardWording(view);
  const where = `in ${escapeSlackText(view.conversation).replaceAll("|", "&#124;")}`;
  const credential = `${escapeSlackText(view.service.slice(0, 150))} credential`;
  if (!pending) {
    const decided = keychainDecided(view);
    const granted = decided.decision === "always" && decided.state === "done";
    const covers = granted ? [`Covers ${standing}.`] : [];
    return {
      text: [decisionLine(decided, `${credential} ${where}`), ...covers].join("\n"),
      blocks: [decisionLine(decided, `${credential} ${slackLink(originUrl, where)}`), ...covers].map(contextBlock),
    };
  }
  const always = ask.requestedMode !== "once";
  const allow = { actionId: "keychain_allow_once", value: ask.id, label: "Allow" };
  const allowAlways = { actionId: "keychain_allow_always", value: ask.id, label: "Always allow" };
  return {
    text: `Use your ${credential} ${where}?`,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: `Use your *${credential}* ${slackLink(originUrl, where)}?` } },
      contextBlock(`Always allow covers ${standing}.`),
      {
        type: "actions",
        block_id: `keychain_ask:${ask.id}`,
        elements: [
          always ? allow : { ...allow, style: "primary" as const },
          always ? { ...allowAlways, style: "primary" as const } : allowAlways,
          { actionId: "keychain_deny", value: ask.id, label: "Decline" },
        ].map(slackButton),
      },
    ],
  };
}

type SlackMessage = { text: string; blocks: Array<Record<string, unknown>> };

const SLACK_SECTION_MAX_CHARS = 3_000;

function seenByOthers(destination: Pick<Destination, "type" | "target" | "audienceScopeId">, ownerId: string): boolean {
  if (destination.type === "principal") return !samePerson(destination.target, ownerId);
  const audience = destination.audienceScopeId ? parseScopeId(destination.audienceScopeId) : null;
  return !(audience?.kind === "personal" && samePerson(audience.ref, ownerId));
}

function waitingMessage(view: KeychainApprovalView, owner: string): SlackMessage {
  const text = `⏳ Waiting on <@${owner}> to allow their *${escapeSlackText(view.service.slice(0, 150))} credential* here.`;
  return { text, blocks: [{ ...contextBlock(text), block_id: `keychain_ask:${view.ask.id}` }] };
}

async function askedWith(client: any, view: KeychainApprovalView): Promise<Array<Record<string, unknown>>> {
  const requester = await slackUserIdFor(client, view.ask.requesterId).catch(
    swallowAs("slack: credential requester", undefined),
  );
  const at = view.slack;
  const page = at
    ? await client.conversations
        .replies({ channel: at.channel, ts: at.ts, oldest: at.ts, latest: at.ts, inclusive: true, limit: 1 })
        .catch(swallowAs("slack: credential request message", null))
    : null;
  const said = (page?.messages as Array<{ ts?: string; text?: string }> | undefined)?.find(
    (m) => m.ts === at?.ts,
  )?.text;
  const who = requester ? `<@${requester}>` : "A teammate";
  const quote = said
    ? `\n${said
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n")}`
    : "";
  return [{ type: "section", text: { type: "mrkdwn", text: clip(`${who} asked:${quote}`, SLACK_SECTION_MAX_CHARS) } }];
}

async function settle(
  client: any,
  channel: string,
  threadTs: string | undefined,
  key: string,
  since: number,
  message: SlackMessage,
) {
  const where = { channel, ...(threadTs ? { thread_ts: threadTs } : {}) };
  const posted = await findPostedByKey(client, where, key, String((since - 60_000) / 1000));
  if (posted) await updateSlackMessage(client, channel, posted.ts, message.text, message.blocks);
}

export async function deliverKeychainCard(
  core: SlackCoreClient,
  client: any,
  delivery: {
    idempotencyKey?: string;
    destination: Pick<Destination, "type" | "target" | "audienceScopeId" | "keychainAskId">;
  },
  channel: string,
  threadTs: string | undefined,
  appPersonaId: string | undefined,
  chatWebUrl?: string,
): Promise<void> {
  const id = delivery.destination.keychainAskId!;
  const view = await core.keychainApprovals?.card(id);
  if (!view) return;
  const { ask } = view;
  const card = keychainApprovalMessage(view, await approvalOriginUrl(view, client, chatWebUrl));
  const key = `ask:${id}:notice`;
  const posting = delivery.idempotencyKey === key;
  const post = (to: string, thread: string | undefined, message: SlackMessage) =>
    postWithVerify(
      client,
      { ...slackReplyArgs(to, message.text, thread, { appPersonaId, unfurlLinks: false }), blocks: message.blocks },
      key,
      { verifyFirst: true },
    );
  if (!seenByOthers(delivery.destination, ask.ownerId)) {
    if (posting) await post(channel, threadTs, card);
    else await settle(client, channel, threadTs, key, ask.createdAt, card);
    return;
  }
  const owner = await slackUserIdFor(client, ask.ownerId);
  const shared = ask.status === "pending" ? waitingMessage(view, owner) : card;
  if (!posting) {
    await settle(client, channel, threadTs, key, ask.createdAt, shared);
    await settle(client, await openConversationFor(client, [owner]), undefined, key, ask.createdAt, card);
    return;
  }
  await post(channel, threadTs, shared);
  if (ask.status !== "pending") return;
  const shown = await client.chat
    .postEphemeral({
      ...slackReplyArgs(channel, card.text, threadTs, { appPersonaId }),
      user: owner,
      blocks: card.blocks,
    })
    .then(() => true)
    .catch((error: unknown) => {
      if (slackRetryAfterMs(error) !== undefined) throw error;
      swallow("slack: credential card for the owner in the conversation", error);
      return false;
    });
  if (shown) return;
  const quoted = { text: card.text, blocks: [...(await askedWith(client, view)), ...card.blocks] };
  await post(await openConversationFor(client, [owner]), undefined, quoted);
}

export function registerKeychainApprovalActions(
  app: { action(pattern: RegExp, handler: (args: any) => Promise<void>): void },
  deps: { core: SlackCoreClient; directory: Directory; chatWebUrl?: string },
): void {
  app.action(/^keychain_/, async ({ ack, body, action, client, respond }) => {
    await ack();
    const parsed = parseBlockAction(action, KEYCHAIN_ACTION_IDS);
    const { clickerId, channel, messageTs, ephemeral } = parseInteractionBody(body);
    if (!parsed || !clickerId) return;
    const tell = async (text: string) => {
      const sent = channel
        ? await client.chat
            .postEphemeral({ channel, user: clickerId, text })
            .then(() => true)
            .catch(swallowAs("slack: credential approval notice", false))
        : false;
      if (!sent) {
        await client.chat
          .postMessage({ channel: clickerId, text })
          .catch(swallowAs("slack: credential approval notice dm", undefined));
      }
    };
    if (!deps.core.keychainApprovals) {
      await tell("Couldn't complete this approval: approvals aren't available right now. Try again shortly.");
      return;
    }
    try {
      const actor = await deps.directory.classifyActor(client, clickerId);
      const decision = keychainDecision(parsed.actionId);
      const view = await deps.core.keychainApprovals.decide(parsed.value, actor, decision);
      if (ephemeral) {
        await respond({ delete_original: true });
        return;
      }
      const origin = await approvalOriginUrl(view, client, deps.chatWebUrl);
      const card = keychainApprovalMessage(view, origin);
      if (channel && messageTs) {
        await updateSlackMessage(client, channel, messageTs, card.text, card.blocks);
      } else {
        await tell(card.text);
      }
    } catch (error) {
      await tell(`Couldn't complete this approval: ${errMessage(error)} You can try the button again.`);
    }
  });
}
