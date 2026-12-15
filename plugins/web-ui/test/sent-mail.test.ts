import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { VirtualConsole } from "jsdom";
import { browserEnv, type BrowserEnv } from "./browser-env.ts";

const domErrors: Error[] = [];
let env: BrowserEnv;
type Module = Awaited<ReturnType<BrowserEnv["vite"]["ssrLoadModule"]>>;
let sent: Module;
let lit: Module;
let host: HTMLElement;
let draw: () => void;
let urls: string[];

const listing = async (input: RequestInfo | URL) => {
  urls.push(String(input));
  const next = String(input).includes("pageToken=");
  return Response.json({
    accountEmail: "sam@example.com",
    accountType: "company",
    messages: [
      {
        id: next ? "older" : "newer",
        threadId: "thread-1",
        to: "Alex",
        subject: "Hello",
        snippet: "A &amp; B",
        sentAt: next ? 1000 : 2000,
      },
    ],
    ...(next ? {} : { nextPageToken: "cursor" }),
  });
};

before(async () => {
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => domErrors.push(error));
  env = await browserEnv({ dom: { url: "http://localhost/web-ui/", virtualConsole } });
  await env.vite.ssrLoadModule("/src/shell.ts");
  sent = await env.vite.ssrLoadModule("/src/sent-mail.ts");
  lit = await env.vite.ssrLoadModule("lit");
  host = document.getElementById("main")!;
  draw = () => lit.render(sent.sentMailTpl(draw), host);
});

afterEach(() => {
  sent.resetSentMail();
  urls = [];
});

after(async () => {
  assert.deepEqual(domErrors, []);
  await env.close();
});

test("sent view pages Gmail messages from the account the first page named", async () => {
  urls = [];
  globalThis.fetch = listing;
  await sent.loadSentMail(draw);
  assert.doesNotMatch(urls.at(-1)!, /accountType=/);
  assert.match(host.textContent!, /A & B/);
  assert.equal(host.querySelector("a"), null);
  await sent.loadSentMail(draw, true);
  assert.equal(host.querySelectorAll(".inbox-sent-row").length, 2);
  const sentRow = host.querySelector(".inbox-sent-row")!;
  assert.ok(sentRow.closest(".inbox-item")!.classList.contains("src-gmail"));
  assert.equal(sentRow.querySelector(".inbox-item-glyph svg")!.getAttribute("width"), "14");
  assert.match(urls.at(-1)!, /accountType=company/);
  assert.match(urls.at(-1)!, /pageToken=cursor/);
  assert.equal(host.querySelector(".inbox-sent-more"), null);
});

test("opening a sent email loads its detail and chat and links the matching Google account", async () => {
  urls = [];
  globalThis.fetch = listing;
  await sent.loadSentMail(draw);
  let chatRequest: Record<string, unknown> = {};
  globalThis.fetch = async (input, options) => {
    if (String(input).endsWith("/inbox/sent-chat")) {
      chatRequest = JSON.parse(String(options?.body));
      return Response.json({ item: { id: "company-chat", thread: [] } });
    }
    assert.match(String(input), /accountType=company$/);
    return Response.json({
      id: "newer",
      accountType: "company",
      threadId: "thread-1",
      from: "Sam",
      cc: "",
      body: "Full sent body",
      html: false,
      attachments: [],
    });
  };
  await sent.openSentEmail(
    {
      id: "newer",
      accountType: "company",
      threadId: "thread-1",
      to: "Alex",
      subject: "Hello",
      snippet: "",
      sentAt: 2000,
    },
    draw,
  );
  assert.equal(chatRequest.accountType, "company");
  assert.equal(chatRequest.messageId, "newer");
  lit.render(sent.sentEmailPageTpl(draw, lit.html`<div class="inbox-chat">Assistant</div>`), host);
  assert.equal(host.querySelector(".inbox-context-text")!.textContent, "Full sent body");
  assert.ok(host.querySelector(".pane-head.inbox-item-head"));
  assert.ok(host.querySelector(".inbox-surface.inbox-item-surface"));
  assert.equal(host.querySelector(".inbox-item-thread > .inbox-chat")!.textContent, "Assistant");
  assert.ok(host.querySelector(".inbox-item-thread > .inbox-sent-actions"));
  assert.match(host.querySelector("a")!.href, /authuser=sam%40example.com/);
  (host.querySelector(".context-back") as HTMLButtonElement).click();
  lit.render(sent.sentMailTpl(draw), host);
  assert.equal(host.querySelectorAll(".inbox-sent-row").length, 1);
});

test("a direct link loads an unlisted sent email and its chat", async () => {
  let detailRequest = "";
  let directChatAccountType: unknown;
  globalThis.fetch = async (input, options) => {
    if (String(input).endsWith("/inbox/sent-chat")) {
      directChatAccountType = JSON.parse(String(options?.body)).accountType;
      return Response.json({ item: { id: "chat", thread: [] } });
    }
    detailRequest = String(input);
    assert.equal(new URL(detailRequest, location.origin).searchParams.has("accountType"), false);
    return Response.json({
      accountType: "company",
      id: "unlisted",
      threadId: "thread-unlisted",
      to: "Alex",
      subject: "Direct link",
      snippet: "",
      sentAt: 2000,
      from: "Sam",
      cc: "",
      body: "Loaded without listing",
      html: false,
      attachments: [],
    });
  };
  await sent.openSentEmailById("unlisted", draw);
  assert.match(detailRequest, /\/api\/inbox\/sent\/unlisted\?$/);
  assert.equal(directChatAccountType, "company");
  lit.render(sent.sentEmailPageTpl(draw), host);
  assert.match(host.textContent!, /Direct link/);
  assert.match(host.textContent!, /Loaded without listing/);
  assert.equal(sent.selectedSentEmail().id, "unlisted");
  lit.render(
    sent.sentEmailPageTpl(
      draw,
      sent.sentChatTpl(draw, (item: { id: string }) => lit.html`<div class="verified-chat">Chat ${item.id}</div>`),
    ),
    host,
  );
  assert.equal(host.querySelector(".inbox-item-thread .verified-chat")!.textContent, "Chat chat");
});

test("a failed sent mail load shows the error and no rows", async () => {
  globalThis.fetch = async () => {
    throw new Error("Connect Google");
  };
  await sent.loadSentMail(draw);
  assert.match(host.querySelector('[role="alert"]')!.textContent!, /Connect Google/);
  assert.equal(host.querySelectorAll(".inbox-sent-row").length, 0);
});
