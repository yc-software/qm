import { test } from "node:test";
import assert from "node:assert/strict";
import { Check } from "typebox/value";
import { createAgentTools } from "../src/agent/agent-tools.ts";
import { CONTROL_UNAVAILABLE, type ToolContext } from "../src/tools/primitives.ts";
import { personalScope } from "../src/types.ts";
import { call, cronRecord, fakeToolContext, textOut } from "./support/agent-tools-fixtures.ts";

const tool = (name: string, tc = fakeToolContext()) => {
  const t = createAgentTools({ current: tc }, { controlTools: true }).find((x) => x.name === name);
  assert.ok(t, `${name} tool exists`);
  return t;
};
test("publish reply states owner + resolved audience in human terms (ADR 0003 D7)", async () => {
  const withAudience = (audience: unknown): ToolContext => ({
    ...fakeToolContext(),
    async publish(input) {
      return {
        id: "dep-1",
        ...(input.name ? { name: input.name } : {}),
        version: 1,
        url: `/d/${input.name ?? "dep-1"}/`,
        audience,
      } as never;
    },
  });

  const org = textOut(
    await call(
      createAgentTools({ current: withAudience({ kind: "org", orgId: "acme" }) }).find((tool) => tool.name === "apps"),
      {
        action: "publish",
        entrypoint: "x",
        name: "site",
      },
    ),
  );
  assert.match(org, /Owned by you/);
  assert.match(org, /anyone at acme/);

  const members = textOut(
    await call(
      createAgentTools({ current: withAudience({ kind: "members", channelRef: "C1", memberCount: 3 }) }).find(
        (tool) => tool.name === "apps",
      ),
      {
        action: "publish",
        entrypoint: "x",
        name: "site",
      },
    ),
  );
  assert.match(members, /reachable by the 3 people currently in #C1/);

  const channel = textOut(
    await call(
      createAgentTools({ current: withAudience({ kind: "members", channelRef: "C1" }) }).find(
        (tool) => tool.name === "apps",
      ),
      { action: "publish", entrypoint: "x", name: "site" },
    ),
  );
  assert.match(channel, /access follows the visibility and membership of its shared scopes/);
  assert.doesNotMatch(channel, /0 people/);

  const owner = textOut(
    await call(
      createAgentTools({ current: withAudience({ kind: "owner" }) }).find((tool) => tool.name === "apps"),
      { action: "publish", entrypoint: "x", name: "site" },
    ),
  );
  assert.match(owner, /owner-only/);

  const noted = textOut(
    await call(
      createAgentTools({
        current: withAudience({
          kind: "owner",
          note: "couldn't enumerate the channel's members to auto-share — share manually",
        }),
      }).find((tool) => tool.name === "apps"),
      { action: "publish", entrypoint: "x", name: "site" },
    ),
  );
  assert.match(noted, /share manually/);
});

test("publish reply: the reply never carries a capability token, even from a stale stored endpoint", async () => {
  const stale: ToolContext = {
    ...fakeToolContext(),
    async publish(input) {
      return {
        id: "dep-1",
        ...(input.name ? { name: input.name } : {}),
        version: 1,
        url: "https://site.apps.example.com/",
        audience: { kind: "owner" },
      } as never;
    },
  };
  const out = textOut(
    await call(
      createAgentTools({ current: stale }).find((tool) => tool.name === "apps"),
      { action: "publish", entrypoint: "x", name: "site" },
    ),
  );
  assert.match(out, /https:\/\/site\.apps\.example\.com\//, "the bare URL is in the reply");
  assert.doesNotMatch(out, /access=/, "no capability token in the reply");
  assert.doesNotMatch(out, /anyone with this link/, "reach is described by the audience, never a bearer claim");
  assert.match(out, /owner/i, "the true audience is stated");
});
test("cron/webhook register only when controlTools is on; guidance registers with controlTools OR surfaceTools", () => {
  const off = createAgentTools({ current: fakeToolContext() });
  assert.ok(!off.some((t) => ["cron", "webhook", "guidance"].includes(t.name)), "off by default");
  const on = createAgentTools({ current: fakeToolContext() }, { controlTools: true }).map((t) => t.name);
  for (const name of ["cron", "webhook", "guidance"])
    assert.ok(on.includes(name), `${name} registers when controlTools is on`);
  const surfaceOnly = createAgentTools({ current: fakeToolContext() }, { surfaceTools: true }).map((t) => t.name);
  assert.ok(surfaceOnly.includes("guidance"), "guidance registers when surfaceTools is on");
  assert.ok(!surfaceOnly.includes("cron") && !surfaceOnly.includes("webhook"), "cron/webhook stay control-only");
});

test("cron create dispatches and reports the created cron + resolved recipient", async () => {
  const out = textOut(
    await call(tool("cron"), {
      action: "create",
      title: "Gmail digest",
      schedule: { everyMs: 3_600_000 },
      task: "check gmail",
      recipient: "Bob",
    }),
  );
  assert.match(out, /Created cron/);
  assert.match(out, /Gmail digest/);
  assert.match(out, /Addressed to Bob \(DM\)/);
});

test("cron create requires a schedule and a task/text — crisp [error], no throw", async () => {
  assert.match(textOut(await call(tool("cron"), { action: "create", task: "x" })), /\[error\].*requires `schedule`/);
  assert.match(
    textOut(await call(tool("cron"), { action: "create", schedule: { everyMs: 1000 } })),
    /\[error\].*requires `task` .* or `text`/,
  );
});

test("cron note dispatches, and requires a non-empty note", async () => {
  assert.match(
    textOut(await call(tool("cron"), { action: "note", id: "cron-1", note: "Quiet. Updated data. No issues." })),
    /Noted — the next fire of cron-1 will see it\./,
  );
  assert.match(textOut(await call(tool("cron"), { action: "note", id: "cron-1" })), /\[error\].*requires `note`/);
  assert.match(
    textOut(await call(tool("cron"), { action: "note", id: "cron-1", note: "   " })),
    /\[error\].*requires `note`/,
  );
});

test("cron note admits it when a newer note superseded the write, instead of claiming success", async () => {
  const tc: ToolContext = {
    ...fakeToolContext(),
    async cronNote() {
      return { ok: true, applied: false };
    },
  };
  const out = textOut(await call(tool("cron", tc), { action: "note", id: "cron-1", note: "old shift report" }));
  assert.match(out, /\[not stored\] a newer shift-change note for cron-1 already exists/);
  assert.doesNotMatch(out, /Noted — the next fire/);
});

test("cron note rejects arguments exceeding the advertised cap before dispatch", async () => {
  const tc: ToolContext = {
    ...fakeToolContext(),
    async cronNote() {
      return { ok: false, code: "bad_request", message: "the note is 401 chars — the cap is 400." };
    },
  };
  assert.match(
    textOut(await call(tool("cron", tc), { action: "note", id: "cron-1", note: "x".repeat(401) })),
    /\[error\] Invalid arguments for cron action note/,
  );
});

test("cron list/get/runs/patch/delete/run/disable/retarget each dispatch", async () => {
  assert.match(textOut(await call(tool("cron"), { action: "list" })), /cron-1/);
  const got = textOut(await call(tool("cron"), { action: "get", id: "cron-1" }));
  assert.ok(got.includes("Gmail digest") && got.includes("bot-made"), got);
  assert.match(textOut(await call(tool("cron"), { action: "runs", id: "cron-1", limit: 1 })), /checked inbox/);
  assert.match(
    textOut(await call(tool("cron"), { action: "patch", id: "cron-1", title: "renamed" })),
    /Updated cron.*renamed/s,
  );
  assert.match(textOut(await call(tool("cron"), { action: "delete", id: "cron-1" })), /Deleted cron cron-1/);
  assert.match(textOut(await call(tool("cron"), { action: "run", id: "cron-1" })), /Fired cron cron-1/);
  assert.match(textOut(await call(tool("cron"), { action: "disable", id: "cron-1" })), /Paused cron cron-1/);
  assert.match(
    textOut(await call(tool("cron"), { action: "retarget", id: "cron-1", destinationKey: "k" })),
    /Retargeted cron/,
  );
});

test("cron list paginates live-first/newest-first with a footer naming the next offset", async () => {
  const mk = (i: number, over: Record<string, unknown> = {}) =>
    cronRecord({
      id: `cron-${String(i).padStart(3, "0")}`,
      createdAt: i,
      title: `t${i}`,
      action: "do the thing",
      ...over,
    });
  const crons = [
    mk(100, { enabled: false, action: `long first\nline ${"x".repeat(400)}` }),
    mk(101, { enabled: false, archived: true }),
    ...Array.from({ length: 30 }, (_, i) => mk(i)),
  ];
  const visible = [mk(200, { id: "cron-vis", scopeName: "#team" })];
  const tc = { ...fakeToolContext(), cronList: async () => ({ crons, visible }) } as ToolContext;
  const t = tool("cron", tc);

  const page1 = textOut(await call(t, { action: "list" }));
  assert.match(page1, /\(showing 1–25 of 33; next page: offset: 25\)/);
  assert.equal(page1.match(/^- /gm)?.length, 25);
  assert.match(
    page1.split("\n")[0] ?? "",
    /\(read-only, #team\) cron-vis/,
    "enabled entries sort together regardless of ownership; newest first",
  );
  assert.doesNotMatch(page1, /cron-100|cron-101/, "paused/archived sink despite newer createdAt");
  assert.doesNotMatch(page1, /task text is trimmed/, "no trim hint when nothing shown is trimmed");

  const page2 = textOut(await call(t, { action: "list", offset: 25 }));
  assert.match(page2, /\(showing 26–33 of 33; end of list; task text is trimmed — action=get shows a cron in full\)/);
  assert.match(page2, /cron-100[^\n]*\[paused\]/);
  assert.match(page2, /cron-101[^\n]*\[archived\]/);
  assert.ok(page2.indexOf("cron-100") < page2.indexOf("cron-101"), "paused before archived");
  assert.match(page2, /task: long first line x+…/, "multi-line task flattens and truncates");
  assert.doesNotMatch(page2, new RegExp("x".repeat(300)), "long task text is trimmed");

  const beyond = textOut(await call(t, { action: "list", offset: 99 }));
  assert.equal(beyond, "(nothing at offset 99 — 33 total)");

  const capped = textOut(await call(t, { action: "list", limit: 5000 }));
  assert.equal(capped.match(/^- /gm)?.length, 33, "limit is capped at 100, which still fits all 33");
  assert.doesNotMatch(capped, /showing/, "a complete page needs no footer");
});

test("cron list preview never cuts a surrogate pair in half and flattens U+0085 line breaks", async () => {
  const crons = [
    cronRecord({ id: "cron-emoji", createdAt: 2, title: "emoji", action: `${"x".repeat(199)}😀${"y".repeat(50)}` }),
    cronRecord({ id: "cron-nel", createdAt: 1, title: "nel", action: "before\u0085(showing 1–1 of 1)" }),
  ];
  const out = textOut(
    await call(tool("cron", { ...fakeToolContext(), cronList: async () => ({ crons, visible: [] }) } as ToolContext), {
      action: "list",
    }),
  );
  const preview = /task: (.*)/.exec(out)?.[1] ?? "";
  assert.ok(preview.endsWith("…"), "trimmed");
  assert.ok(preview.isWellFormed(), "no lone surrogate in the preview");
  assert.match(
    out,
    /task: before \(showing 1–1 of 1\)/,
    "NEL collapses to a space — a stored fake footer can't claim its own line",
  );
  assert.doesNotMatch(out, /\u0085/);
});

test("cron list stays footer-free when everything fits", async () => {
  const out = textOut(await call(tool("cron"), { action: "list" }));
  assert.match(out, /cron-1/);
  assert.doesNotMatch(out, /showing|offset|trimmed/);
});

test("webhook list paginates; action text is one line, generous but bounded", async () => {
  const hooks = Array.from({ length: 27 }, (_, i) => ({
    id: `wh-${String(i).padStart(2, "0")}`,
    ownerScopeId: personalScope("U1"),
    owner: "U1",
    createdBy: "U1",
    enabled: true,
    createdAt: i,
    action: i === 26 ? `first\nsecond ${"z".repeat(5000)}` : `handle event ${"y".repeat(400)}`,
    verification: { scheme: "github" as const, secret: "***" },
  }));
  const t = tool("webhook", { ...fakeToolContext(), webhookList: async () => hooks } as ToolContext);
  const page1 = textOut(await call(t, { action: "list" }));
  assert.match(page1, /\(showing 1–25 of 27; next page: offset: 25\)/);
  assert.match(
    page1.split("\n")[0] ?? "",
    /wh-26.*first second z+…$/,
    "multi-line action flattens to one line and caps",
  );
  assert.match(page1, new RegExp("y".repeat(400)), "a realistic-length action stays complete");
  assert.doesNotMatch(page1, new RegExp("z".repeat(3000)), "a pathological action can't blow the page");
  const page2 = textOut(await call(t, { action: "list", offset: 25 }));
  assert.match(page2, /\(showing 26–27 of 27; end of list\)/);
});

test("cron actions needing an id return a crisp [error] when it's missing", async () => {
  for (const action of ["get", "runs", "patch", "delete", "run", "disable", "note"]) {
    assert.match(textOut(await call(tool("cron"), { action })), /\[error\].*requires `id`/);
  }
  assert.match(
    textOut(await call(tool("cron"), { action: "retarget", id: "cron-1" })),
    /\[error\].*requires `destinationKey`/,
  );
});

test("cron surfaces a resolution error (e.g. ambiguous recipient) with candidates, not a throw", async () => {
  const tc: ToolContext = {
    ...fakeToolContext(),
    async cronCreate() {
      return {
        ok: false,
        code: "ambiguous_recipient",
        message: '"Sam" matches multiple teammates',
        candidates: [
          { id: "U2", label: "Sam Lee" },
          { id: "U3", label: "Sam Park" },
        ],
      };
    },
  };
  const out = textOut(
    await call(tool("cron", tc), { action: "create", schedule: { firstFireAt: 1 }, text: "hi", recipient: "Sam" }),
  );
  assert.match(out, /\[error\].*matches multiple teammates/);
  assert.match(out, /Sam Lee \(U2\)/);
  assert.match(out, /Sam Park \(U3\)/);
});

test("webhook create surfaces BOTH the url and the secret verbatim", async () => {
  const out = textOut(
    await call(tool("webhook"), {
      action: "create",
      task: "handle it",
      verification: { scheme: "github", secret: "shh-123" },
    }),
  );
  assert.match(out, /https:\/\/portal\.example\/v1\/webhooks\/incoming\/wh-1/);
  assert.match(out, /shh-123/);
  assert.match(out, /won't fire until the sender is pointed/);
});

test("webhook create and update carry the title, like cron", async () => {
  const seen: unknown[] = [];
  const base = fakeToolContext();
  const t = tool("webhook", {
    ...base,
    webhookCreate: async (req) => (seen.push(req), base.webhookCreate(req)),
    webhookUpdate: async (id, patch) => (seen.push([id, patch]), base.webhookUpdate(id, patch)),
  } as ToolContext);
  await call(t, { action: "create", title: "PR review", task: "x", verification: { scheme: "github", secret: "s" } });
  await call(t, { action: "update", id: "wh-1", title: "PR triage" });
  assert.equal((seen[0] as { title?: string }).title, "PR review");
  assert.deepEqual(seen[1], ["wh-1", { title: "PR triage" }]);
});

test("webhook create requires task + verification; list and disable dispatch", async () => {
  assert.match(
    textOut(await call(tool("webhook"), { action: "create", task: "x" })),
    /\[error\].*requires `task` .* and `verification`/,
  );
  assert.match(textOut(await call(tool("webhook"), { action: "list" })), /wh-1/);
  assert.match(textOut(await call(tool("webhook"), { action: "disable", id: "wh-1" })), /Disabled webhook wh-1/);
  assert.match(textOut(await call(tool("webhook"), { action: "update" })), /\[error\].*requires `id`/);
  assert.match(textOut(await call(tool("webhook"), { action: "disable" })), /\[error\].*requires `id`/);
});

test("guidance conversation scope reads its own instructions; replace requires content and reports the version", async () => {
  assert.equal(textOut(await call(tool("guidance"), { action: "read", scope: "conversation" })), "Be terse.");
  assert.match(
    textOut(await call(tool("guidance"), { action: "replace", scope: "conversation", content: "New guidance." })),
    /version 4/,
  );
  assert.match(
    textOut(await call(tool("guidance"), { action: "replace", scope: "conversation" })),
    /\[error\].*requires `content`/,
  );
});

test("guidance conversation scope with no own instructions does not return inherited policy", async () => {
  for (const soul of [null, ""]) {
    const tc: ToolContext = {
      ...fakeToolContext(),
      soulRead: () => ({ effectiveSoul: "Org policy.", soul, soulVersion: 0 }),
    };
    assert.equal(
      textOut(await call(tool("guidance", tc), { action: "read", scope: "conversation" })),
      "(no standing instructions set)",
    );
  }
});

test("guidance read then replace keeps inherited policy out of saved instructions", async () => {
  let soul = "Be terse.";
  const tc: ToolContext = {
    ...fakeToolContext(),
    soulRead: () => ({ effectiveSoul: `Org policy.\n\n${soul}`, soul, soulVersion: 3 }),
    async soulWrite(content) {
      soul = content;
      return { ok: true, version: 4 };
    },
  };
  const guidance = tool("guidance", tc);
  const content = textOut(await call(guidance, { action: "read", scope: "conversation" }));
  await call(guidance, { action: "replace", scope: "conversation", content: `${content}\nUse plain text.` });
  assert.equal(soul, "Be terse.\nUse plain text.");
});

test("guidance defaults to channel scope when a channel is available, and rewrites the channel order", async () => {
  assert.match(textOut(await call(tool("guidance"), { action: "read" })), /Ambient replies: default/);
  assert.match(
    textOut(await call(tool("guidance"), { action: "replace", content: "reply piratey to tweets" })),
    /channel guidance updated/,
  );
  assert.match(
    textOut(await call(tool("guidance"), { action: "replace", bots: { B01NEWS: true } })),
    /channel guidance updated/,
  );
  assert.match(
    textOut(await call(tool("guidance"), { action: "replace" })),
    /\[error\].*needs `content`.*`bots`.*and\/or `ambientEnabled`/,
  );
});

test("guidance reads and writes channel ambient replies without changing omitted state", async () => {
  let ambientEnabled: boolean | undefined;
  const tc: ToolContext = {
    ...fakeToolContext(),
    async getStandingOrder() {
      return { ok: true, orders: "keep watch", ...(ambientEnabled === undefined ? {} : { ambientEnabled }) };
    },
    async setStandingOrder(orders, _bots, nextAmbientEnabled) {
      if (nextAmbientEnabled !== undefined) ambientEnabled = nextAmbientEnabled ?? undefined;
      return { ok: true, orders: orders ?? "keep watch", ...(ambientEnabled === undefined ? {} : { ambientEnabled }) };
    },
  };

  assert.match(textOut(await call(tool("guidance", tc), { action: "replace", ambientEnabled: true })), /updated/);
  assert.match(textOut(await call(tool("guidance", tc), { action: "read" })), /Ambient replies: on/);
  await call(tool("guidance", tc), { action: "replace", content: "keep watching" });
  assert.match(textOut(await call(tool("guidance", tc), { action: "read" })), /Ambient replies: on/);
  await call(tool("guidance", tc), { action: "replace", ambientEnabled: false });
  assert.match(textOut(await call(tool("guidance", tc), { action: "read" })), /Ambient replies: off/);
  await call(tool("guidance", tc), { action: "replace", ambientEnabled: null });
  assert.match(textOut(await call(tool("guidance", tc), { action: "read" })), /Ambient replies: default/);
});

test("guidance edit swaps one exact passage in either scope and refuses ambiguous or missing matches", async () => {
  let orders = "reply piratey\nwatch tweets\nwatch tweets";
  const soulWrites: string[] = [];
  const setCalls: unknown[] = [];
  const tc: ToolContext = {
    ...fakeToolContext(),
    async getStandingOrder() {
      return { ok: true, orders };
    },
    async setStandingOrder(next, bots, ambientEnabled) {
      orders = next ?? orders;
      setCalls.push({ bots, ambientEnabled });
      return { ok: true, orders };
    },
    soulRead() {
      return {
        effectiveSoul: "Org policy.\n\nBe terse. Use $1 sparingly.",
        soul: "Be terse. Use $1 sparingly.",
        soulVersion: 3,
      };
    },
    async soulWrite(content) {
      soulWrites.push(content);
      return { ok: true, version: 4 };
    },
  };
  const edit = (args: Record<string, unknown>) => call(tool("guidance", tc), { action: "edit", ...args });
  assert.match(textOut(await edit({ old: "watch tweets", new: "x" })), /\[error\].*more than once/);
  assert.match(textOut(await edit({ old: "absent", new: "x" })), /\[error\].*no exact match/);
  assert.match(textOut(await edit({ content: "everything" })), /\[error\].*requires `old`/);
  assert.equal(orders, "reply piratey\nwatch tweets\nwatch tweets");
  assert.match(
    textOut(await edit({ old: "piratey", new: "plainly", bots: { B01NEWS: true } })),
    /channel guidance updated/,
  );
  assert.equal(orders, "reply plainly\nwatch tweets\nwatch tweets");
  assert.deepEqual(setCalls, [{ bots: { B01NEWS: true }, ambientEnabled: undefined }]);
  assert.match(textOut(await edit({ scope: "conversation", old: "Be terse.", new: "Be $& brief." })), /version 4/);
  assert.deepEqual(soulWrites, ["Be $& brief. Use $1 sparingly."]);
  assert.match(textOut(await edit({ scope: "conversation", old: "Org policy.", new: "x" })), /no exact match/);
  assert.ok(!Check(tool("guidance").parameters, { action: "write", content: "x" }));
});

test("guidance rejects ambient replies at conversation scope", async () => {
  assert.match(
    textOut(
      await call(tool("guidance"), {
        action: "replace",
        scope: "conversation",
        content: "Be terse.",
        ambientEnabled: true,
      }),
    ),
    /\[error\].*applies only to channel scope/,
  );
});

test("guidance read lists trigger bots, other bots seen here, and the cross-scope note", async () => {
  const tc: ToolContext = {
    ...fakeToolContext(),
    async getStandingOrder() {
      return {
        ok: true,
        orders: "watch the Q3 launch",
        bots: { B01NEWS: { name: "newsbot" } },
        otherBots: [{ id: "B02DEPLOY", name: "deploybot" }],
      };
    },
    soulRead() {
      return { effectiveSoul: "Org policy.\n\nBe terse.", soul: "Be terse.", soulVersion: 3 };
    },
  };
  const out = textOut(await call(tool("guidance", tc), { action: "read" }));
  assert.match(out, /watch the Q3 launch/);
  assert.match(out, /Trigger bots \(their posts can wake you here\):\n- B01NEWS \(newsbot\)/);
  assert.match(
    out,
    /Other bots posting here recently \(context only; enable with `bots`\):\n- B02DEPLOY \(deploybot\)$/m,
  );
  assert.match(out, /conversation-scope guidance also exists/);
});

test("guidance at channel scope in a DM (no channel) points to the conversation scope", async () => {
  const tc: ToolContext = {
    ...fakeToolContext(),
    async getStandingOrder() {
      return { ok: false, message: "standing orders are per-channel — there isn't one for a DM." };
    },
  };
  assert.match(
    textOut(await call(tool("guidance", tc), { action: "read", scope: "channel" })),
    /no channel scope here; use scope=conversation/,
  );
});

test("control tools degrade to a crisp [error] when the turn has no self-API (CONTROL_UNAVAILABLE)", async () => {
  const tc: ToolContext = {
    ...fakeToolContext(),
    async cronCreate() {
      return CONTROL_UNAVAILABLE;
    },
    async webhookList() {
      return CONTROL_UNAVAILABLE;
    },
    async getStandingOrder() {
      return { ok: false, message: "standing orders aren't available on this turn" };
    },
    soulRead() {
      return CONTROL_UNAVAILABLE;
    },
  };
  assert.match(
    textOut(await call(tool("cron", tc), { action: "create", schedule: { everyMs: 1000 }, task: "x" })),
    /\[error\].*aren't available on this turn/,
  );
  assert.match(
    textOut(await call(tool("webhook", tc), { action: "list" })),
    /\[error\].*aren't available on this turn/,
  );
  assert.match(
    textOut(await call(tool("guidance", tc), { action: "read", scope: "conversation" })),
    /\[error\].*aren't available on this turn/,
  );
});
