import assert from "node:assert/strict";
import test from "node:test";
import { harness, runtimeConfig, settle, SESSION } from "./deep-link-boot-fixture.ts";
import { item } from "./item-fixture.ts";
import { SLURP_START_PROMPT, slurpConfirmMessage, type SlurpItem } from "../../chassis/src/slurp.ts";
import { slurpChoice } from "../src/setup-cards.ts";

const found: SlurpItem[] = [
  { id: ".claude/CLAUDE.md", group: "agents", label: "Claude Code memory", detail: "~/.claude/CLAUDE.md" },
  ...["app", "api", "web", "docs", "infra", "tools", "site"].map((name): SlurpItem => ({
    id: `code/${name}`,
    group: "repos",
    label: name,
    detail: `What ${name} is for · ~/code/${name}`,
  })),
  { id: "tool:git", group: "shell", label: "git", detail: "40 runs" },
  { id: "Documents/Acme", group: "files", label: "Acme", detail: "~/Documents · 3 documents" },
  { id: "Desktop/lease.pdf", group: "files", label: "lease.pdf", detail: "~/Desktop", off: true },
  { id: "GitHub", group: "apps", label: "GitHub", detail: "GitHub CLI is signed in" },
  { id: "share:program", group: "share", label: "Share past sessions with a program", off: true },
];
const session = { ...SESSION, type: "dm" as const, createdAt: 1 };
const at = Date.now() - 6_000;
const scanned = [
  item("UserMessage", { seq: 1, createdAt: at, text: SLURP_START_PROMPT }),
  item("ToolCall", { seq: 2, createdAt: at, tool: "card", callId: "c1", body: { kind: "slurp" } }),
  item("ToolResult", {
    seq: 3,
    createdAt: at,
    tool: "card",
    callId: "c1",
    body: { display: { kind: "slurp", items: found } },
  }),
  item("AgentMessage", { seq: 4, createdAt: at, text: "Here is what I found." }),
];

const button = (within: string, label: RegExp) =>
  [...document.querySelectorAll<HTMLElement>(`${within} :is(button, a)`)].find((b) => label.test(b.textContent!));
const macApp = { platform: "darwin", computer: { call: async () => ({ content: "" }) } };

test("the Mac app walks through what it found step by step and sets up only what was kept", async () => {
  const sent: string[] = [];
  const items = [...scanned];
  const h = await harness({
    path: "/onboard",
    session,
    welcome: true,
    listSessions: [session],
    items,
    api: (path, init) => {
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path !== "/api/turn") return undefined;
      const { text } = JSON.parse(String(init!.body)) as { text: string };
      if (sent.push(text) === 2) items.push(item("UserMessage", { seq: 5, createdAt: Date.now(), text }));
      return undefined;
    },
  });
  const card = () => document.querySelector("qm-onboarding-slurp")!;
  const boxes = () => [...card().querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
  const row = (label: string) =>
    [...card().querySelectorAll("label")].find((el) => el.textContent!.includes(label))!.querySelector("input")!;
  const next = async (label: RegExp) => {
    button("qm-onboarding-slurp", label)!.click();
    await settle(() => !button("qm-onboarding-slurp", label));
  };
  const idle = () => settle(() => h.visibleConversation().state.agent?.state.isStreaming === false);
  try {
    Object.assign(window, { qmDesktop: macApp });
    h.releaseSessions();
    await h.boot();
    await settle(() => Boolean(button("qm-onboarding-slurp-offer", /Set up everything/)));
    button("qm-onboarding-slurp-offer", /Set up everything/)!.click();
    await settle(() => sent.length === 1);
    assert.deepEqual(sent, [SLURP_START_PROMPT]);
    await idle();

    await h.openSession(session);
    await settle(() => Boolean(document.querySelector("qm-onboarding-slurp input")));
    assert.match(card().textContent!, /AI tools\s*1 of 1 kept[\s\S]*not QM/, "one group at a time, explained");
    assert.equal(boxes().length, 1);
    await next(/Next: Projects/);
    assert.equal(boxes().length, 5, "a long group folds");
    button("qm-onboarding-slurp", /Show all 7/)!.click();
    await settle(() => boxes().length === 7);
    row("api").click();
    await settle(() => /6 of 7 kept/.test(card().textContent!));
    await next(/Next: Tools you use/);
    await next(/Next: Files/);
    assert.deepEqual(
      boxes().map((box) => box.checked),
      [true, false],
      "only the suggested file starts checked",
    );
    await next(/Next: App sign-ins/);
    await next(/Next: Review/);
    assert.match(card().textContent!, /Projects ·\s*6 kept/);
    assert.equal(row("Share past sessions").checked, false, "sharing is off unless they check it");
    button("qm-onboarding-slurp", /Change/)!.click();
    await settle(() => Boolean(button("qm-onboarding-slurp", /Next: Projects/)));
    card().querySelector<HTMLElement>('[aria-label$=": Review"]')!.click();
    await settle(() => Boolean(button("qm-onboarding-slurp", /Set up 10 items/)));
    button("qm-onboarding-slurp", /Set up 10 items/)!.click();
    await settle(() => sent.length === 2);
    const tossed = new Set(["code/api", "Desktop/lease.pdf", "share:program"]);
    assert.equal(
      sent[1],
      slurpConfirmMessage(
        found,
        found.filter((entry) => !tossed.has(entry.id)).map((entry) => entry.id),
      ),
    );
    await idle();
    await settle(() => /10 items kept/.test(card().textContent!));
    assert.match(card().textContent!, /10 items kept\s*3 tossed/);
    assert.equal(boxes().length, 0, "the confirmed card can no longer be changed");
  } finally {
    Reflect.deleteProperty(window, "qmDesktop");
    await h.close();
  }
});

test("a Mac browser offers the Mac app download and keeps the rest of onboarding", async () => {
  const platform = Object.getOwnPropertyDescriptor(Navigator.prototype, "platform")!;
  const h = await harness({ path: "/onboard", welcome: true });
  try {
    Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
    h.releaseSessions();
    await h.boot();
    await settle(() => Boolean(button("qm-onboarding-slurp-offer", /Download for Mac/)));
    const download = button("qm-onboarding-slurp-offer", /Download for Mac/) as HTMLAnchorElement;
    assert.equal(new URL(download.href).pathname, "/api/desktop/download");
    assert.equal(
      button("qm-onboarding-slurp-offer", /Set up everything/),
      undefined,
      "a browser cannot look at the Mac",
    );
    assert.match(document.body.textContent!, /Connect your accounts/, "the rest of onboarding is still there");
    download.addEventListener("click", (event) => event.preventDefault());
    download.click();
    await settle(() => Boolean(button("qm-onboarding-slurp-offer", /Download again/)));
    assert.match(document.querySelector("qm-onboarding-slurp-offer")!.textContent!, /Open Install QM/);
  } finally {
    Object.defineProperty(navigator, "platform", platform);
    await h.close();
  }
});

test("only a confirmation sent after the checklist closes it", () => {
  const confirm = slurpConfirmMessage(found, ["code/app"]);
  const choice = (...said: Array<[seq: number | undefined, text: string]>) =>
    slurpChoice(
      { items: found, seq: 3 },
      said.map(([entrySeq, text]) => ({ entrySeq, text })),
      (message) => message.text,
    );
  assert.equal(choice([1, confirm], [5, "I connected Gmail. Please continue."]), undefined);
  assert.deepEqual(choice([5, "skip the env files"], [undefined, confirm]), { chosen: ["code/app"], latest: true });
  assert.deepEqual(choice([5, confirm], [9, "thanks"]), { chosen: ["code/app"], latest: false });
});
