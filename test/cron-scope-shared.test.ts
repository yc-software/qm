import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { destinationVisible, runTrigger, type TriggerDeps } from "../src/triggers/run-trigger.ts";
import { composeCronEditNotice, notifyOwnerOfCronEdit, type CronEditNoticeSink } from "../src/triggers/edit-notice.ts";
import type { Cron } from "../src/triggers/types.ts";
import { createMemoryDeliveryStore } from "../src/delivery/delivery-store.ts";
import { createIdempotencyStore } from "../src/idempotency/idempotency-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { scopeId, type Destination, type TurnRequest, type TurnResult } from "../src/types.ts";
import { testMap } from "./support/test-database.ts";

const members = [
  { id: "U-carol", type: "internal" as const },
  { id: "U2", type: "internal" as const },
];
const toChannel: Destination = { type: "slack", target: "C-eng", audienceScopeId: scopeId("channel", "C-eng") };

function captureDeps(): { deps: TriggerDeps; seen: TurnRequest[] } {
  const seen: TurnRequest[] = [];
  const run = async (req: TurnRequest): Promise<TurnResult> => {
    seen.push(req);
    return { status: "ok", reply: "digest" };
  };
  return {
    deps: {
      deliveries: createMemoryDeliveryStore(),
      idempotency: createIdempotencyStore(testMap()),
      identity: createIdentityService(testMap(), { externalMembers: testMap() }),
      run,
    },
    seen,
  };
}

