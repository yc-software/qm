import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "./support/build-app.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import { testConfig } from "./support/test-config.ts";
import { scopeId, type ScopeId } from "../src/types.ts";
import { ambientTenant } from "../src/tenants/context.ts";
import { confirmSheetHtml } from "../src/bot-connections/confirm-sheet.ts";
import type { BotConnectionView } from "../src/api/app-bot-connections.ts";
import { sleep } from "../src/util/async.ts";

const MAYA = "U_MAYA";
const SAM = "U_SAM";
const DEVON = "U_DEVON";
const NADIA = "U_NADIA";
const CANARY = "CANARY-PRIVATE-INSTRUCTIONS";
const FAQ = "faq/expenses.md";
const BUDGET = "budget/q4.md";

async function teams() {
  const composed: string[] = [];
  const during: { compose?: () => Promise<unknown> } = {};
  const mock = createMockAgent();
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "bot-connections-")) }), {
    agent: {
      ...mock,
      oneShot: async (system, prompt, purpose) => {
        if (purpose !== "bot_connection_reply") return mock.oneShot!(system, prompt, purpose);
        composed.push(system + prompt);
        await during.compose?.();
        during.compose = undefined;
        const { question, files } = JSON.parse(prompt) as { question: string; files: { path: string; text: string }[] };
        const used = files.filter((file) => question.includes(file.text.split("\n")[0]!));
        return JSON.stringify({
          covered: used.length === question.split(" and ").length,
          answer: used.map((file) => file.text.split("\n")[1]).join(" "),
        });
      },
    },
  });
  const { app } = built;
  const tenant = ambientTenant();
  const people = [MAYA, SAM, DEVON, NADIA];
  for (const who of people) await built.featureFlags.setEnabled("personas", scopeId("personal", who), true, "admin");
  await app.upsertDirectory(people.map((who) => ({ principalId: who, displayName: who.slice(2), type: "internal" })));
  const team = async (owner: string, name: string, members: string[], instructions = "") => {
    const project = (await app.createProject(owner, name))!;
    for (const member of members) await app.addProjectMember(project.id, owner, member);
    const bot = await app.personas!.create(owner, { name: `${name} Bot`, instructions });
    const botId = (bot as { value: { id: string } }).value.id;
    await app.personas!.setAccess(owner, botId, [
      { scopeId: scopeId("personal", owner), role: "owner" },
      { scopeId: project.scopeId as ScopeId, role: "read" },
    ]);
    const room = (await app.standingBotSession(tenant, owner, {
      scopeId: project.scopeId as ScopeId,
      personaId: botId,
    }))!;
    return { project, botId, room, scope: project.scopeId as ScopeId };
  };
  const sales = await team(MAYA, "Sales", [SAM]);
  const finance = await team(DEVON, "Finance", [], CANARY);
  const drive = (await app.botDrive(tenant, DEVON, finance.room.id))!;
  const save = async (path: string, text: string) => {
    const saved = await drive.commit({ opId: `${path}:${text}`, path, content: Buffer.from(text) });
    assert.ok(saved.ok);
    return saved.revision.seq;
  };
  const faqSeq = await save(FAQ, "expense review\nTwo business days.");
  await save(BUDGET, "runway\n$120,000 allocated.");
  const confirm = async (who: string, id: string, fields: Record<string, string | string[]>) => {
    const sheet = await app.botConfirmSheet(tenant, who, id);
    assert.ok(sheet && sheet.action !== "moved", `${who} has a sheet for ${id}`);
    const form = new URLSearchParams({ nonce: sheet.nonce });
    for (const [name, value] of Object.entries(fields)) for (const one of [value].flat()) form.append(name, one);
    return { sheet, form, outcome: await app.commitBotConfirmation(tenant, who, id, form) };
  };
  const view = async (who: string, room: { id: string }): Promise<BotConnectionView> =>
    (await app.botConnections(tenant, who, room.id))!.connections[0]!;
  const ask = async (who: string, question: string, to?: Parameters<typeof app.askConnectedBot>[3]) => {
    const target = to ?? { code: (await app.mintBotConnectCode(tenant, DEVON, finance.room.id))!.code };
    const asked = await app.askConnectedBot(tenant, who, sales.room.id, target, question);
    assert.ok(asked.ok, JSON.stringify(asked));
    return asked.exchangeId;
  };
  const settled = async (exchangeId: string, state: string) => {
    for (let tries = 0; tries < 200; tries++) {
      await app.advanceBotExchange(tenant, exchangeId);
      const seen = state === "held" ? await view(DEVON, finance.room) : await view(MAYA, sales.room);
      const found = seen.exchanges.find((exchange) => exchange.id === exchangeId);
      if (found?.state === state) return found;
      await sleep(25);
    }
    throw new Error(`exchange ${exchangeId} never became ${state}`);
  };
  const connected = async (rule: "ask" | "auto", question = "expense review") => {
    const first = await ask(MAYA, question);
    assert.equal((await confirm(MAYA, first, { decision: "send" })).outcome.status, "done");
    const { id } = await view(DEVON, finance.room);
    const approved = await confirm(DEVON, id, {
      decision: "connect",
      rule,
      ...(rule === "auto" ? { pin: `${faqSeq}:${FAQ}` } : {}),
    });
    assert.equal(approved.outcome.status, "done");
    return { connectionId: id, first };
  };
  return { app, tenant, sales, finance, save, confirm, view, ask, settled, connected, composed, during, faqSeq };
}

