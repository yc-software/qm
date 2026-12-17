import assert from "node:assert/strict";
import { test } from "node:test";
import {
  currentTimeBlock,
  guidanceUpdateEvent,
  membershipEvent,
  renderSandboxProviders,
  renderStandingObligations,
} from "../src/core/orchestrator/prompt-blocks.ts";
import { type Item, storedItem } from "../src/sessions/items.ts";
import type { Cron } from "../src/triggers/types.ts";
import { addConversationBlocks } from "../src/core/orchestrator/turn-prompt.ts";
import { promptChanges } from "../src/core/orchestrator/prompt-snapshot.ts";
import { personalScope, scopeId } from "../src/types.ts";

const member = (principalId: string, displayName = principalId.toLowerCase(), slackId?: string) => ({
  principalId,
  displayName,
  ...(slackId ? { slackId } : {}),
});

function entry(seq: number, members: ReturnType<typeof member>[], history: Item[]): Item {
  const event = membershipEvent(members, history, "s");
  return storedItem(
    { kind: "UserMessage", text: "hello", body: { environment: event.text, rosterSnapshot: event.record } },
    { sessionId: "s", seq, createdAt: seq },
  );
}

test("membership changes are reported once, after the turn that first saw the roster", () => {
  const first = entry(1, [member("U1"), member("U2")], []);
  assert.equal(first.body.environment, "");
  const history: Item[] = JSON.parse(JSON.stringify([first]));
  assert.equal(membershipEvent([member("U2"), member("U1")], history, "s").text, "");
  const second = entry(2, [member("U1"), member("u3@example.com", "Cy", "U3")], history);
  assert.equal(second.body.environment, "Joined: Cy (u3@example.com, U3). Left: u2.");
  assert.equal(
    membershipEvent([member("U1"), member("u3@example.com", "Cy", "U3")], [...history, second], "s").text,
    "",
  );
});

test("membership is compared with the last recorded roster, and turns without a roster record none", () => {
  const first = entry(1, [member("U1")], []);
  const joined = [member("U1"), member("U2")];
  assert.equal(membershipEvent(joined, [first], "s").text, "Joined: u2 (U2).");
  assert.match(
    membershipEvent(joined, [first, entry(2, [member("U3")], [first])], "s").text,
    /^Joined: u1 \(U1\), u2 \(U2\)\. Left: u3\.$/,
  );
  assert.deepEqual(membershipEvent(undefined, [first], "s"), { text: "" });
});