describe("runTrigger: a cron runs as whoever owns it", () => {
  it("a person-owned channel cron fires as its owner with the owner's keychain and delivers to the channel", async () => {
    const { deps, seen } = captureDeps();
    const out = await runTrigger(deps, {
      owner: "U-carol",
      ownerScopeId: scopeId("channel", "C-eng"),
      input: "compose",
      fireKey: "ss1",
      surface: "cron",
      destination: toChannel,
    });
    assert.equal(out.ran, true);
    const req = seen[0]!;
    assert.equal(req.actor.externalId, "U-carol");
    assert.equal(req.conversation.kind, "channel");
    assert.equal((await deps.deliveries.pending("slack")).length, 1);
  });

  it("a webhook in a channel runs as its owner", async () => {
    const { deps, seen } = captureDeps();
    await runTrigger(deps, {
      owner: "U-carol",
      ownerScopeId: scopeId("channel", "C-eng"),
      input: "event",
      fireKey: "w1",
      surface: "webhook",
    });
    assert.equal(seen[0]!.actor.externalId, "U-carol");
  });

  it("reports the owner as gone when a shared chat's current roster no longer has them", async () => {
    const { deps, seen } = captureDeps();
    deps.currentScopeMembers = async () => [members[1]!];
    const out = await runTrigger(deps, {
      owner: "U-owner",
      ownerScopeId: scopeId("group", "web:U-owner:t1"),
      input: "x",
      fireKey: "owner-left-shared-chat",
      surface: "cron",
    });
    assert.equal(out.ownerLeft, true);
    assert.equal(out.ran, false);
    assert.equal(seen.length, 0);
  });

  it("reports the owner as gone from a private channel only when its roster is known; never from a public one", async () => {
    let roster: { principalId: string; slackId?: string }[] | undefined = [{ principalId: "U2" }];
    let isPrivate = true;
    const { deps, seen } = captureDeps();
    deps.directory = {
      get: async () => ({ displayName: "Owner" }),
      channelPrivacy: async () => isPrivate,
      channelMember: async () => true,
      groupMember: async () => false,
      conversationMembers: async () => roster as never,
    };
    const spec = {
      owner: "U-carol",
      ownerScopeId: scopeId("channel", "C-eng"),
      input: "digest",
      fireKey: "left",
      surface: "cron",
    };
    assert.equal((await runTrigger(deps, spec)).ownerLeft, true);
    isPrivate = false;
    assert.equal((await runTrigger(deps, { ...spec, fireKey: "public" })).ownerLeft, undefined);
    isPrivate = true;
    roster = undefined;
    const unknown = await runTrigger(deps, { ...spec, fireKey: "unknown-roster" });
    assert.equal(unknown.ownerLeft, undefined);
    assert.equal(unknown.ran, true);
    roster = [{ principalId: "carol@example.com", slackId: "U-carol" }];
    assert.equal((await runTrigger(deps, { ...spec, fireKey: "by-slack-id" })).ran, true);
    assert.equal(seen.length, 3);
  });

  it("channel privacy comes from the current directory", async () => {
    for (const isPrivate of [true, false, undefined]) {
      const { deps, seen } = captureDeps();
      deps.currentScopeMembers = async () => members;
      deps.directory = {
        get: async () => ({ displayName: "Owner" }),
        channelPrivacy: async () => isPrivate,
        channelMember: async () => true,
        groupMember: async () => false,
      };
      await runTrigger(deps, {
        owner: "U-carol",
        ownerScopeId: scopeId("channel", "C-eng"),
        input: "digest",
        fireKey: `privacy-${isPrivate}`,
        surface: "cron",
      });
      assert.equal(seen[0]!.conversation.isPrivate, isPrivate);
    }
  });

  it("a conversation-owned cron acts as the conversation with its current members and no personal keychain", async () => {
    const { deps, seen } = captureDeps();
    deps.currentScopeMembers = async () => [{ id: "U3", type: "internal" as const }];
    const out = await runTrigger(deps, {
      owner: "system:channel:C-eng",
      ownerScopeId: scopeId("channel", "C-eng"),
      input: "x",
      fireKey: "conversation-owned",
      surface: "cron",
    });
    assert.equal(out.ran, true);
    assert.equal(seen[0]!.actor.externalId, "system:channel:C-eng");
    assert.deepEqual(
      seen[0]!.conversation.audience?.map((member) => member.externalId),
      ["U3"],
    );
  });

  it("human-owned persona triggers recheck role before idempotency, delivery, action or error notice", async () => {
    const scope = scopeId("persona", "P1");
    const fire = async (personas: TriggerDeps["personas"], spec: Partial<Parameters<typeof runTrigger>[1]>) => {
      const { deps, seen } = captureDeps();
      deps.personas = personas;
      let claimed = false;
      const base = { owner: "U-carol", ownerScopeId: scope, input: "run", fireKey: "k", surface: "cron" };
      const extras = { destination: toChannel, errorNotice: (r: string) => r, ...spec };
      const out = await runTrigger(deps, { ...base, onClaimed: async () => void (claimed = true), ...extras });
      const side = [claimed, await deps.idempotency.committed("k"), seen.length];
      return [out.authzFailed, out.ownerLeft, out.ran, ...side, (await deps.deliveries.pending("slack")).length];
    };
    const [rev, boom] = [{ role: async () => null }, { role: async () => Promise.reject(new Error("db down")) }];
    const read = { role: async (id: string, p: string) => (id === "U-carol" && p === "P1" ? ("read" as const) : null) };
    for (const x of [{ message: "ping" }, {}]) {
      assert.deepEqual(await fire(rev, x), [true, true, false, false, false, 0, 0]);
      await assert.rejects(fire(undefined, x), { message: "Cannot verify the persona role for this trigger" });
      await assert.rejects(fire(boom, x), { message: "db down" });
    }
    assert.deepEqual((await fire(rev, { surface: "webhook" })).slice(0, 5), [true, undefined, false, false, false]);
    assert.deepEqual(await fire(read, { message: "hi" }), [false, undefined, true, true, true, 0, 1]);
    assert.deepEqual((await fire(undefined, { owner: "system:persona:P1" })).slice(0, 3), [false, undefined, true]);
    assert.deepEqual((await fire(read, { owner: "system:persona:P2" })).slice(0, 3), [true, true, false]);
  });

  it("persona triggers check destination visibility separately from Bot role and never send error notices to hidden rooms", async () => {
    const scope = scopeId("persona", "P1");
    const read = { role: async (id: string, p: string) => (id === "U-carol" && p === "P1" ? ("read" as const) : null) };
    const dir: NonNullable<TriggerDeps["directory"]> = {
      channelMember: async (c, who) => c === "C-vis" && who === "U-carol",
      groupMember: async (g, who) => g === "G-vis" && who === "U-carol",
      listChannelsFor: async (who) => (who === "U-carol" ? [{ channelId: "C-vis", name: "vis" }] : []),
      conversationMembers: async (_k, id) =>
        id === "C-vis" ? [{ principalId: "U-carol", displayName: "Carol", type: "internal" }] : undefined,
      get: async () => null,
    };
    const webRooms = new Map([
      ["web:U-carol:ok", { id: "s-ok", scopeId: scopeId("group", "web:U-carol:ok"), members: new Set(["U-carol"]) }],
      ["web:U-bob:priv", { id: "s-priv", scopeId: scopeId("group", "web:U-bob:priv"), members: new Set(["U-bob"]) }],
    ]);
    const sessions: NonNullable<TriggerDeps["sessions"]> = {
      participantScopes: async () => [],
      getByThread: (async (ref: string) => webRooms.get(ref) ?? null) as never,
      getForParticipant: (async (sid: string, who: string) =>
        [...webRooms.values()].find((r) => r.id === sid && r.members.has(who)) ?? null) as never,
    };
    const fire = async (
      spec: Partial<Parameters<typeof runTrigger>[1]>,
      result: TurnResult = { status: "ok", reply: "digest" },
    ) => {
      const { deps, seen } = captureDeps();
      deps.personas = read;
      deps.directory = dir;
      deps.sessions = sessions;
      deps.run = async (req) => (seen.push(req), result);
      const out = await runTrigger(deps, {
        owner: "U-carol",
        ownerScopeId: scope,
        input: "run",
        fireKey: "k",
        surface: "cron",
        errorNotice: (r) => `err:${r}`,
        ...spec,
      });
      const pending = [
        ...(await deps.deliveries.pending("slack")),
        ...(await deps.deliveries.pending("web")),
        ...(await deps.deliveries.pending("group")),
        ...(await deps.deliveries.pending("principal")),
        ...(await deps.deliveries.pending("partner-chat")),
      ];
      return { out, seen, pending };
    };
    const visChan: Destination = { type: "slack", target: "C-vis", audienceScopeId: scope };
    const hidChan: Destination = { type: "slack", target: "C-priv", audienceScopeId: scope };
    const hidGroup: Destination = { type: "group", target: "G-priv", audienceScopeId: scope };
    const visWeb: Destination = { type: "web", target: "web:U-carol:ok", audienceScopeId: scope };
    const hidWeb: Destination = { type: "web", target: "web:U-bob:priv", audienceScopeId: scope };

    const okChan = await fire({ destination: visChan });
    assert.deepEqual([okChan.out.authzFailed, okChan.out.ran, okChan.pending.length], [false, true, 1]);
    const okWeb = await fire({ destination: visWeb });
    assert.deepEqual([okWeb.out.authzFailed, okWeb.out.ran, okWeb.pending.length], [false, true, 1]);

    for (const destination of [hidChan, hidGroup, hidWeb]) {
      const ref = await fire({ destination });
      assert.deepEqual(
        [ref.out.authzFailed, ref.out.ownerLeft, ref.out.ran, ref.pending.length],
        [false, undefined, true, 0],
      );
      assert.match(ref.out.note ?? "", /no longer visible/);
      const errRef = await fire({ destination }, { status: "failed", reply: "boom" });
      assert.deepEqual([errRef.out.authzFailed, errRef.pending.length], [false, 0]);
      const msgRef = await fire({ destination, message: "ping" });
      assert.deepEqual([msgRef.out.authzFailed, msgRef.out.status, msgRef.pending.length], [false, "refused", 0]);
    }
    const sysRef = await fire({ owner: "system:persona:P1", destination: visChan });
    assert.deepEqual([sysRef.out.authzFailed, sysRef.out.ran, sysRef.pending.length], [false, true, 0]);
    const sysErr = await fire(
      { owner: "system:persona:P1", destination: visChan },
      { status: "failed", reply: "boom" },
    );
    assert.equal(sysErr.pending.length, 0);
    const monRef = await fire({ surface: "monitor", destination: hidChan });
    assert.deepEqual(
      [monRef.out.authzFailed, monRef.seen[0]?.surfaceTools, monRef.pending.length],
      [false, undefined, 0],
    );
    const spoof = await fire({
      ownerScopeId: scopeId("channel", "C-vis"),
      destination: { type: "slack", target: "C-priv", audienceScopeId: scopeId("channel", "C-vis") },
    });
    assert.deepEqual([spoof.out.authzFailed, spoof.pending.length], [false, 0]);
    const personalSpoof = await fire({
      ownerScopeId: scopeId("personal", "U-carol"),
      destination: { type: "slack", target: "C-priv", audienceScopeId: scopeId("personal", "U-carol") },
    });
    assert.deepEqual([personalSpoof.out.authzFailed, personalSpoof.pending.length], [false, 0]);
    const webSpoof = await fire({
      ownerScopeId: scopeId("personal", "U-carol"),
      destination: { type: "web", target: "web:U-bob:missing", audienceScopeId: scopeId("personal", "U-carol") },
    });
    assert.deepEqual([webSpoof.out.authzFailed, webSpoof.pending.length], [false, 0]);
    const partnerHid = await fire({
      destination: {
        type: "partner-chat",
        target: "partner-chat:1:group:9",
        audienceScopeId: scopeId("personal", "U-carol"),
      },
    });
    assert.deepEqual([partnerHid.out.authzFailed, partnerHid.pending.length], [false, 0]);
    const sysBotDm = await fire({
      owner: "system:persona:P1",
      destination: { type: "principal", target: "U-bob", audienceScopeId: scopeId("personal", "U-bob") },
    });
    assert.deepEqual([sysBotDm.out.authzFailed, sysBotDm.pending.length], [false, 0]);
    const visDeps = {
      ...captureDeps().deps,
      directory: {
        ...dir,
        groupMember: async (g: string, p: string) => g === "partner-chat:1:group:8" && p === "U-carol",
      },
      sessions: {
        getByThread: async (t: string) =>
          ({
            "web:U-carol:c-vis": { id: "sv", scopeId: scopeId("channel", "C-vis") },
            "web:U-carol:c-priv": { id: "sp", scopeId: scopeId("channel", "C-priv") },
          })[t] ?? null,
      } as unknown as TriggerDeps["sessions"],
    } as TriggerDeps;
    assert.equal(
      await destinationVisible(visDeps, "U-carol", {
        type: "partner-chat",
        target: "partner-chat:1:group:8:42",
        audienceScopeId: scope,
      }),
      true,
    );
    assert.equal(await destinationVisible(visDeps, "system:channel:C-vis", { type: "slack", target: "C-vis" }), true);
    assert.equal(await destinationVisible(visDeps, "system:channel:C-vis", { type: "slack", target: "C-priv" }), false);
    assert.equal(await destinationVisible(visDeps, "U-carol", { type: "web", target: "web:U-carol:c-vis" }), true);
    assert.equal(await destinationVisible(visDeps, "U-bob", { type: "web", target: "web:U-carol:c-vis" }), false);
    assert.equal(await destinationVisible(visDeps, "U-carol", { type: "web", target: "web:U-carol:c-priv" }), false);
    assert.equal(await destinationVisible(visDeps, "U-carol", { type: "slack", target: "D999" }), false);
    assert.equal(
      await destinationVisible(
        {
          ...visDeps,
          sessions: {
            getByThread: async (t: string) =>
              t === "web:U-carol:g-vis"
                ? { id: "sg", scopeId: scopeId("group", "partner-chat:1:group:8") }
                : { id: "sgh", scopeId: scopeId("group", "G-priv") },
          } as unknown as TriggerDeps["sessions"],
        },
        "U-carol",
        { type: "web", target: "web:U-carol:g-vis" },
      ),
      true,
    );
    assert.equal(
      await destinationVisible({ ...visDeps, sessions: undefined }, "U-carol", {
        type: "web",
        target: "web:U-carol:g-vis",
        audienceScopeId: scopeId("group", "partner-chat:1:group:8"),
      }),
      true,
    );
    assert.equal(
      await destinationVisible({ ...visDeps, sessions: undefined }, "U-carol", {
        type: "web",
        target: "web:U-carol:g-hid",
        audienceScopeId: scopeId("group", "G-priv"),
      }),
      false,
    );
  });
});

