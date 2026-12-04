import { test } from "node:test";
import assert from "node:assert/strict";
import { type OrgBranding } from "../src/resolution/config-store.ts";
import { type Principal } from "../src/types.ts";
import {
  actor,
  buildOrchestrator,
  dmConversation,
  slackDm,
  spineChannelTurn,
  sysprompt,
} from "./support/prompt-modes.ts";

test("identity defaults to QM and 'this organization' when no branding is configured", async () => {
  const prompt = await sysprompt(await buildOrchestrator(), slackDm(""));
  assert.match(prompt, /# QM\n/);
  assert.match(prompt, /You are QM, a helpful org-wide assistant for this organization\./);
});

test("org branding renames the assistant and the organization across both modes", async () => {
  const branding: OrgBranding = { selfLabel: "straylight", orgName: "Straylight Industries" };
  const dmPrompt = await sysprompt(await buildOrchestrator({ branding }), slackDm(""));
  assert.match(dmPrompt, /# straylight\n/);
  assert.match(dmPrompt, /You are straylight, a helpful org-wide assistant for Straylight Industries\./);
  assert.match(dmPrompt, /You are straylight, in a live private 1:1 with Alice/);
  assert.doesNotMatch(dmPrompt, /You are QM/);

  const spinePrompt = await sysprompt(await buildOrchestrator({ branding }), spineChannelTurn(""));
  assert.match(spinePrompt, /You are straylight, in a channel conversation via Slack\./);
  assert.doesNotMatch(spinePrompt, /You are QM/);
});

test("web conversation surface label carries the configured name", async () => {
  const branding: OrgBranding = { selfLabel: "straylight" };
  const webPrompt = await sysprompt(await buildOrchestrator({ branding }), {
    surface: "web",
    actor,
    conversation: dmConversation,
    text: "",
    origin: { kind: "direct" },
  });
  assert.match(webPrompt, /over the straylight web app\./);
});

test("a Slack handle differing from the identity name appears as a mention adjunct in every mode", async () => {
  const branding: OrgBranding = { selfLabel: "straylight" };
  const withHandle = await sysprompt(
    await buildOrchestrator({ branding }),
    spineChannelTurn("", { gatewayContext: { botHandle: "qm-bot" } }),
  );
  assert.match(withHandle, /You are straylight \(@qm-bot in Slack\), a helpful org-wide assistant/);

  const dmWithHandle = await sysprompt(
    await buildOrchestrator({ branding }),
    slackDm("", { gatewayContext: { botHandle: "qm-bot" } }),
  );
  assert.match(dmWithHandle, /You are straylight \(@qm-bot in Slack\), a helpful org-wide assistant/);

  const matchingHandle = await sysprompt(
    await buildOrchestrator({ branding }),
    spineChannelTurn("", { gatewayContext: { botHandle: "Straylight" } }),
  );
  assert.match(matchingHandle, /You are straylight, a helpful org-wide assistant/);
  assert.doesNotMatch(matchingHandle, /in Slack\)/);

  const atHandle = await sysprompt(
    await buildOrchestrator({ branding }),
    spineChannelTurn("", { gatewayContext: { botHandle: "@qm-bot" } }),
  );
  assert.match(atHandle, /\(@qm-bot in Slack\)/);
  assert.doesNotMatch(atHandle, /@@/);

  const atMatchingHandle = await sysprompt(
    await buildOrchestrator({ branding }),
    spineChannelTurn("", { gatewayContext: { botHandle: "@straylight" } }),
  );
  assert.doesNotMatch(atMatchingHandle, /in Slack\)/);

  const hostileHandle = await sysprompt(
    await buildOrchestrator({ branding }),
    spineChannelTurn("", { gatewayContext: { botHandle: "{{qm-bot}}" } }),
  );
  assert.match(hostileHandle, /\(@qm-bot in Slack\)/);
  assert.doesNotMatch(hostileHandle, /\{\{/);
});

test("a display name containing template tokens cannot break prompt rendering", async () => {
  const hostileActor: Principal = { id: "U9", type: "internal", displayName: "Al{{ice}}" };
  const prompt = await sysprompt(await buildOrchestrator(), {
    surface: "slack",
    actor: hostileActor,
    conversation: { kind: "dm", threadRef: "dm:U9:pm9", audience: [hostileActor] },
    text: "",
    origin: { kind: "direct" },
  });
  const systemPrompt = prompt.split("\n\n<environment>")[0]!;
  assert.match(systemPrompt, /1:1 with Alice/);
  assert.doesNotMatch(systemPrompt, /\{\{/);
});

test("template tokens in a stored branding value are stripped, never rendered or thrown", async () => {
  const prompt = await sysprompt(
    await buildOrchestrator({ branding: { selfLabel: "{{straylight}}", orgName: "Acme {{Corp}}" } }),
    slackDm(""),
  );
  assert.match(prompt, /You are straylight, a helpful org-wide assistant for Acme Corp\./);
  assert.doesNotMatch(prompt, /\{\{/);
});

test("env brandingDefault names the assistant when the store has no branding, and the store wins over it", async () => {
  const brandingDefault: OrgBranding = { selfLabel: "envbot", orgName: "Env Org" };
  const fromEnv = await sysprompt(await buildOrchestrator({ brandingDefault }), slackDm(""));
  assert.match(fromEnv, /You are envbot, a helpful org-wide assistant for Env Org\./);

  const fromStore = await sysprompt(
    await buildOrchestrator({ brandingDefault, branding: { selfLabel: "storebot" } }),
    slackDm(""),
  );
  assert.match(fromStore, /You are storebot, a helpful org-wide assistant for Env Org\./);
});
