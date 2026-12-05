import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { signedHeaders } from "../plugins/chassis/src/core-client.ts";
import { createServer } from "../src/api/server.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { mintSignedPayload } from "../src/auth/signed-token.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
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
  const save = async (path: string, text: string | Uint8Array) => {
    const saved = await drive.commit({ opId: `${path}:${text.length}:${text}`, path, content: Buffer.from(text) });
    assert.ok(saved.ok);
    return saved.revision.seq;
  };
  const faqSeq = await save(FAQ, "expense review\nTwo business days.");
  await save(BUDGET, "runway\n$120,000 allocated.");
  const confirm = async (who: string, id: string, fields: Record<string, string | string[]>) => {
    const sheet = await app.botConfirmSheet(tenant, who, id);
    assert.ok(sheet && sheet.action !== "moved", `${who} has a sheet for ${id}`);
    const form = new URLSearchParams();
    for (const [name, value] of Object.entries(fields)) for (const one of [value].flat()) form.append(name, one);
    return { sheet, form, outcome: await app.commitBotConfirmation(tenant, who, id, form, sheet.binding) };
  };
  const view = async (who: string, room: { id: string }): Promise<BotConnectionView> =>
    (await app.botConnections(tenant, who, room.id))!.connections[0]!;
  const ask = async (who: string, question: string, to?: Parameters<typeof app.askConnectedBot>[3]) => {
    const target = to ?? { code: (await app.mintBotConnectCode(tenant, DEVON, finance.room.id))!.code };
    const asked = await app.askConnectedBot(tenant, who, sales.room.id, target, question);
    assert.ok(asked.ok, JSON.stringify(asked));
    return asked.exchangeId;
  };
  const eventually = async <T>(exchangeId: string, what: string, read: () => Promise<T | undefined>): Promise<T> => {
    for (let tries = 0; tries < 200; tries++) {
      await app.advanceBotExchange(tenant, exchangeId);
      const seen = await read();
      if (seen) return seen;
      await sleep(25);
    }
    throw new Error(`exchange ${exchangeId} never became ${what}`);
  };
  const settled = (exchangeId: string, state: string) =>
    eventually(exchangeId, state, async () =>
      (state === "held" ? await view(DEVON, finance.room) : await view(MAYA, sales.room)).exchanges.find(
        (exchange) => exchange.id === exchangeId && exchange.state === state,
      ),
    );
  const paused = (exchangeId: string) =>
    eventually(exchangeId, "paused", async () => {
      const seen = await view(MAYA, sales.room);
      return seen.state === "paused" ? seen : undefined;
    });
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
  return {
    built,
    app,
    tenant,
    sales,
    finance,
    save,
    confirm,
    view,
    ask,
    settled,
    paused,
    connected,
    composed,
    during,
    faqSeq,
  };
}