test("sandbox providers render the default first, and point at sandbox list only where it exists", () => {
  const line = renderSandboxProviders(["sprites", "e2b", "modal"], "e2b");
  assert.match(line, /^## Sandboxes\ne2b \(default\), /);
  assert.match(line, /sandbox list/);
  assert.doesNotMatch(renderSandboxProviders(["e2b"], "e2b", false), /sandbox list/);
  assert.equal(renderSandboxProviders([]), "");
  const removed = promptChanges(
    "## Credentials\n### Untrusted Owner\n- `env:1` — svc\n## MCP\n### Untrusted Server\n- tool\n",
    "## Credentials\n## MCP\n",
  );
  assert.match(removed, /Removed all of "Credentials"\./);
  assert.match(removed, /Removed all of "MCP"\./);
  assert.doesNotMatch(removed, /Untrusted Owner|Untrusted Server/);
});

test("sandbox providers name which computers sit behind the egress proxy and which clients fail there", () => {
  const line = renderSandboxProviders(["sprites", "e2b", "modal"], "sprites", true, ["modal", "sprites"]);
  assert.match(line, /\nComputers on modal, sprites reach the network only through the egress proxy/);
  assert.match(line, /urllib/);
  assert.doesNotMatch(line.split("\n")[2] ?? "", /e2b/);
  assert.doesNotMatch(renderSandboxProviders(["sprites", "e2b"], "e2b", true, ["modal"]), /egress proxy/);
  assert.doesNotMatch(renderSandboxProviders(["e2b"], "e2b"), /egress proxy/);
});

test("the local time names the user's zone", () => {
  const line = currentTimeBlock("America/Los_Angeles", Date.parse("2026-03-08T10:00:00Z"));
  assert.match(line, /2026-03-08 03:00/);
  assert.match(line, /\(America\/Los_Angeles\)$/);
});

test("scheduled work lists every title with a readable timing and no ids, owners or task bodies", () => {
  const crons: Cron[] = Array.from({ length: 15 }, (_, i) => ({
    id: `cron-${i}`,
    ownerScopeId: personalScope("U1"),
    owner: "private-owner",
    createdBy: "U1",
    createdAt: 0,
    enabled: true,
    title: `Task ${i}`,
    action: "private instructions",
    schedule: { cron: "0 8 * * 1,3,5", timezone: "America/Los_Angeles" },
  }));
  const text = renderStandingObligations(crons, [], []);
  assert.equal(text.split("\n").filter((line) => line.startsWith("- ")).length, 15);
  assert.match(text, /^- Task 3 — .*8:00 AM.*Mon.*Wed.*Fri/m);
  assert.doesNotMatch(text, /cron-1|private instructions|private-owner/);
  const fallback = renderStandingObligations(
    [{ ...crons[0]!, schedule: { cron: "0 8 * * FRI#L", timezone: "America/Los_Angeles" } }],
    [],
    [],
  );
  assert.match(fallback, /last Friday/);
  const mixed = renderStandingObligations(
    [crons[0]!, { ...crons[1]!, schedule: { cron: "30 9 * * 1-5", timezone: "Europe/London" } }],
    [],
    [],
  );
  assert.match(mixed, /Task 0 .*America\/Los_Angeles/);
  assert.match(mixed, /Task 1 .*Europe\/London/);
});

test("schedules the short form can't express fall back to cronstrue's wording", () => {
  const cron = (expr: string): Cron => ({
    id: "c",
    ownerScopeId: personalScope("U1"),
    owner: "U1",
    createdBy: "U1",
    createdAt: 0,
    enabled: true,
    title: "T",
    action: "x",
    schedule: { cron: expr, timezone: "UTC" },
  });
  assert.match(renderStandingObligations([cron("0 8 * * 1-5")], [], []), /- T — 8:00 AM Mon\/Tue\/Wed\/Thu\/Fri$/m);
  assert.match(renderStandingObligations([cron("0 8 * * 1#2")], [], []), /second Monday/);
  assert.match(renderStandingObligations([cron("0 8 1 * *")], [], []), /day 1 of the month/);
  assert.match(renderStandingObligations([cron("17 * * * *")], [], []), /- T — At 17 minutes past the hour$/m);
});

test("standing obligations list a webhook by its title, falling back to its task", () => {
  const hook = {
    id: "wh-1",
    ownerScopeId: personalScope("u1"),
    owner: "u1",
    createdBy: "u1",
    createdAt: 0,
    enabled: true,
    action: "triage the issue and post a summary",
    verification: { scheme: "github" as const },
  };
  const text = renderStandingObligations(
    [],
    [
      { ...hook, title: "GitHub issue triage" },
      { ...hook, id: "wh-2" },
    ],
    [],
  );
  assert.match(text, /^- Webhook: GitHub issue triage$/m);
  assert.match(text, /^- Webhook: triage the issue and post a summary$/m);
});

const revision = (version: number, content: string, sessionId?: string) => ({
  scopeId: personalScope("u1"),
  content,
  version,
  updatedAt: version,
  ...(sessionId ? { sessionId } : {}),
});

function guidanceTurn(seq: number, guidance: Parameters<typeof guidanceUpdateEvent>[0], history: Item[]) {
  const event = guidanceUpdateEvent(guidance, history, "s");
  const turn = storedItem(
    { kind: "UserMessage", text: "hi", body: { environment: event.text, guidanceSnapshot: event.record } },
    { sessionId: "s", seq, createdAt: seq },
  );
  return { event, history: [...history, turn] };
}

test("a guidance change made in another session is announced once on this session's next turn", () => {
  const v1 = revision(1, "Be brief.");
  const v2 = revision(2, "Be brief.\nNever cite a PR by bare number.", "1aedf13a-0000-4000-8000-000000000000");
  const first = guidanceTurn(1, { version: 1, personal: true, revisions: [v1] }, []);
  assert.equal(first.event.text, "");
  const second = guidanceTurn(2, { version: 2, personal: true, revisions: [v2, v1] }, first.history);
  assert.equal(
    second.event.text,
    'In a different session (1aedf13) the user updated their standing guidance: "Never cite a PR by bare number.". ' +
      "Follow it moving forward but no need to directly mention you're doing so.",
  );
  assert.equal(guidanceTurn(3, { version: 2, personal: true, revisions: [v2, v1] }, second.history).event.text, "");
});

test("guidance this session wrote itself is not announced back to it", () => {
  const v1 = revision(1, "Be brief.");
  const v2 = revision(2, "Be terse.", "s");
  const first = guidanceTurn(1, { version: 1, personal: true, revisions: [v1] }, []);
  assert.equal(guidanceTurn(2, { version: 2, personal: true, revisions: [v2, v1] }, first.history).event.text, "");
});

test("removed guidance and edits made outside any session are announced too", () => {
  const v1 = revision(1, "Be brief.\nUse metric units.");
  const v2 = revision(2, "Be brief.");
  const first = guidanceTurn(1, { version: 1, personal: false, revisions: [v1] }, []);
  assert.equal(
    guidanceTurn(2, { version: 2, personal: false, revisions: [v2, v1] }, first.history).event.text,
    'Outside this session this conversation\'s standing guidance was updated, removing: "Use metric units.". ' +
      "Follow it moving forward but no need to directly mention you're doing so.",
  );
});

test("when the revision this session last saw has been pruned, the notice points at the current instructions", () => {
  const first = guidanceTurn(1, { version: 1, personal: true, revisions: [revision(1, "Be brief.")] }, []);
  assert.equal(
    guidanceTurn(2, { version: 40, personal: true, revisions: [revision(40, "Be terse.", "other")] }, first.history)
      .event.text,
    "In a different session (other) the user updated their standing guidance; the current text is in your instructions. " +
      "Follow it moving forward but no need to directly mention you're doing so.",
  );
});

test("addConversationBlocks omits credentials with unscreened service and strips edited account labels while keeping actor labels", async () => {
  const scope = scopeId("channel", "C1");
  const cred = (id: string, ownerId: string, service: string, accountLabel: string) => ({
    id,
    ownerId,
    service,
    accountLabel,
    kind: "env" as const,
    envKey: "T",
    fingerprint: "",
    createdAt: 0,
    updatedAt: 0,
  });
  const [own, ok, late, edited, serviceEdited] = [
    cred("1", "U1", "github", "own-acct"),
    cred("2", "U2", "linear", "team-ok"),
    cred("3", "U2", "stripe", "unscreened-late"),
    cred("4", "U2", "vercel", "edited-after"),
    cred("5", "U2", "changed-svc", "team-ok"),
  ];
  const sharedConnector = {
    ...cred("6", "U2", "github", ""),
    managed: "connector" as const,
    host: "github.com",
  };
  const blocks: Record<string, string> = {};
  const shared = [ok, late, edited, serviceEdited, sharedConnector];
  const grants = shared.map((credential) => ({
    grant: {
      id: credential.id,
      credentialId: credential.id,
      ownerId: "U2",
      audienceScopeId: scope,
      mode: "standing" as const,
      purpose: "t",
      status: "active" as const,
      createdAt: 0,
    },
    credential,
  }));
  const turn: Parameters<typeof addConversationBlocks>[0] = {
    deps: {} as Parameters<typeof addConversationBlocks>[0]["deps"],
    actor: { id: "U1", type: "internal", displayName: "Bob" },
    conversation: { kind: "channel", threadRef: "ch:C1:t1", channelRef: "C1", audience: [] },
    scopeId: scope,
    external: false,
    turnContextBlocks: blocks,
    credentialDescriptions: [
      ...[own, ok, late, edited, serviceEdited].map((c) => ({
        handle: `${c.service}:${c.id}`,
        ownerId: c.ownerId,
        credentialId: c.id,
        description: c.service,
      })),
      {
        handle: "connector:github.com",
        ownerId: "U2",
        credentialId: sharedConnector.id,
        description: "github.com connector",
      },
    ],
    openOwnerKeychain: true,
    scopeKeychainGrants: async () => grants,
    rosterMembers: undefined,
    keychain: {
      members: [
        { id: "U1", displayName: "Bob" },
        { id: "U2", displayName: "Alice" },
      ],
      entriesByOwner: new Map([
        ["U1", [own]],
        ["U2", [...shared, cred("7", "U2", "private-service", "private-label")]],
      ]),
      connectorsByOwner: new Map(),
      asks: [],
    },
    keychainNames: [{ id: "U2" }],
    screenedCredentials: new Map([
      ["2", { service: "linear", label: "linear (team-ok)" }],
      ["4", { service: "vercel", label: "vercel (before-edit)" }],
      ["5", { service: "orig-svc", label: "orig-svc (team-ok)" }],
    ]),
    control: {
      actorId: "U1",
      keychainMembers: [{ id: "U2", type: "internal" }],
      internalAudience: true,
      botActor: true,
    },
  };
  await addConversationBlocks(turn);
  assert.doesNotMatch(blocks["Credentials"] ?? "", /shared with this conversation/, "bot-started work gets no count");
  await addConversationBlocks({ ...turn, control: { ...turn.control!, botActor: false, ownerConnections: true } });
  const text = blocks["Credentials"] ?? "";
  assert.ok(text.includes("github (own-acct)") && text.includes("linear (team-ok)"));
  assert.ok(text.includes("`vercel:4` — vercel;") && text.includes("`connector:github.com`"));
  assert.ok(!text.includes("stripe") && !text.includes("unscreened-late") && !text.includes("edited-after"));
  assert.ok(!text.includes("changed-svc"));
  assert.match(text, /^1 credential is owned by someone here but not shared/m);
  assert.doesNotMatch(text, /private-service|private-label/);
});
