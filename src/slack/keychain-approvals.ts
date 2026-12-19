import type { SlackCoreClient } from "../api/slack-core-client.ts";
import { KEYCHAIN_WAITING_KEY, type KeychainApprovalView } from "../credentials/keychain-approval.ts";
import type { Directory } from "./directory.ts";
import { parseBlockAction, parseInteractionBody } from "./payloads.ts";
import { updateSlackMessage } from "./messaging.ts";
import { escapeSlackText } from "./mrkdwn.ts";
import { findPostedByKey, postWithVerify, slackReplyArgs } from "./delivery.ts";
import { errMessage, swallowAs } from "../util/errors.ts";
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

export function keychainWaitingMessage(view: KeychainApprovalView): {
  text: string;
  blocks: Array<Record<string, unknown>>;
} {
  if (view.ask.status !== "pending") return keychainApprovalMessage(view);
  const owner = view.ownerName ? escapeSlackText(view.ownerName) : "the credential owner";
  const text = `⏳ Waiting on ${owner} to allow their ${escapeSlackText(view.service.slice(0, 150))} credential here.`;
  return { text, blocks: [contextBlock(text)] };
}

export async function deliverKeychainCard(
  core: SlackCoreClient,
  client: any,
  delivery: { idempotencyKey?: string; destination: { keychainAskId?: string } },
  channel: string,
  threadTs: string | undefined,
  appPersonaId: string | undefined,
  chatWebUrl?: string,
): Promise<void> {
  const id = delivery.destination.keychainAskId!;
  const view = await core.keychainApprovals?.card(id);
  if (!view) return;
  const waiting = delivery.idempotencyKey?.startsWith(`ask:${id}:${KEYCHAIN_WAITING_KEY}`);
  const card = waiting
    ? keychainWaitingMessage(view)
    : keychainApprovalMessage(view, await approvalOriginUrl(view, client, chatWebUrl));
  const key = waiting ? `ask:${id}:${KEYCHAIN_WAITING_KEY}` : `ask:${id}:notice`;
  if (delivery.idempotencyKey === key) {
    const args = slackReplyArgs(channel, card.text, threadTs, { appPersonaId, unfurlLinks: false });
    await postWithVerify(client, { ...args, blocks: card.blocks }, key, {
      verifyFirst: true,
    });
    return;
  }
  const where = { channel, ...(threadTs ? { thread_ts: threadTs } : {}) };
  const posted = await findPostedByKey(client, where, key, String((view.ask.createdAt - 60_000) / 1000));
  if (posted) await updateSlackMessage(client, channel, posted.ts, card.text, card.blocks);
}

export function registerKeychainApprovalActions(
  app: { action(pattern: RegExp, handler: (args: any) => Promise<void>): void },
  deps: { core: SlackCoreClient; directory: Directory; chatWebUrl?: string },
): void {
  app.action(/^keychain_/, async ({ ack, body, action, client }) => {
    await ack();
    const parsed = parseBlockAction(action, KEYCHAIN_ACTION_IDS);
    const { clickerId, channel, messageTs } = parseInteractionBody(body);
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