test("two owners connect their Bots, and an approved reply is the only thing that crosses", async () => {
  const t = await teams();
  assert.equal(
    (
      await t.app.askConnectedBot(
        t.tenant,
        MAYA,
        t.sales.room.id,
        { personaId: t.finance.botId, scopeId: t.finance.scope },
        "hi",
      )
    ).ok,
    false,
    "a room the asker cannot open is not askable by name",
  );
  assert.equal((await t.app.askConnectedBot(t.tenant, SAM, t.sales.room.id, { code: "nope" }, "hi")).ok, false);
  const { connectionId, first } = await t.connected("ask");
  await t.settled(first, "held");
  const [asking] = (await t.view(MAYA, t.sales.room)).exchanges;
  assert.deepEqual([asking!.state, asking!.reply], ["waiting", undefined], "the asking team sees no draft or hold");
  const unsent = await t.ask(MAYA, "never sent", { connectionId });
  await t.confirm(MAYA, unsent, { decision: "cancel" });
  assert.deepEqual(
    (await t.view(DEVON, t.finance.room)).exchanges.map((exchange) => exchange.id),
    [first],
    "a question that was not sent never reaches the other team",
  );
  assert.equal(await t.app.botConnections(t.tenant, MAYA, t.finance.room.id), null);
  assert.equal(await t.app.botConfirmSheet(t.tenant, MAYA, first), null, "the asker cannot release the reply");
  assert.equal(await t.app.botConfirmSheet(t.tenant, SAM, connectionId), null);
  const needing = await t.app.botRoomsNeedingOwner(t.tenant, DEVON, [
    { id: t.finance.room.id, botRootId: t.finance.room.id },
  ]);
  assert.deepEqual([...needing], [t.finance.room.id], "the held reply shows as Needs you for the owner");
  const released = await t.confirm(DEVON, first, { decision: "release", reply: "Two business days, usually." });
  assert.equal(released.outcome.status, "done");
  assert.equal(
    (await t.app.commitBotConfirmation(t.tenant, DEVON, first, released.form)).status,
    "expired",
    "a confirmation works once",
  );
  const answered = await t.settled(first, "released");
  assert.equal(answered.reply, "Two business days, usually.");
  assert.ok(t.composed.length > 0 && t.composed.every((prompt) => !prompt.includes(CANARY)));
  const later = await t.ask(SAM, "expense review", { connectionId });
  assert.equal(
    (await t.confirm(SAM, later, { decision: "send" })).outcome.status,
    "done",
    "a member asks once connected",
  );
});