test("two owners connect their Bots, and an approved reply is the only thing that crosses", async () => {
  const t = await teams();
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
    (await t.app.commitBotConfirmation(t.tenant, DEVON, first, released.form, released.sheet.binding)).status,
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
    confirmSheetHtml({ ...sheet, seal: "" }),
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
  const manage = confirmSheetHtml({
    ...(await t.app.botConfirmSheet(t.tenant, DEVON, connectionId))!,
    seal: "",
  } as never);
  assert.match(manage, /value="auto" checked/, "Manage opens on the rule in force");
  assert.match(manage, /:faq\/expenses\.md" checked/, "and keeps the file that is shared now ticked");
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
  const after = await t.paused(orphaned);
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
  const stale = new URLSearchParams({ decision: "release", reply: "$120,000" });
  assert.equal((await t.app.commitBotConfirmation(t.tenant, DEVON, early, stale, sheet.binding)).status, "changed");
  assert.deepEqual(await t.app.botConfirmSheet(t.tenant, DEVON, racing), {
    action: "moved",
    to: `/confirm/${connectionId}`,
  });
  await t.confirm(DEVON, connectionId, { decision: "connect", rule: "ask" });
  const reviewed = await t.confirm(DEVON, racing, { decision: "release", reply: "Two business days." });
  assert.equal(reviewed.outcome.status, "done");
  assert.match(reviewed.outcome.status === "done" ? reviewed.outcome.message : "", /Sales \(3 people\)/);
});

test("declining a request ends it, only the asker withdraws, and a draft that fails still reaches the owner", async () => {
  const t = await teams();
  const unsent = await t.ask(MAYA, "expense review");
  assert.equal(await t.app.withdrawBotAsk(t.tenant, SAM, unsent), false, "someone else's question");
  assert.equal(await t.app.withdrawBotAsk(t.tenant, MAYA, unsent), true);
  assert.equal((await t.app.botConnections(t.tenant, MAYA, t.sales.room.id))!.connections.length, 0);
  const refused = await t.ask(MAYA, "expense review");
  await t.confirm(MAYA, refused, { decision: "send" });
  const { id } = await t.view(DEVON, t.finance.room);
  assert.equal((await t.confirm(DEVON, id, { decision: "decline" })).outcome.status, "done");
  const declined = await t.view(MAYA, t.sales.room);
  assert.deepEqual(
    [declined.state, declined.exchanges.find((asked) => asked.id === refused)!.state],
    ["ended", "cancelled"],
  );
  const { connectionId, first } = await t.connected("ask");
  await t.settled(first, "held");
  assert.equal(await t.app.withdrawBotAsk(t.tenant, MAYA, first), true);
  assert.equal((await t.view(MAYA, t.sales.room)).exchanges.find((asked) => asked.id === first)!.state, "cancelled");
  t.during.compose = () => Promise.reject(new Error("the model refused the prompt"));
  const undrafted = await t.ask(MAYA, "expense review", { connectionId });
  await t.confirm(MAYA, undrafted, { decision: "send" });
  await t.settled(undrafted, "held");
  t.during.compose = undefined;
  const byHand = await t.app.botConfirmSheet(t.tenant, DEVON, undrafted);
  assert.ok(byHand?.action === "release" && byHand.draft === "", "the owner can still answer by hand");
});

test("disconnecting discards an open draft, and asking again waits for the owner", async () => {
  const t = await teams();
  const { connectionId, first } = await t.connected("ask");
  await t.settled(first, "held");
  const open = await t.app.botConfirmSheet(t.tenant, DEVON, first);
  assert.ok(open && open.action === "release");
  assert.equal(await t.app.endBotConnection(t.tenant, SAM, connectionId), false, "only an owner disconnects");
  assert.equal(await t.app.endBotConnection(t.tenant, MAYA, connectionId), true);
  const form = new URLSearchParams({ decision: "release", reply: "Two business days." });
  assert.notEqual((await t.app.commitBotConfirmation(t.tenant, DEVON, first, form, open.binding)).status, "done");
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
  assert.deepEqual(
    [requested.state, requested.direct],
    ["requested", false],
    "asking again does not reconnect by itself, and a connection waiting for approval is not a same-people one",
  );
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
  const html = confirmSheetHtml({ ...manage, seal: "" });
  assert.equal(html.split('type="checkbox"').length - 1, 2, "both Drive files are offered");
  assert.equal(html.split("checked").length - 1, 1, "only Ask me before replying starts selected");
  const bare = await t.app.commitBotConfirmation(
    t.tenant,
    DEVON,
    connectionId,
    new URLSearchParams({ decision: "connect", rule: "auto" }),
    manage.binding,
  );
  assert.equal(bare.status, "invalid");
  assert.equal((await t.view(DEVON, t.finance.room)).replyRule, "ask", "nothing changed");
  const old = await t.confirm(DEVON, connectionId, {
    decision: "connect",
    rule: "auto",
    pin: `${t.faqSeq + 9}:${FAQ}`,
  });
  assert.equal(old.outcome.status, "changed", "a version that is not the current one cannot be pinned");
  const logo = await t.save("logo.bin", Uint8Array.of(0xff, 0xfe, 0xfd));
  const pin = [`${logo}:logo.bin`, `${t.faqSeq}:${FAQ}`];
  assert.equal(
    (await t.confirm(DEVON, connectionId, { decision: "connect", rule: "auto", pin })).outcome.status,
    "done",
  );
  const partial = await t.ask(MAYA, "expense review", { connectionId });
  await t.confirm(MAYA, partial, { decision: "send" });
  await t.settled(partial, "held");
  const unread = await t.app.botConfirmSheet(t.tenant, DEVON, partial);
  assert.ok(
    unread?.action === "release" && unread.holdReason === "file_unread",
    "no auto-reply from part of the files",
  );
  assert.deepEqual(
    unread.sources.find((file) => file.path === "logo.bin"),
    { path: "logo.bin", seq: logo, pinned: true, unread: "not_text" },
  );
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
  const qaRoom = (await t.app.standingBotSession(t.tenant, MAYA, { scopeId: t.sales.scope, personaId: qaId }))!;
  const offered = async (who: string) => (await t.app.botConnections(t.tenant, who, t.sales.room.id))!.askable;
  assert.deepEqual(
    await offered(MAYA),
    [{ roomId: qaRoom.id, bot: "QA Bot", team: "Sales" }],
    "only Bots of the same team are listed",
  );
  assert.deepEqual(await offered(SAM), [], "and only to the owner");
  const elsewhere = await t.app.askConnectedBot(t.tenant, MAYA, t.sales.room.id, { roomId: t.finance.room.id }, "hi");
  assert.equal(elsewhere.ok, false, "another team's Bot cannot be picked by id");
  const started = await t.app.askConnectedBot(t.tenant, MAYA, t.sales.room.id, { roomId: qaRoom.id }, "ready?");
  assert.deepEqual([started.ok, started.ok && started.review], [true, null], "no confirmation for the same audience");
  const answered = await t.settled((started as { exchangeId: string }).exchangeId, "released");
  assert.ok(answered.reply);
  const { id, direct } = await t.view(MAYA, t.sales.room);
  assert.equal(direct, true);
  const member = await t.app.askConnectedBot(t.tenant, SAM, t.sales.room.id, { connectionId: id }, "and now?");
  assert.equal(member.ok && member.review, null, "a member asks with no confirmation either");
  assert.equal(await t.app.endBotConnection(t.tenant, MAYA, id), true);
  assert.deepEqual(
    (await offered(MAYA)).map((bot) => bot.roomId),
    [qaRoom.id],
    "a disconnected Bot is offered again",
  );
  const again = await t.app.askConnectedBot(t.tenant, MAYA, t.sales.room.id, { connectionId: id }, "back?");
  assert.equal(again.ok && again.review, null, "and reconnects with no approval while the readers are the same");
  await share([]);
  const later = await t.ask(MAYA, "still ready?", { connectionId: id });
  await t.confirm(MAYA, later, { decision: "send" });
  const paused = await t.paused(later);
  assert.deepEqual(
    [paused.state, paused.exchanges.find((exchange) => exchange.id === later)!.state],
    ["paused", "waiting"],
  );
});

test("a question withdrawn after same-people Bots pause stays hidden from members outside the asking chat", async () => {
  const t = await teams();
  const qa = await t.app.personas!.create(MAYA, { name: "QA Bot" });
  const qaId = (qa as { value: { id: string } }).value.id;
  await t.app.personas!.setAccess(MAYA, qaId, [
    { scopeId: scopeId("personal", MAYA), role: "owner" },
    { scopeId: t.sales.scope, role: "read" },
  ]);
  const qaRoom = (await t.app.standingBotSession(t.tenant, MAYA, { scopeId: t.sales.scope, personaId: qaId }))!;
  const started = await t.app.askConnectedBot(t.tenant, MAYA, t.sales.room.id, { roomId: qaRoom.id }, "ready?");
  assert.ok(started.ok);
  await t.settled(started.exchangeId, "released");
  const { id } = await t.view(MAYA, t.sales.room);
  await t.app.personas!.setAccess(MAYA, t.sales.botId, [{ scopeId: scopeId("personal", MAYA), role: "owner" }]);
  const unseen = await t.ask(MAYA, "for my eyes only", { connectionId: id });
  await t.confirm(MAYA, unseen, { decision: "send" });
  await t.paused(unseen);
  assert.equal(await t.app.withdrawBotAsk(t.tenant, MAYA, unseen), true);
  assert.deepEqual(
    (await t.view(SAM, qaRoom)).exchanges.map((exchange) => exchange.state),
    ["released"],
  );
});

test("only the seal printed on a person's own confirmation page commits it, and only once", async () => {
  const t = await teams();
  const secret = "shared-source-auth-secret-for-tests-0001";
  const identity = "portal-only-identity-secret-for-tests-01";
  const server = createServer(t.app, {
    ...testCore(t.built),
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    signingSecret: secret,
    capabilitySecret: "core-only-capability-secret-for-tests-01",
    portalIdentitySecret: identity,
    production: true,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const hit = async (who: string, id: string, form?: Record<string, string>) => {
    const path = `/v1/bot-confirmations/${id}?nonce=${crypto.randomUUID()}`;
    const body = form ? JSON.stringify({ form: new URLSearchParams(form).toString() }) : "";
    const response = await fetch(`${base}${path}`, {
      method: form ? "POST" : "GET",
      headers: {
        ...signedHeaders(secret, form ? "POST" : "GET", path, body),
        "x-portal-identity": await mintSignedPayload({ p: who, exp: Date.now() + 60_000 }, identity),
        ...(form ? { "content-type": "application/json" } : {}),
      },
      ...(form ? { body } : {}),
    });
    const page = await response.text();
    return { status: response.status, seal: page.split('name="seal" value="')[1]?.split('"')[0] ?? "" };
  };
  try {
    const first = await t.ask(MAYA, "expense review");
    const other = await t.ask(MAYA, "runway", { connectionId: (await t.view(MAYA, t.sales.room)).id });
    const { seal } = await hit(MAYA, first);
    const binding = (await t.app.botConfirmSheet(t.tenant, MAYA, first)) as { binding: object };
    const refused = [
      await hit(MAYA, first, { decision: "send" }),
      await hit(MAYA, first, { decision: "send", seal: `${seal}x` }),
      await hit(MAYA, first, { decision: "send", seal: await mintSignedPayload(binding.binding, secret) }),
      await hit(MAYA, first, {
        decision: "send",
        seal: await mintSignedPayload({ ...binding.binding, use: "bot-confirmation" }, secret),
      }),
      await hit(MAYA, other, { decision: "send", seal }),
      await hit(SAM, first, { decision: "send", seal }),
    ];
    assert.deepEqual(
      refused.map((answer) => answer.status),
      [409, 409, 409, 409, 409, 409],
      "no seal, a forged seal, a token for another purpose, a seal signed with the secret plugins hold, another question and another person",
    );
    assert.equal((await t.view(MAYA, t.sales.room)).exchanges.find((asked) => asked.id === first)!.state, "proposed");
    assert.equal((await hit(MAYA, first, { decision: "send", seal })).status, 200);
    assert.equal((await hit(MAYA, first, { decision: "send", seal })).status, 409, "the same seal does not work twice");
    const { id } = await t.view(DEVON, t.finance.room);
    const owner = await hit(DEVON, id);
    assert.equal((await hit(DEVON, id, { decision: "connect", rule: "ask", seal: owner.seal })).status, 200);
    const replayed = await hit(DEVON, id, { decision: "decline", seal: owner.seal });
    assert.equal(replayed.status, 409, "a used approval page cannot disconnect later");
    assert.equal((await t.view(DEVON, t.finance.room)).state, "active");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