describe("composeCronEditNotice: a heads-up with enough context to skip clicking", () => {
  const link = "<https://x/admin?cron=c1|Review backlog worker>";

  it("names the editor, the cron (linked), where it lives, and what the edit actually did", () => {
    const text = composeCronEditNotice({ editorName: "Casey", ref: link, place: "#internal", changes: ["task"] });
    assert.equal(text, `Heads up: Casey changed your ${link} cron in #internal to do something different.`);
    assert.doesNotMatch(text, /ref:|Changed:|wasn't you|credentials/, "no system-alert scaffolding or ominous tail");
  });

  it("describes a schedule change concretely from the new schedule", () => {
    assert.equal(
      composeCronEditNotice({
        editorName: "Casey",
        ref: link,
        changes: ["schedule"],
        detail: { schedule: { everyMs: 3_600_000 } },
      }),
      `Heads up: Casey changed your ${link} cron to run every hour.`,
    );
    assert.equal(
      composeCronEditNotice({
        editorName: "Casey",
        ref: link,
        changes: ["schedule"],
        detail: { schedule: { everyMs: 86_400_000 } },
      }),
      `Heads up: Casey changed your ${link} cron to run every day.`,
    );
  });

  it("describes a retarget with the destination label", () => {
    assert.equal(
      composeCronEditNotice({
        editorName: "Casey",
        ref: link,
        changes: ["destination"],
        detail: { destinationLabel: "#eng" },
      }),
      `Heads up: Casey changed your ${link} cron to post to #eng.`,
    );
  });

  it("falls back to a generic clause when the task summary is unavailable", () => {
    assert.equal(
      composeCronEditNotice({ editorName: "Casey", ref: link, changes: ["task"] }),
      `Heads up: Casey changed your ${link} cron to do something different.`,
    );
  });

  it("follows the heads-up with the model's sentence about what the edit changed", () => {
    assert.equal(
      composeCronEditNotice({
        editorName: "Casey",
        ref: link,
        changes: ["task", "schedule"],
        detail: { schedule: { everyMs: 3_600_000 }, change: "It now covers refunds too." },
      }),
      `Heads up: Casey changed your ${link} cron to run every hour. It now covers refunds too.`,
    );
  });

  it("renders lifecycle changes as their own verb", () => {
    assert.equal(
      composeCronEditNotice({ editorName: "Casey", ref: link, place: "#internal", changes: ["enabled=false"] }),
      `Heads up: Casey paused your ${link} cron in #internal.`,
    );
    assert.equal(
      composeCronEditNotice({ editorName: "Casey", ref: link, changes: ["deleted"] }),
      `Heads up: Casey deleted your ${link} cron.`,
    );
    assert.equal(
      composeCronEditNotice({ editorName: "Casey", ref: link, changes: ["title"] }),
      `Heads up: Casey renamed your ${link} cron.`,
    );
  });

  it("joins multiple changes into one sentence, naming the cron once", () => {
    assert.equal(
      composeCronEditNotice({
        editorName: "Casey",
        ref: link,
        place: "#internal",
        changes: ["enabled=false", "schedule"],
        detail: { schedule: { everyMs: 600_000 } },
      }),
      `Heads up: Casey paused your ${link} cron in #internal and changed it to run every 10 minutes.`,
    );
  });
});

describe("notifyOwnerOfCronEdit: the one chokepoint both edit paths share", () => {
  function fakeSink(members: Record<string, { displayName?: string; principalId?: string; slackId?: string }> = {}): {
    sink: CronEditNoticeSink;
    enqueued: Array<{ destination: { target: string }; text: string; idempotencyKey: string }>;
  } {
    const enqueued: Array<{ destination: { target: string }; text: string; idempotencyKey: string }> = [];
    return {
      enqueued,
      sink: {
        enqueueDelivery: async (i) =>
          void enqueued.push(i as { destination: { target: string }; text: string; idempotencyKey: string }),
        directoryMember: async (p) => members[p] ?? null,
        cronAdminUrl: (c) => `https://x/admin/?cron=${c.id}`,
      },
    };
  }
  const cron = (over: Partial<Cron> = {}): Cron =>
    ({
      id: "cron_x",
      owner: "U-owner",
      ownerScopeId: "channel:C",
      title: "Digest",
      schedule: { everyMs: 1 },
      createdAt: 0,
      ...over,
    }) as Cron;

  it("notifies the owner when a NON-owner edits, naming the editor and linking to admin", async () => {
    const { sink, enqueued } = fakeSink({ "U-mate": { displayName: "Casey" } });
    await notifyOwnerOfCronEdit(sink, {
      cron: cron(),
      editorId: "U-mate",
      changeSummary: ["title"],
    });
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0]!.destination.target, "U-owner");
    assert.match(enqueued[0]!.idempotencyKey, /^cron-edit-notice:cron_x:/);
    assert.match(enqueued[0]!.text, /^Heads up: Casey /, "names the editor, not 'someone'");
    assert.match(enqueued[0]!.text, /\[Digest\]\(https:\/\/x\/admin\/\?cron=cron_x\)/, "links the cron in admin");
  });

  it("names the persona and the person it acts for when a persona makes the edit", async () => {
    const { sink, enqueued } = fakeSink({ "U-mate": { displayName: "Casey" } });
    sink.personas = { get: async (id) => (id === "doc" ? { name: "Cron Doctor" } : null) };
    await notifyOwnerOfCronEdit(sink, {
      cron: cron(),
      editorId: "U-mate",
      personaScope: "persona:doc",
      changeSummary: ["title"],
    });
    assert.match(enqueued[0]!.text, /^Heads up: Cron Doctor, acting for Casey, renamed your /);
  });

  it("describes a task edit from the before and after definitions, and falls back when the summary fails", async () => {
    const { sink, enqueued } = fakeSink({ "U-mate": { displayName: "Casey" } });
    const seen: string[] = [];
    const edit = { cron: cron({ action: "count refunds" }), editorId: "U-mate", changeSummary: ["task"] };
    const before = cron({ action: "count signups" });
    sink.summarizeCronEdit = async (change) => (
      seen.push(change),
      "It now counts refunds <!channel> instead of signups."
    );
    await notifyOwnerOfCronEdit(sink, { ...edit, detail: { before } });
    sink.summarizeCronEdit = async () => Promise.reject(new Error("gateway down"));
    await notifyOwnerOfCronEdit(sink, { ...edit, detail: { before } });
    assert.deepEqual(
      [JSON.parse(seen[0]!).before.task, JSON.parse(seen[0]!).after.task],
      ["count signups", "count refunds"],
    );
    assert.ok(
      enqueued[0]!.text.endsWith("cron_x) cron. It now counts refunds &lt;!channel&gt; instead of signups."),
      enqueued[0]!.text,
    );
    assert.ok(enqueued[1]!.text.endsWith("cron_x) cron to do something different."), enqueued[1]!.text);
  });

  it("does NOT notify on a cross-surface self-edit (email owner ↔ Slack-id editor, same person)", async () => {
    const { sink, enqueued } = fakeSink({
      "alice@acme.com": { principalId: "alice@acme.com", slackId: "U-alice" },
      "U-alice": { principalId: "alice@acme.com", slackId: "U-alice" },
    });
    await notifyOwnerOfCronEdit(sink, {
      cron: cron({ owner: "alice@acme.com" }),
      editorId: "U-alice",
      changeSummary: ["task"],
    });
    assert.equal(enqueued.length, 0, "same person via directory bridge → no notice");
  });

  it("does NOT notify on an email-case self-edit", async () => {
    const { sink, enqueued } = fakeSink();
    await notifyOwnerOfCronEdit(sink, {
      cron: cron({ owner: "Alice@acme.com" }),
      editorId: "alice@acme.com",
      changeSummary: ["task"],
    });
    assert.equal(enqueued.length, 0, "case-only difference → no notice");
  });

  it("does NOT notify on an owner self-edit, or for a conversation-owned cron", async () => {
    const a = fakeSink();
    await notifyOwnerOfCronEdit(a.sink, {
      cron: cron(),
      editorId: "U-owner",
      changeSummary: ["title"],
    });
    assert.equal(a.enqueued.length, 0, "owner editing own cron → no notice");
    const b = fakeSink();
    await notifyOwnerOfCronEdit(b.sink, {
      cron: cron({ owner: "system:channel:C" }),
      editorId: "U-mate",
      changeSummary: ["title"],
    });
    assert.equal(b.enqueued.length, 0, "nobody to notify");
  });

  it("gives each successful edit its own delivery key, including a repeated earlier change", async () => {
    const { sink, enqueued } = fakeSink();
    await notifyOwnerOfCronEdit(sink, {
      cron: cron(),
      editorId: "U-mate",
      changeSummary: ["title"],
    });
    await notifyOwnerOfCronEdit(sink, {
      cron: cron(),
      editorId: "U-mate",
      changeSummary: ["title"],
    });
    await notifyOwnerOfCronEdit(sink, {
      cron: cron(),
      editorId: "U-mate",
      changeSummary: ["task"],
    });
    assert.notEqual(enqueued[0]!.idempotencyKey, enqueued[1]!.idempotencyKey, "repeated edit → new delivery key");
    assert.notEqual(enqueued[0]!.idempotencyKey, enqueued[2]!.idempotencyKey, "distinct edit → new idempotency key");
  });
});