test("auto-reply answers only from the pinned version and holds everything else for the owner", async () => {
  const t = await teams();
  const { connectionId, first } = await t.connected("auto");
  const auto = await t.settled(first, "released");
  assert.equal(auto.reply, "Two business days.");
  const mixed = await t.ask(MAYA, "expense review and runway", { connectionId });
  await t.confirm(MAYA, mixed, { decision: "send" });
  await t.settled(mixed, "held");
  const sheet = await t.app.botConfirmSheet(t.tenant, DEVON, mixed);
  assert.ok(sheet?.action === "release" && sheet.holdReason === "not_covered");
  assert.deepEqual(sheet.sources, [
    { path: FAQ, seq: t.faqSeq, pinned: true },
    { path: BUDGET, seq: sheet.sources[1]!.seq, pinned: false },
  ]);
  assert.match(
    confirmSheetHtml(sheet),
    /budget\/q4\.md[^<]*which only your team can open.*WILL be shared with Sales \(2 people\)/s,
  );
  await t.save(FAQ, "expense review\nFive business days.");
  assert.deepEqual((await t.view(DEVON, t.finance.room)).stalePins, [FAQ]);
  const edited = await t.ask(MAYA, "expense review", { connectionId });
  await t.confirm(MAYA, edited, { decision: "send" });
  await t.settled(edited, "held");
  const review = await t.app.botConfirmSheet(t.tenant, DEVON, edited);
  assert.ok(review?.action === "release" && review.holdReason === "file_changed");
  assert.equal(
    (await t.view(DEVON, t.finance.room)).review,
    `/confirm/${connectionId}`,
    "re-approve shows as Needs you",
  );
  const pin = `${await t.save(FAQ, "expense review\nSix business days.")}:${FAQ}`;
  await t.confirm(DEVON, connectionId, { decision: "connect", rule: "auto", pin });
  const switched = await t.ask(MAYA, "expense review", { connectionId });
  await t.confirm(MAYA, switched, { decision: "send" });
  t.during.compose = () => t.confirm(DEVON, connectionId, { decision: "connect", rule: "ask" });
  await t.settled(switched, "held");
  await t.confirm(DEVON, connectionId, { decision: "connect", rule: "auto", pin });
  await t.app.personas!.setAccess(DEVON, t.finance.botId, [
    { scopeId: scopeId("personal", NADIA), role: "owner" },
    { scopeId: t.finance.scope, role: "read" },
  ]);
  const orphaned = await t.ask(MAYA, "expense review", { connectionId });
  await t.confirm(MAYA, orphaned, { decision: "send" });
  await t.app.advanceBotExchange(t.tenant, orphaned);
  const after = await t.view(MAYA, t.sales.room);
  assert.deepEqual(
    [after.state, after.exchanges.find((exchange) => exchange.id === orphaned)!.state],
    ["paused", "waiting"],
    "an approval stops counting once its owner no longer owns the Bot",
  );
});

test("a new person in the asking team pauses the connection before anything more is sent", async () => {
  const t = await teams();
  const { connectionId, first } = await t.connected("auto");
  await t.settled(first, "released");
  const early = await t.ask(MAYA, "runway", { connectionId });
  await t.confirm(MAYA, early, { decision: "send" });
  await t.settled(early, "held");
  const sheet = await t.app.botConfirmSheet(t.tenant, DEVON, early);
  assert.ok(sheet && sheet.action === "release");
  const racing = await t.ask(MAYA, "expense review", { connectionId });
  await t.confirm(MAYA, racing, { decision: "send" });
  t.during.compose = () => t.app.addProjectMember(t.sales.project.id, MAYA, NADIA);
  const stopped = await t.settled(racing, "held");
  assert.equal(stopped.reply, undefined, "the answer written while she joined is not delivered");
  assert.equal((await t.view(DEVON, t.finance.room)).state, "paused");
  const stale = new URLSearchParams({ nonce: sheet.nonce, decision: "release", reply: "$120,000" });
  assert.equal((await t.app.commitBotConfirmation(t.tenant, DEVON, early, stale)).status, "changed");
  assert.deepEqual(await t.app.botConfirmSheet(t.tenant, DEVON, racing), {
    action: "moved",
    to: `/confirm/${connectionId}`,
  });
  await t.confirm(DEVON, connectionId, { decision: "connect", rule: "ask" });
  const reviewed = await t.confirm(DEVON, racing, { decision: "release", reply: "Two business days." });
  assert.equal(reviewed.outcome.status, "done");
  assert.match(reviewed.outcome.status === "done" ? reviewed.outcome.message : "", /Sales \(3 people\)/);
});

test("disconnecting discards an open draft, and asking again waits for the owner", async () => {
  const t = await teams();
  const { connectionId, first } = await t.connected("ask");
  await t.settled(first, "held");
  const open = await t.app.botConfirmSheet(t.tenant, DEVON, first);
  assert.ok(open && open.action === "release");
  assert.equal(await t.app.endBotConnection(t.tenant, SAM, connectionId), false, "only an owner disconnects");
  assert.equal(await t.app.endBotConnection(t.tenant, MAYA, connectionId), true);
  const form = new URLSearchParams({ nonce: open.nonce, decision: "release", reply: "Two business days." });
  assert.notEqual((await t.app.commitBotConfirmation(t.tenant, DEVON, first, form)).status, "done");
  assert.equal(await t.app.botConfirmSheet(t.tenant, DEVON, first), null, "the draft card is gone on every surface");
  const ended = await t.view(MAYA, t.sales.room);
  assert.deepEqual(
    [ended.state, ended.exchanges[0]!.state, ended.exchanges[0]!.reply],
    ["ended", "cancelled", undefined],
  );
  const again = await t.ask(MAYA, "expense review", { connectionId });
  await t.confirm(MAYA, again, { decision: "send" });
  await t.app.advanceBotExchange(t.tenant, again);
  const requested = await t.view(MAYA, t.sales.room);
  assert.equal(requested.state, "requested", "asking again does not reconnect by itself");
  assert.equal(requested.exchanges.find((exchange) => exchange.id === again)!.state, "waiting");
});

test("declining one reply keeps the connection, and auto-reply needs files the owner ticked", async () => {
  const t = await teams();
  const { connectionId, first } = await t.connected("ask");
  await t.settled(first, "held");
  assert.equal((await t.confirm(DEVON, first, { decision: "decline" })).outcome.status, "done");
  const kept = await t.view(MAYA, t.sales.room);
  assert.deepEqual([kept.state, kept.exchanges[0]!.state], ["active", "declined"]);
  const manage = await t.app.botConfirmSheet(t.tenant, DEVON, connectionId);
  assert.ok(manage && manage.action === "connect");
  const html = confirmSheetHtml(manage);
  assert.equal(html.split('type="checkbox"').length - 1, 2, "both Drive files are offered");
  assert.equal(html.split("checked").length - 1, 1, "only Ask me before replying starts selected");
  const bare = await t.app.commitBotConfirmation(
    t.tenant,
    DEVON,
    connectionId,
    new URLSearchParams({ nonce: manage.nonce, decision: "connect", rule: "auto" }),
  );
  assert.equal(bare.status, "invalid");
  assert.equal((await t.view(DEVON, t.finance.room)).replyRule, "ask", "nothing changed");
  const old = await t.confirm(DEVON, connectionId, {
    decision: "connect",
    rule: "auto",
    pin: `${t.faqSeq + 9}:${FAQ}`,
  });
  assert.equal(old.outcome.status, "changed", "a version that is not the current one cannot be pinned");
});

test("Bots with the same people talk without setup until their audiences differ", async () => {
  const t = await teams();
  const qa = await t.app.personas!.create(MAYA, { name: "QA Bot" });
  const qaId = (qa as { value: { id: string } }).value.id;
  const share = (team: ScopeId[]) =>
    t.app.personas!.setAccess(MAYA, qaId, [
      { scopeId: scopeId("personal", MAYA), role: "owner" },
      ...team.map((grantee) => ({ scopeId: grantee, role: "read" as const })),
    ]);
  await share([t.sales.scope]);
  await t.app.standingBotSession(t.tenant, MAYA, { scopeId: t.sales.scope, personaId: qaId });
  const to = { personaId: qaId, scopeId: t.sales.scope };
  const asked = await t.app.askConnectedBot(t.tenant, SAM, t.sales.room.id, to, "ready?");
  assert.deepEqual([asked.ok, asked.ok && asked.review], [true, null], "no confirmation for the same audience");
  const answered = await t.settled((asked as { exchangeId: string }).exchangeId, "released");
  assert.ok(answered.reply);
  await share([]);
  const { id } = await t.view(MAYA, t.sales.room);
  const later = await t.ask(MAYA, "still ready?", { connectionId: id });
  await t.confirm(MAYA, later, { decision: "send" });
  await t.app.advanceBotExchange(t.tenant, later);
  const paused = await t.view(MAYA, t.sales.room);
  assert.deepEqual(
    [paused.state, paused.exchanges.find((exchange) => exchange.id === later)!.state],
    ["paused", "waiting"],
  );
});
