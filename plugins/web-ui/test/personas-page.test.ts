import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
import { browserEnv } from "./browser-env.ts";

const persona = (id: string, name: string, role: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  description: `${name} description`,
  instructions: `${name} instructions`,
  createdBy: "u-1",
  createdAt: 1,
  updatedAt: 1,
  role,
  ...extra,
});

const personas = [
  persona("p-ada", "Ada", "owner", { icon: { kind: "emoji", value: "🧮" } }),
  persona("p-bo", "Bo", "write", { description: " Bo description " }),
  persona("p-cy", "Cy", "read"),
];

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

const versions = [
  { version: 3, name: "Ada", description: "", instructions: "Count.\nShow work.", editedBy: "bo", editedAt: 3 },
  { version: 2, name: "Ada", description: "", instructions: "Count.", editedBy: "tester", editedAt: 2 },
  { version: 1, name: "Ada", description: "", instructions: "Ada instructions", editedBy: "tester", editedAt: 1 },
];

interface Grant {
  scopeId: string;
  role: string;
  label?: string;
}

const defaultAccess = (): Grant[] => [
  { scopeId: "personal:tester", role: "owner" },
  { scopeId: "channel:C9", role: "read", label: "#design" },
];

let calls: Call[] = [];
let accessError = false;
let confirmExposure = "";
let teams: Array<{ id: string; scopeId: string; name: string; memberCount: number }> = [];
let access = defaultAccess();
let shareReply: Record<string, unknown> | null = null;
let personaPins: Record<
  string,
  Array<{
    id: string;
    title: string;
    type: string;
    scopeId: string;
    threadRef: string;
    createdAt: number;
    personaId?: string;
  }>
> = {};
let personaGate: Promise<unknown> = Promise.resolve();
let patchGate: Promise<unknown> = Promise.resolve();
let personaVersion = 3;

const json = (body: unknown, status = 200) => Promise.resolve(Response.json(body, { status }));

const { vite, dom, close } = await browserEnv({
  dom: { url: "http://localhost/bots" },
  fetch: async (input, init) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    if (path.startsWith("/api/ui-state")) return json({});
    calls.push({ method, path, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
    if (path === "/api/personas/suggest")
      return json({ name: "Night Watch", description: "Watches CI", icon: { kind: "emoji", value: "🚨" } });
    if (path === "/api/personas" && method === "GET")
      return json({ personas: personas.map((p) => ({ ...p, pinnedSessions: personaPins[p.id] ?? [] })) });
    if (path.startsWith("/api/scope-pins")) {
      const url = new URL(path, "http://localhost");
      const scope = url.searchParams.get("scope") ?? String(calls.at(-1)?.body?.scopeId ?? "");
      const botId = scope.startsWith("persona:") ? scope.slice("persona:".length) : "";
      const id = path.split("?")[0]!.split("/")[3];
      if (method === "PUT" && id) {
        const list = personaPins[botId] ?? [];
        if (!list.some((s) => s.id === id))
          list.unshift({
            id,
            title: "Pinned chat",
            type: "dm",
            scopeId: "personal:tester",
            threadRef: `web:${id}`,
            createdAt: 2,
            personaId: botId,
          });
        personaPins[botId] = list;
        return json({ status: "ok", scopeId: scope, sessionId: id, pinned: true });
      }
      if (method === "DELETE" && id) {
        personaPins[botId] = (personaPins[botId] ?? []).filter((s) => s.id !== id);
        return json({ status: "ok", scopeId: scope, sessionId: id, pinned: false });
      }
      return json({ scopeId: scope, canPin: botId !== "p-cy", sessions: personaPins[botId] ?? [] });
    }
    if (path === "/api/personas" && method === "POST") {
      const body = calls.at(-1)!.body!;
      const created = { ...persona("p-fork", String(body.name), "owner") };
      const slack = body.slack as
        { createChannel?: { name: string; isPrivate?: boolean }; channelId?: string } | undefined;
      return json(
        {
          persona: created,
          ...(slack?.createChannel
            ? {
                slackChannel: {
                  channelId: "C_NEW",
                  name: slack.createChannel.name,
                  isPrivate: slack.createChannel.isPrivate !== false,
                },
              }
            : {}),
          ...(slack?.channelId
            ? { slackChannel: { channelId: slack.channelId, name: "eng-launch", isPrivate: false } }
            : {}),
        },
        201,
      );
    }
    if (path.startsWith("/api/skills")) return json({ skills: [] });
    if (path === "/api/keychain/overview")
      return json({
        credentials: [
          { id: "cred-gh", service: "github", accountLabel: "octo" },
          { id: "cred-lin", service: "linear" },
        ],
      });
    const versionsPath = /\/versions\?full=1&limit=20(?:&before=(\d+))?$/.exec(path);
    if (versionsPath && method === "GET") {
      const before = Number(versionsPath[1] ?? Infinity);
      const page = versions.filter((v) => v.version < before);
      return json({ versions: page.slice(0, 2), more: page.length > 2 });
    }
    if (path.includes("/versions/") && method === "POST")
      return json({
        persona: { ...personas[0], instructions: "Ada instructions", version: 4 },
        slackIconWarning: "Slack app icon not set.",
      });
    if (path.includes("/credentials")) {
      const body = calls.at(-1)!.body;
      if (confirmExposure && body?.confirmPublicCredentialAccess !== true)
        return json({ error: "confirm_credential_exposure", message: confirmExposure }, 409);
      return json({ credential: { grantId: "g-2" } });
    }
    if (path.startsWith("/api/personas/") && path.endsWith("/access")) {
      const body = calls.at(-1)!.body;
      if (confirmExposure && body?.confirmPublicCredentialAccess !== true)
        return json({ error: "confirm_credential_exposure", message: confirmExposure }, 409);
      return accessError
        ? json({ error: "invalid", message: "a persona must keep at least one owner" }, 400)
        : json({ access: [] });
    }
    if (path.startsWith("/api/personas/")) {
      const patch = method === "PATCH" ? calls.at(-1)!.body : null;
      await personaGate;
      if (patch) await patchGate;
      const id = decodeURIComponent(path.split("/")[3]!);
      const found = personas.find((p) => p.id === id) ?? persona(id, "Ada (fork)", "owner");
      return json({
        persona: {
          ...found,
          ...patch,
          access,
          pinnedSessions: personaPins[found.id] ?? [],
          version: patch ? ++personaVersion : personaVersion,
          credentials: [{ grantId: "g-1", service: "github", ownerId: "tester" }],
        },
        ...(patch?.icon ? { slackIconWarning: "Slack app icon not set." } : {}),
      });
    }
    if (path.startsWith("/api/directory/resolve")) {
      return json({
        matches: [
          { principalId: "bo@acme.com", scopeId: "personal:bo@acme.com", displayName: "Bo Person", type: "internal" },
        ],
      });
    }
    if (path.startsWith("/api/shares/") && shareReply) {
      const body = calls.at(-1)?.body;
      if (method === "POST" && typeof body?.public === "boolean") shareReply = { ...shareReply, public: body.public };
      return json(shareReply);
    }
    if (path.startsWith("/api/directory/channels"))
      return json({ channels: [{ scopeId: "channel:C1", channelId: "C1", name: "eng-launch", isPrivate: false }] });
    if (path.startsWith("/api/directory/teams")) return json({ teams });
    if (path === "/api/contexts")
      return json({ contexts: [{ scopeId: "personal:tester", kind: "personal", name: null, sessionCount: 0 }] });
    if (path === "/api/sessions" && method === "POST")
      return json(
        { session: { id: "s-new", type: "dm", scopeId: "personal:tester", threadRef: "web:tester:new", createdAt: 1 } },
        201,
      );
    if (path === "/api/sessions/s-new/persona" && method === "PUT")
      return json({ persona: { id: "p-cy", name: "Cy", sessionModelId: "alpha" } });
    if (path.includes("/persona")) return json({ persona: null });
    if (path.startsWith("/api/sessions/s-new"))
      return json({
        session: { id: "s-new", type: "dm", scopeId: "personal:tester", threadRef: "web:tester:new", createdAt: 1 },
        items: [],
      });
    if (path.startsWith("/api/runtime-config"))
      return json({
        scopeId: new URL(path, "http://localhost").searchParams.get("scopeId") ?? "personal:tester",
        models: ["alpha"],
        modelCatalog: { alpha: { id: "alpha", label: "Alpha", buttonLabel: "Alpha", provider: "anthropic" } },
        orgDefault: { modelId: "alpha", revision: 1 },
        effective: { modelId: "alpha" },
        scopeOverride: null,
      });
    if (path.startsWith("/api/files?"))
      return json({ owned: [{ id: "f1", name: "plan.md", mimetype: "text/x-plan", sizeBytes: 9, createdAt: 5 }] });
    return json({});
  },
});
dom.window.confirm = () => true;
dom.window.HTMLDialogElement.prototype.showModal = function () {
  this.open = true;
};
dom.window.HTMLDialogElement.prototype.close = function () {
  this.open = false;
};
after(close);

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function mountPage(openId?: string) {
  const main = document.querySelector("main")!;
  const { appState } = await vite.ssrLoadModule("/src/shell-state.ts");
  const personasModule = await vite.ssrLoadModule("/src/personas.ts");
  appState.currentView = "personas";
  appState.mainEl = main;
  if (openId) personasModule.openPersonaById(openId);
  await personasModule.renderPersonasPage();
  return { main, personasModule };
}

function button(root: ParentNode, text: string, within?: string): HTMLButtonElement {
  const scope = within
    ? [...root.querySelectorAll<HTMLElement>(".bot-row")].find((row) => row.textContent?.includes(within))!
    : root;
  const found = [...scope.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text);
  assert.ok(found, `no "${text}" button${within ? ` on ${within}` : ""}`);
  return found;
}

beforeEach(async () => {
  const { appState } = await vite.ssrLoadModule("/src/shell-state.ts");
  appState.me = { user: "tester", personalScope: "personal:tester", org: "acme", companyName: "Acme" };
  calls = [];
  accessError = false;
  confirmExposure = "";
  teams = [];
  access = defaultAccess();
  shareReply = null;
  personaPins = {};
  dom.window.confirm = () => true;
  document.body.innerHTML = '<div id="app"></div><main></main>';
  window.history.replaceState(null, "", "/bots");
});

test("each bot is a row with its role when it isn't the owner, its description and a Chat button", async () => {
  const { main } = await mountPage();
  const rows = [...main.querySelectorAll(".bot-list .bot-row")].map((row) => ({
    name: row.querySelector(".bot-row-title")?.textContent?.trim(),
    role: row.querySelector(".bot-row-role")?.textContent?.trim(),
    description: row.querySelector(".bot-row-description")?.textContent?.trim(),
    buttons: [...row.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent?.trim()),
  }));
  assert.deepEqual(rows, [
    { name: "Ada", role: undefined, description: "Ada description", buttons: ["Open Ada", "Chat"] },
    { name: "Bo", role: "Can edit", description: "Bo description", buttons: ["Open Bo", "Chat"] },
    { name: "Cy", role: "Can chat", description: "Cy description", buttons: ["Open Cy", "Chat"] },
  ]);
});

test("a working bot leads the list, and its page lists its chats and starts a new one from the composer", async () => {
  const { sessionsState } = await vite.ssrLoadModule("/src/sessions.ts");
  const chat = (id: string, title: string, extra: Record<string, unknown>) => ({
    id,
    title,
    type: "dm",
    scopeId: "personal:tester",
    threadRef: `web:tester:${id}`,
    createdAt: Date.now() - 60_000,
    personaId: "p-cy",
    ...extra,
  });
  sessionsState.list = [
    chat("s-w", "Counting sheep", { working: true, workingSince: Date.now() - 5_000 }),
    chat("s-a", "Pick a color", { awaitingInput: true }),
  ];
  try {
    const { main } = await mountPage();
    const first = main.querySelector<HTMLElement>(".bot-row")!;
    assert.deepEqual([first.querySelector(".bot-row-title")?.textContent, first.dataset.state], ["Cy", "working"]);
    personaGate = new Promise((resolve) => setTimeout(resolve, 2_100));
    openBot(main, "Cy");
    await personaGate.then(settle);
    assert.deepEqual(
      [...main.querySelectorAll<HTMLElement>(".bot-chat-row")].map((row) => [
        row.querySelector(".list-row-title")?.textContent,
        row.dataset.state,
      ]),
      [
        ["Counting sheep", "working"],
        ["Pick a color", "waiting"],
      ],
    );
    const input = main.querySelector<HTMLTextAreaElement>(".embedded-composer textarea")!;
    input.value = "Count the goats";
    input.dispatchEvent(new window.Event("input"));
    calls = [];
    main.querySelector<HTMLButtonElement>(".embedded-composer button.send-btn")!.click();
    await settle();
    assert.deepEqual(
      calls
        .filter((c) => c.method !== "GET")
        .slice(0, 2)
        .map((c) => [c.method, c.path, c.body]),
      [
        ["POST", "/api/sessions", { scopeId: "personal:tester" }],
        ["PUT", "/api/sessions/s-new/persona", { personaId: "p-cy" }],
      ],
    );
  } finally {
    sessionsState.list = [];
  }
});

test("Browse always offers Bots and the Bots page renders actions without feature gating", async () => {
  const { main } = await mountPage();
  const { destinations } = await vite.ssrLoadModule("/src/browse.ts");
  assert.equal(
    destinations().some((d: { label: string }) => d.label === "Bots"),
    true,
  );
  assert.equal(
    destinations().some((d: { label: string }) => d.label === "Projects"),
    false,
  );
  assert.ok(main.querySelector(".list-page-action"));
  assert.equal(main.querySelectorAll(".bot-row").length, 3);
});

test("Chat starts a conversation, sets its persona before anything is sent, and opens on the model core started it on", async () => {
  const { main } = await mountPage();
  calls = [];
  button(main, "Chat", "Cy").click();
  await settle();
  const writes = calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.path, c.body]);
  assert.deepEqual(writes.slice(0, 2), [
    ["POST", "/api/sessions", { scopeId: "personal:tester" }],
    ["PUT", "/api/sessions/s-new/persona", { personaId: "p-cy" }],
  ]);
  assert.equal(
    calls.some((c) => c.path === "/api/turn"),
    false,
  );
  const { sessionsState } = await vite.ssrLoadModule("/src/sessions.ts");
  assert.equal(sessionsState.list.find((s: { id: string }) => s.id === "s-new")?.personaId, "p-cy");
  assert.deepEqual(JSON.parse(dom.window.localStorage.getItem("web-ui:model-picks") ?? "[]"), [
    ["web:tester:new", "alpha"],
  ]);
});

test("the list's buttons still work after the chat they opened is archived from the sidebar, and after a bot is deleted", async () => {
  const { main } = await mountPage();
  button(main, "Chat", "Cy").click();
  await settle();
  (await vite.ssrLoadModule("/src/shell.ts")).switchView("personas");
  (await vite.ssrLoadModule("/src/sessions.ts")).archiveSessionById("s-new");
  await manageBot(main, "Ada");
  button(main, "Delete bot").click();
  await settle();
  assert.equal(button(main, "Chat", "Bo").disabled, false);
});

test("opening a bot leaves the list at once, before its details arrive", async () => {
  const { main } = await mountPage();
  openBot(main, "Ada");
  assert.equal(main.querySelector('[role="status"]')?.textContent, "Loading…");
  await settle();
  assert.equal(main.querySelector(".bot-head-name")?.textContent?.trim(), "Ada");
});

test("Fork hands off to QM in a new chat instead of copying on the page", async () => {
  const { main } = await openPersonaPage("Ada");
  const { storedDraft, newChatDraftKey } = await vite.ssrLoadModule("/src/drafts.ts");
  calls = [];
  button(main, "Fork").click();
  await settle();
  assert.equal(storedDraft(newChatDraftKey("tester")), "Fork the Ada bot for me.");
  assert.equal(
    calls.some((c) => c.method === "POST" && c.path === "/api/personas"),
    false,
  );
});

const sections = (root: ParentNode) =>
  Object.fromEntries(
    [...root.querySelectorAll(".persona-section")].map((section) => [
      section.querySelector("h3")?.textContent?.trim(),
      {
        actions: [...section.querySelectorAll(".persona-section-actions button")].map((b) => b.textContent?.trim()),
        items: [...section.querySelectorAll(".persona-item .persona-skill-name, .permission-person-label")].map((n) =>
          n.textContent?.trim(),
        ),
      },
    ]),
  );

function openBot(main: ParentNode, name: string): void {
  main.querySelector<HTMLButtonElement>(`button[aria-label="Open ${name}"]`)!.click();
}

async function manageBot(main: ParentNode, name: string): Promise<void> {
  openBot(main, name);
  await settle();
  main.querySelector<HTMLButtonElement>(".bot-head-manage")!.click();
  await settle();
}

async function openPersonaPage(name: string) {
  const mounted = await mountPage();
  await manageBot(mounted.main, name);
  return mounted;
}

test("a reader can add bots but cannot edit other access", async () => {
  const { main } = await openPersonaPage("Cy");
  assert.equal(main.querySelector("form.persona-form"), null);
  assert.match(main.textContent ?? "", /Cy instructions/);
  assert.deepEqual(sections(main), {
    Skills: { actions: [], items: [] },
    Crons: { actions: ["New cron"], items: [] },
    Credentials: { actions: [], items: ["github"] },
    "Channels and groups": { actions: [], items: ["#design"] },
    "Who has access": { actions: ["Add bots"], items: ["You"] },
  });
  assert.equal(main.querySelector(".persona-item-remove"), null);
});

test("a channel or group with no name and no conversation here is named as the rest of the UI names it", async () => {
  access = [
    { scopeId: "personal:tester", role: "owner" },
    { scopeId: "channel:C7", role: "read" },
    { scopeId: "group:G7", role: "read" },
  ];
  const { main } = await openPersonaPage("Ada");
  assert.deepEqual(sections(main)["Channels and groups"]!.items, ["Shared channel", "Group"]);
});

const accessPuts = () => calls.filter((c) => c.method === "PUT" && c.path.endsWith("/access"));

const putBody = () => accessPuts()[0]?.body;

const flash = (root: ParentNode) => root.querySelector(".action-notice")?.textContent?.trim();

const accessRow = (root: ParentNode, scope: string) =>
  root.querySelector<HTMLElement>(`.permission-row[data-scope="${scope}"]`)!;

function roleOptions(root: ParentNode, scope: string): HTMLButtonElement[] {
  accessRow(root, scope).querySelector<HTMLButtonElement>(".menu-button")!.click();
  return [...accessRow(root, scope).querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
}

async function pickRole(root: ParentNode, scope: string, label: string): Promise<void> {
  roleOptions(root, scope)
    .find((o) => o.textContent?.trim().startsWith(label))!
    .click();
  await settle();
}

test("an owner pins the persona in a channel from its row", async () => {
  const { main } = await openPersonaPage("Ada");
  calls = [];
  button(main, "Pin").click();
  await settle();
  assert.deepEqual(putBody(), {
    access: [
      { scopeId: "personal:tester", role: "owner" },
      { scopeId: "channel:C9", role: "read", pinned: true },
    ],
  });
  assert.equal(flash(main), "Pinned in #design.");
});

test("Add channel searches your Slack channels in a picker modal and adds one with chat access", async () => {
  const { main } = await openPersonaPage("Ada");
  button(main, "Add channel").click();
  await settle();
  const dialog = document.querySelector<HTMLDialogElement>("dialog.bot-pick")!;
  const input = dialog.querySelector<HTMLInputElement>(".bot-pick-search input")!;
  input.value = "eng";
  input.dispatchEvent(new window.Event("input"));
  await settle();
  assert.deepEqual(
    [...dialog.querySelectorAll(".bot-pick-name")].map((n) => n.textContent?.trim()),
    ["eng-launch"],
  );
  assert.equal(
    calls.some((c) => c.path.startsWith("/api/directory/resolve")),
    false,
  );
  calls = [];
  dialog.querySelector<HTMLButtonElement>(".bot-pick-row")!.click();
  await settle();
  assert.deepEqual(putBody(), {
    access: [
      { scopeId: "personal:tester", role: "owner" },
      { scopeId: "channel:C9", role: "read" },
      { scopeId: "channel:C1", role: "read" },
    ],
  });
  assert.equal(flash(main), "Added #eng-launch.");
  assert.equal(document.querySelector("dialog"), null);

  let asked = "";
  dom.window.confirm = (question?: string) => {
    asked = question ?? "";
    return true;
  };
  calls = [];
  main.querySelector<HTMLButtonElement>('button[aria-label="Remove #design"]')!.click();
  await settle();
  assert.equal(asked, "Remove #design from Ada?");
  assert.deepEqual(putBody(), { access: [{ scopeId: "personal:tester", role: "owner" }] });
});

test("an owner attaches one of their credentials and detaches one", async () => {
  const { main } = await openPersonaPage("Ada");
  button(main, "Attach").click();
  await settle();
  const dialog = document.querySelector<HTMLDialogElement>("dialog.bot-pick")!;
  const choices = [...dialog.querySelectorAll<HTMLButtonElement>(".bot-pick-row")];
  assert.deepEqual(
    choices.map((c) => [
      [c.querySelector(".bot-pick-name")?.textContent?.trim(), c.querySelector(".bot-pick-meta")?.textContent?.trim()]
        .filter(Boolean)
        .join(" "),
      c.disabled,
    ]),
    [
      ["github octo", true],
      ["linear", false],
    ],
  );
  calls = [];
  choices[1]!.click();
  await settle();
  assert.deepEqual(
    calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.path, c.body]),
    [["POST", "/api/personas/p-ada/credentials", { credentialId: "cred-lin" }]],
  );
  calls = [];
  main.querySelector<HTMLButtonElement>('button[aria-label="Detach github"]')!.click();
  await settle();
  assert.deepEqual(
    calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.path]),
    [["DELETE", "/api/personas/p-ada/credentials/g-1"]],
  );
});

test("New cron and Ask QM open a chat wearing the persona with the request started", async () => {
  const { main } = await openPersonaPage("Ada");
  calls = [];
  button(main, "New cron").click();
  await settle();
  assert.deepEqual(
    calls
      .filter((c) => c.method !== "GET")
      .slice(0, 2)
      .map((c) => [c.method, c.path, c.body]),
    [
      ["POST", "/api/sessions", { scopeId: "personal:tester" }],
      ["PUT", "/api/sessions/s-new/persona", { personaId: "p-ada" }],
    ],
  );
  const { storedDraft } = await vite.ssrLoadModule("/src/drafts.ts");
  assert.equal(storedDraft("web:tester:new"), "Let's add a new cron to the Bot Ada");
});

test("an editor saves the fields they changed inline with PATCH", async () => {
  const { main } = await mountPage();
  personas[1]!.name = "Bo\t";
  await manageBot(main, "Bo");
  personas[1]!.name = "Bo";
  const nameInput = main.querySelector<HTMLInputElement>(".bot-inline-title")!;
  const instInput = main.querySelector<HTMLTextAreaElement>(".bot-inline-instructions")!;
  assert.equal(main.querySelector(".bot-save-pill"), null);
  enter(nameInput, "Bo 2", false);
  enter(instInput, "Be brief.", false);
  assert.equal(main.querySelector(".bot-save-pill")?.textContent, "Unsaved changes");
  calls = [];
  instInput.dispatchEvent(new window.Event("blur"));
  await settle();
  const patch = calls.find((c) => c.method === "PATCH");
  assert.deepEqual(patch && [patch.path, patch.body], [
    "/api/personas/p-bo",
    { name: "Bo 2", instructions: "Be brief." },
  ]);
  enter(main.querySelector<HTMLInputElement>(".bot-inline-desc")!, "Bo description");
  await settle();
  assert.deepEqual(calls.filter((c) => c.method === "PATCH").at(-1)?.body, { description: "Bo description" });
});

const enter = (input: HTMLInputElement | HTMLTextAreaElement, value: string, blur = true) => {
  input.value = value;
  input.dispatchEvent(new window.Event("input"));
  if (blur) input.dispatchEvent(new window.Event("blur"));
};

test("a save answered late keeps what was typed meanwhile, and each edit is sent when it is left", async () => {
  const { main } = await openPersonaPage("Bo");
  const nameInput = main.querySelector<HTMLInputElement>(".bot-inline-title")!;
  const instInput = main.querySelector<HTMLTextAreaElement>(".bot-inline-instructions")!;
  const shown = () => [nameInput.value, instInput.value, main.querySelector(".bot-save-pill")?.textContent];
  const patches = () => calls.filter((c) => c.method === "PATCH").map((c) => c.body);
  let answer = () => {};
  const hold = () => (patchGate = new Promise<void>((resolve) => (answer = resolve)));
  calls = [];
  hold();
  enter(nameInput, "Bo 2");
  const whileSaving = shown()[2];
  enter(instInput, "Be brief.", false);
  assert.deepEqual([whileSaving, shown()[2]], ["Saving…", "Unsaved changes"]);
  answer();
  await settle();
  assert.deepEqual(shown(), ["Bo 2", "Be brief.", "Unsaved changes"]);
  hold();
  instInput.dispatchEvent(new window.Event("blur"));
  enter(nameInput, "Bo 3");
  const sentWhileHeld = patches();
  answer();
  await settle();
  assert.deepEqual(sentWhileHeld, [{ name: "Bo 2" }, { instructions: "Be brief." }, { name: "Bo 3" }]);
  assert.deepEqual(patches(), sentWhileHeld);
  assert.deepEqual(shown(), ["Bo 3", "Be brief.", "Saved"]);
  enter(instInput, "Be brief!", false);
  assert.deepEqual(shown(), ["Bo 3", "Be brief!", "Unsaved changes"]);
  enter(instInput, "Be brief.", false);
  assert.deepEqual(shown(), ["Bo 3", "Be brief.", undefined]);
});

test("Saved stays up for four seconds", async (t) => {
  const { main } = await openPersonaPage("Bo");
  const pill = () => main.querySelector(".bot-save-pill")?.textContent;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  enter(main.querySelector<HTMLTextAreaElement>(".bot-inline-instructions")!, "Be brief.");
  for (let turn = 0; turn < 20; turn++) await new Promise(setImmediate);
  t.mock.timers.tick(3999);
  const beforeFour = pill();
  t.mock.timers.tick(1);
  assert.deepEqual([beforeFour, pill()], ["Saved", undefined]);
});

test("an older save that reaches the server last is not answered with a write nobody asked for", async () => {
  const { main } = await openPersonaPage("Bo");
  const nameInput = main.querySelector<HTMLInputElement>(".bot-inline-title")!;
  const instInput = main.querySelector<HTMLTextAreaElement>(".bot-inline-instructions")!;
  const shown = () => [
    instInput.value,
    main.querySelector(".bot-save-pill")?.textContent,
    main.querySelector(".form-error")?.textContent,
  ];
  const patches = () => calls.filter((c) => c.method === "PATCH").map((c) => c.body);
  let answer = () => {};
  patchGate = new Promise<void>((resolve) => (answer = resolve));
  calls = [];
  enter(instInput, "First");
  await settle();
  patchGate = Promise.resolve();
  enter(instInput, "Second");
  await settle();
  answer();
  await settle();
  assert.deepEqual(shown(), ["Second", "Unsaved changes", "Couldn't save this bot."]);
  enter(nameInput, "Bo 2");
  await settle();
  assert.deepEqual(patches(), [{ instructions: "First" }, { instructions: "Second" }, { name: "Bo 2" }]);
  instInput.dispatchEvent(new window.Event("blur"));
  await settle();
  assert.deepEqual(patches().at(-1), { instructions: "Second" });
  assert.deepEqual(shown(), ["Second", "Saved", undefined]);
});

test("cancelling or clearing the name while a rename is unanswered leaves that rename alone", async () => {
  const { main } = await openPersonaPage("Bo");
  const nameInput = main.querySelector<HTMLInputElement>(".bot-inline-title")!;
  let answer = () => {};
  patchGate = new Promise<void>((resolve) => (answer = resolve));
  calls = [];
  enter(nameInput, "Bo 2");
  nameInput.focus();
  enter(nameInput, "Bo 3", false);
  nameInput.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" }));
  enter(nameInput, "");
  enter(main.querySelector<HTMLTextAreaElement>(".bot-inline-instructions")!, "Be brief.");
  answer();
  await settle();
  const patches = calls.filter((c) => c.method === "PATCH").map((c) => c.body);
  assert.deepEqual(patches, [{ name: "Bo 2" }, { instructions: "Be brief." }]);
  assert.equal(nameInput.value, "Bo 2");
});

test("a save answered while the name is empty does not show Saved beside the name error", async () => {
  const { main } = await openPersonaPage("Bo");
  const nameInput = main.querySelector<HTMLInputElement>(".bot-inline-title")!;
  let answer = () => {};
  patchGate = new Promise<void>((resolve) => (answer = resolve));
  enter(main.querySelector<HTMLTextAreaElement>(".bot-inline-instructions")!, "Be brief.");
  enter(nameInput, "", false);
  answer();
  await settle();
  nameInput.dispatchEvent(new window.Event("blur"));
  assert.deepEqual(
    [main.querySelector(".bot-save-pill")?.textContent, main.querySelector(".form-error")?.textContent?.trim()],
    [undefined, "A name is required."],
  );
});

test("Manage reopens only after that bot's unfinished saves are answered", async () => {
  const { main } = await openPersonaPage("Bo");
  let answer = () => {};
  patchGate = new Promise<void>((resolve) => (answer = resolve));
  calls = [];
  enter(main.querySelector<HTMLInputElement>(".bot-inline-title")!, "Bo 2");
  enter(main.querySelector<HTMLTextAreaElement>(".bot-inline-instructions")!, "Be brief.");
  main.querySelector<HTMLButtonElement>(".context-back")!.click();
  await settle();
  main.querySelector<HTMLButtonElement>(".bot-head-manage")!.click();
  await settle();
  const editorWhileHeld = main.querySelector(".bot-inline-instructions");
  answer();
  await settle();
  assert.equal(editorWhileHeld, null);
  enter(main.querySelector<HTMLTextAreaElement>(".bot-inline-instructions")!, "Be kind.");
  await settle();
  assert.deepEqual(
    calls.filter((c) => c.path === "/api/personas/p-bo").map((c) => c.body ?? c.method),
    [{ name: "Bo 2" }, { instructions: "Be brief." }, "GET", "GET", { instructions: "Be kind." }],
  );
});

test("Manage reloading in place swaps the form out while a save is unanswered", async () => {
  const { main } = await openPersonaPage("Bo");
  let answer = () => {};
  patchGate = new Promise<void>((resolve) => (answer = resolve));
  enter(main.querySelector<HTMLInputElement>(".bot-inline-title")!, "Bo 2");
  window.dispatchEvent(new window.PopStateEvent("popstate"));
  await settle();
  const editorWhileHeld = main.querySelector(".bot-inline-instructions");
  answer();
  await settle();
  assert.deepEqual([editorWhileHeld, main.querySelectorAll(".bot-inline-instructions").length], [null, 1]);
});

test("an owner grants another bot chat access in the share dialog", async () => {
  const { main } = await openPersonaPage("Ada");
  button(main, "Add people or bots").click();
  await settle();
  const dialog = document.querySelector<HTMLDialogElement>("dialog.share-dialog")!;
  const input = dialog.querySelector<HTMLInputElement>("#app-people-query")!;
  input.value = "Bo";
  input.dispatchEvent(new window.Event("input"));
  await new Promise((r) => setTimeout(r, 180));
  const result = [...dialog.querySelectorAll<HTMLButtonElement>(".project-member-result")].find(
    (b) => b.querySelector(".project-member-name")?.textContent?.trim() === "Bo",
  );
  assert.ok(result);
  result.click();
  await settle();
  button(dialog, "Add").click();
  await settle();
  assert.deepEqual(putBody(), {
    access: [
      { scopeId: "personal:tester", role: "owner" },
      { scopeId: "channel:C9", role: "read" },
      { scopeId: "persona:p-bo", role: "read" },
    ],
  });
});

test("an owner changes a person's role and removes them from the row", async () => {
  access = [
    { scopeId: "personal:tester", role: "owner" },
    { scopeId: "personal:bo@acme.com", role: "read", label: "Bo Person" },
  ];
  const { main } = await openPersonaPage("Ada");
  calls = [];
  await pickRole(main, "personal:bo@acme.com", "Can edit");
  assert.deepEqual(putBody(), {
    access: [
      { scopeId: "personal:tester", role: "owner" },
      { scopeId: "personal:bo@acme.com", role: "write" },
    ],
  });
  assert.equal(flash(main), "Access saved.");

  let asked = "";
  dom.window.confirm = (question?: string) => {
    asked = question ?? "";
    return true;
  };
  calls = [];
  await pickRole(main, "personal:bo@acme.com", "Remove access");
  assert.equal(asked, "Remove Bo Person from Ada?");
  assert.deepEqual(putBody(), { access: [{ scopeId: "personal:tester", role: "owner" }] });
  assert.equal(flash(main), "Removed Bo Person.");

  accessError = true;
  calls = [];
  await pickRole(main, "personal:bo@acme.com", "Can edit");
  assert.ok(putBody());
  assert.equal(flash(main), "Removed Bo Person.");
  assert.equal(accessRow(main, "personal:bo@acme.com").querySelector("fieldset")!.disabled, false);
  assert.equal(
    main.querySelector(".persona-action-error[role=alert]")?.textContent?.trim(),
    "a persona must keep at least one owner",
  );
});

test("when Slack refuses the bot's new icon for its Slack app, saving says so and hands the fix to QM", async () => {
  const { main } = await openPersonaPage("Ada");
  main.querySelector<HTMLButtonElement>('button[aria-label="Change icon"]')!.click();
  await settle();
  document.querySelector<HTMLButtonElement>(".project-icon-cell")!.click();
  await settle();
  main.querySelector<HTMLButtonElement>(".action-notice button")!.click();
  const { storedDraft, newChatDraftKey } = await vite.ssrLoadModule("/src/drafts.ts");
  assert.equal(
    storedDraft(newChatDraftKey("tester")),
    "Fix the Slack app icon for the Ada bot. Slack app icon not set.",
  );
});

test("the only owner's row renders a static Owner label with no role menu, until another owner is added", async () => {
  const { main } = await openPersonaPage("Ada");
  const row = accessRow(main, "personal:tester");
  assert.equal(row.querySelector(".permission-owner")?.textContent?.trim(), "Owner");
  assert.equal(row.querySelector(".permission-control"), null);

  access = [
    { scopeId: "personal:tester", role: "owner" },
    { scopeId: "personal:bo@acme.com", role: "owner", label: "Bo Person" },
  ];
  const again = await openPersonaPage("Ada");
  assert.equal(
    roleOptions(again.main, "personal:tester").some((o) => o.getAttribute("aria-disabled") === "true"),
    false,
  );
});

test("a bot's Files button opens the Files page at that bot's address, where only an editor can add", async () => {
  const { main } = await mountPage();
  const shown = async () => {
    await settle();
    await settle();
    return {
      asked: calls.find((call) => call.path.startsWith("/api/files?"))?.path,
      names: [...main.querySelectorAll(".file-tile-name")].map((el) => el.textContent),
      back: main.querySelector(".context-back")?.textContent?.trim() ?? null,
      canAdd: Boolean(main.querySelector(".list-page-action")),
    };
  };
  openBot(main, "Bo");
  await settle();
  calls = [];
  button(main, "Files").click();
  assert.deepEqual(await shown(), {
    asked: "/api/files?limit=60&owner=persona%3Ap-bo",
    names: ["plan.md"],
    back: "Bo",
    canAdd: true,
  });
  assert.equal(`${location.pathname}${location.search}`, "/files?owner=persona%3Ap-bo");
  const search = main.querySelector<HTMLInputElement>(".list-search input")!;
  search.value = "nomatch";
  search.dispatchEvent(new window.Event("input"));
  const beforeBack = history.length;
  main.querySelector<HTMLButtonElement>(".context-back")!.click();
  await settle();
  assert.equal(main.querySelector(".bot-head-name")!.textContent, "Bo");
  assert.equal(history.length, beforeBack + 1);
  calls = [];
  history.pushState(null, "", "/files?owner=persona%3Ap-cy");
  window.dispatchEvent(new window.Event("popstate"));
  assert.deepEqual(await shown(), {
    asked: "/api/files?limit=60&owner=persona%3Ap-cy",
    names: ["plan.md"],
    back: "Cy",
    canAdd: false,
  });
  calls = [];
  history.pushState(null, "", "/files?owner=personal%3Atester");
  window.dispatchEvent(new window.Event("popstate"));
  assert.deepEqual(await shown(), { asked: "/api/files?limit=60", names: ["plan.md"], back: null, canAdd: true });
  assert.equal(`${location.pathname}${location.search}`, "/files");
});

test("a reader sees their role, the owners to ask, and no controls", async () => {
  access = [
    { scopeId: "personal:u-alice", role: "owner", label: "Alice Smith" },
    { scopeId: "personal:u-bob", role: "owner", label: "Bob Jones" },
    { scopeId: "personal:tester", role: "read" },
  ];
  const { main } = await openPersonaPage("Cy");
  const section = main.querySelector(".persona-access-list")!.closest(".persona-section")!;
  assert.deepEqual(
    [...section.querySelectorAll(".permission-row")].map((row) => [
      row.querySelector(".permission-person-label")?.textContent?.trim(),
      row.querySelector(".permission-owner")?.textContent?.trim(),
    ]),
    [
      ["Alice Smith", "Owner"],
      ["Bob Jones", "Owner"],
      ["You", "Can chat"],
    ],
  );
  assert.match(section.textContent ?? "", /For other access changes, ask Alice Smith or Bob Jones\./);
  assert.equal(section.querySelector(".permission-control"), null);
  assert.equal(section.querySelector("#persona-grantee-search"), null);
});

test("Share modal renders display names, multiple bot owners, plain channel rows, and no raw UUIDs", async () => {
  const ownerA = "personal:9a4cc3d9-d316-43c8-a524-0282ec0aff08";
  const ownerB = "personal:4e7b1a02-8c94-4f21-b630-55d19fa80312";
  const viewerScope = "personal:7c8e9f01-2345-4678-9abc-def012345678";
  access = [
    { scopeId: ownerA, role: "owner", label: "Ada Lovelace" },
    { scopeId: ownerB, role: "owner", label: "Blair Reeves" },
    { scopeId: "org:acme", role: "owner" },
    { scopeId: viewerScope, role: "read" },
    { scopeId: "team:design", role: "read" },
    { scopeId: "channel:C9", role: "read", label: "#design" },
  ];
  const { openShare } = await vite.ssrLoadModule("/src/share-dialog.ts");
  await openShare({ type: "bot", id: "p-ada", title: "Ada" });
  const botDialog = document.querySelector("dialog.share-dialog")!;
  const botRows = [...botDialog.querySelectorAll(".project-member-list")[0]!.querySelectorAll(".permission-row")].map(
    (row) => [
      row.querySelector(".inbox-avatar")?.textContent?.trim() ?? "",
      row.querySelector(".permission-person-label")?.textContent?.trim() ?? "",
      row.querySelector(".permission-owner")?.textContent?.trim() ?? "",
    ],
  );
  assert.deepEqual(botRows, [
    ["AL", "Ada Lovelace", "Owner"],
    ["BR", "Blair Reeves", "Owner"],
    ["", "Acme", "Owner"],
    ["UP", "Unknown person", ""],
    ["", "Team design", ""],
    ["", "#design", ""],
  ]);
  const generalRow = botDialog.querySelectorAll(".project-member-list")[1]!;
  assert.equal(generalRow.querySelector<HTMLFieldSetElement>(".general-access-control")?.disabled, true);
  assert.equal(generalRow.querySelector(".permission-owner")?.textContent?.trim(), "Owner");
  assert.equal(botDialog.querySelector(".scope-chip"), null);
  assert.equal(
    calls.some((c) => c.path.startsWith("/api/scope-labels")),
    false,
  );
  assert.doesNotMatch(botDialog.textContent ?? "", /9a4cc3d9|4e7b1a02|7c8e9f01/i);
  botDialog.remove();

  const appOwner = "personal:11112222-3333-4444-5555-666677778888";
  const appGrantee = "personal:22223333-4444-5555-6666-777788889999";
  shareReply = {
    owner: appOwner,
    offers: { org: true, manage: true, email: true, public: false },
    grantees: [{ scope: appGrantee, permission: "read" }],
    labels: { [appOwner]: "personal:UOWNER", [appGrantee]: "personal:blair@acme.com" },
    names: { [appOwner]: "Dana Mercer", [appGrantee]: "Blair Reeves" },
  };
  await openShare({ type: "deploy", id: "launch", title: "Launch", owner: appOwner });
  const appDialog = document.querySelector("dialog.share-dialog")!;
  const appRows = [...appDialog.querySelectorAll(".project-member-list")[0]!.querySelectorAll(".permission-row")].map(
    (row) => [
      row.querySelector(".inbox-avatar")?.textContent?.trim() ?? "",
      row.querySelector(".permission-person-label")?.textContent?.trim() ?? "",
    ],
  );
  assert.deepEqual(appRows, [
    ["DM", "Dana Mercer"],
    ["BR", "Blair Reeves"],
  ]);
  assert.doesNotMatch(appDialog.textContent ?? "", /11112222|22223333|UOWNER|blair@acme\.com/i);
  appDialog.remove();

  shareReply = {
    owner: "org:acme",
    public: false,
    externalSharing: true,
    offers: { org: true, manage: true, email: true, public: false },
    grantees: [],
  };
  await openShare({ type: "deploy", id: "org-app", title: "Org App", owner: "org:acme" });
  const orgAppDialog = document.querySelector("dialog.share-dialog")!;
  const orgGeneral = orgAppDialog.querySelectorAll(".project-member-list")[1]!;
  assert.equal(orgGeneral.querySelector<HTMLFieldSetElement>(".general-access-control")?.disabled, true);
  assert.equal(orgGeneral.querySelector(".menu-button")?.textContent?.trim(), "Acme");
  assert.equal(orgGeneral.querySelector(".permission-owner")?.textContent?.trim(), "Owner");
  orgAppDialog.remove();

  shareReply = {
    owner: "org:acme",
    public: true,
    externalSharing: true,
    offers: { org: true, manage: true, email: true, public: false },
    grantees: [],
  };
  await openShare({ type: "deploy", id: "transferred-public-org-app", title: "Transferred", owner: "org:acme" });
  const transferredDialog = document.querySelector("dialog.share-dialog")!;
  const transferredGeneral = transferredDialog.querySelectorAll(".project-member-list")[1]!;
  assert.equal(transferredGeneral.querySelector<HTMLFieldSetElement>(".general-access-control")?.disabled, true);
  assert.equal(transferredGeneral.querySelector(".menu-button")?.textContent?.trim(), "Anyone with the link");
  transferredDialog.remove();
  const dupA = "personal:aaaaaaaa-1111-4222-8333-444444444441";
  const dupB = "personal:bbbbbbbb-1111-4222-8333-444444444442";
  const unkA = "personal:cccccccc-1111-4222-8333-444444444443";
  const unkB = "personal:dddddddd-1111-4222-8333-444444444444";
  shareReply = {
    owner: appOwner,
    public: false,
    externalSharing: true,
    offers: { org: true, manage: true, email: true, public: false },
    grantees: [
      { scope: dupA, permission: "read" },
      { scope: dupB, permission: "read" },
      { scope: unkA, permission: "read" },
      { scope: unkB, permission: "read" },
    ],
    labels: { [dupA]: "personal:alex.a@acme.test", [dupB]: "personal:alex.b@acme.test" },
    names: { [dupA]: "Alex Chen", [dupB]: "Alex Chen" },
  };
  await openShare({ type: "deploy", id: "dup-app", title: "Dup App", owner: appOwner });
  const dupDialog = document.querySelector("dialog.share-dialog")!;
  const dupLabels = [
    ...dupDialog.querySelectorAll(".project-member-list")[0]!.querySelectorAll(".permission-person-label"),
  ].map((el) => el.textContent?.trim());
  assert.deepEqual(dupLabels.slice(1), [
    "Alex Chen (alex.a@acme.test)",
    "Alex Chen (alex.b@acme.test)",
    "Unknown person (444443)",
    "Unknown person (444444)",
  ]);
  dupDialog.remove();
});

test("bot page shows Pinned above Chats, toggles scope pins for editors only, and Chat opens the pinned thread", async () => {
  const pinned = {
    id: "s-pin",
    title: "Weekly Ops",
    type: "dm",
    scopeId: "personal:tester",
    threadRef: "web:tester:pin",
    createdAt: 10,
    lastActivityAt: 10,
    personaId: "p-ada",
  };
  const recent = {
    id: "s-recent",
    title: "Ad-hoc check",
    type: "dm",
    scopeId: "personal:tester",
    threadRef: "web:tester:recent",
    createdAt: 5,
    lastActivityAt: 5,
    personaId: "p-ada",
  };
  const { sessionsState } = await vite.ssrLoadModule("/src/sessions.ts");
  sessionsState.list = [pinned, recent];
  personaPins = { "p-ada": [pinned], "p-cy": [{ ...pinned, personaId: "p-cy" }] };

  const { main } = await mountPage();
  calls = [];
  button(main, "Chat", "Ada").click();
  await settle();
  assert.equal(
    calls.some((c) => c.method === "POST" && c.path === "/api/sessions"),
    false,
  );
  assert.ok(calls.some((c) => c.path.startsWith("/api/sessions/s-pin")));

  const detail = await mountPage("p-ada");
  const groups = [...detail.main.querySelectorAll(".list-group")].map((g) => ({
    label: g.getAttribute("aria-label"),
    rows: [...g.querySelectorAll(".bot-chat-row .list-row-title")].map((t) => t.textContent?.trim()),
  }));
  assert.deepEqual(groups, [
    { label: "Pinned", rows: ["Weekly Ops"] },
    { label: "Chats", rows: ["Ad-hoc check"] },
  ]);

  calls = [];
  detail.main.querySelector<HTMLButtonElement>('button[aria-label="Unpin Weekly Ops"]')!.click();
  await settle();
  assert.ok(calls.some((c) => c.method === "DELETE" && c.path === "/api/scope-pins/s-pin?scope=persona%3Ap-ada"));

  const reader = await mountPage("p-cy");
  assert.equal(reader.main.querySelector(".pin-btn"), null);
  sessionsState.list = [];
});

test("New bot allows blank instructions, defaults to Only you, and hides Slack when Slack is not configured", async () => {
  const { main } = await mountPage();
  button(main, "New bot").click();
  await settle();
  assert.match(main.querySelector(".new-bot-access-list")?.textContent ?? "", /Only you/);
  assert.equal(main.querySelector(".new-bot-slack"), null);
  const nameInput = main.querySelector<HTMLInputElement>('input[name="name"]')!;
  nameInput.value = "Ops Space";
  nameInput.dispatchEvent(new window.Event("input"));
  calls = [];
  button(main, "Create bot").click();
  await settle();
  const post = calls.find((c) => c.method === "POST" && c.path === "/api/personas");
  assert.deepEqual(post?.body, { name: "Ops Space", description: "", instructions: "" });
});

test("a suggested bot opens the New bot form with its job written, and creates nothing until submitted", async () => {
  const { main } = await mountPage();
  const BOT_IDEAS = (await vite.ssrLoadModule("/src/tab-starters.ts")).ideasFor("bots");
  const search = main.querySelector<HTMLInputElement>(".list-search input")!;
  search.value = "Ada";
  search.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.equal(main.querySelector(".starter"), null);
  search.value = "";
  search.dispatchEvent(new window.Event("input", { bubbles: true }));
  calls = [];
  main.querySelectorAll<HTMLButtonElement>(".starter")[2]!.click();
  await settle();
  assert.equal(main.querySelector<HTMLTextAreaElement>('textarea[name="instructions"]')!.value, BOT_IDEAS[2].prompt);
  assert.equal(main.querySelector<HTMLInputElement>('input[name="name"]')!.value, "Night Watch");
  assert.deepEqual(
    calls.filter((c) => c.method === "POST").map((c) => c.path),
    ["/api/personas/suggest"],
  );
  button(main, "Create bot").click();
  await settle();
  assert.deepEqual(calls.find((c) => c.method === "POST" && c.path === "/api/personas")?.body, {
    name: "Night Watch",
    description: BOT_IDEAS[2].detail,
    instructions: BOT_IDEAS[2].prompt,
    icon: { kind: "emoji", value: BOT_IDEAS[2].icon },
  });
});

test("New bot with Slack lets users add a Team with role and creates a private Slack channel in one request", async () => {
  teams = [{ id: "ops", scopeId: "team:ops", name: "Ops", memberCount: 4 }];
  const { main } = await mountPage();
  const { appState } = await vite.ssrLoadModule("/src/shell-state.ts");
  appState.me = {
    ...appState.me!,
    slackConnected: true,
    chatSurfaces: [{ kind: "slack", label: "Slack" }],
  };
  button(main, "New bot").click();
  await settle();
  assert.ok(main.querySelector(".new-bot-slack"));
  const nameInput = main.querySelector<HTMLInputElement>('input[name="name"]')!;
  nameInput.value = "Support Desk";
  nameInput.dispatchEvent(new window.Event("input"));
  await settle();
  button(main, "Ops").click();
  await settle();
  const teamRow = accessRow(main, "team:ops");
  assert.match(teamRow.textContent ?? "", /Ops/);
  await pickRole(main, "team:ops", "Can edit");
  const slackCtrl = main.querySelector<HTMLElement>(".new-bot-slack-select")!;
  slackCtrl.querySelector<HTMLButtonElement>(".menu-button")!.click();
  [...slackCtrl.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
    .find((o) => o.textContent?.includes("Create private #support-desk"))!
    .click();
  await settle();
  const slugInput = main.querySelector<HTMLInputElement>('input[name="slackChannelName"]')!;
  assert.equal(slugInput.value, "support-desk");
  const privBox = main.querySelector<HTMLInputElement>('input[name="slackChannelPrivate"]')!;
  assert.equal(privBox.checked, true);
  calls = [];
  button(main, "Create bot").click();
  await settle();
  const post = calls.find((c) => c.method === "POST" && c.path === "/api/personas");
  assert.deepEqual(post?.body, {
    name: "Support Desk",
    description: "",
    instructions: "",
    access: [
      { scopeId: "personal:tester", role: "owner" },
      { scopeId: "team:ops", role: "write" },
    ],
    slack: { createChannel: { name: "support-desk", isPrivate: true } },
  });
});

test("Share dialog searches Teams with human names, offers Bot roles, and confirms public-channel credential exposure", async () => {
  teams = [{ id: "acme-labs", scopeId: "team:acme-labs", name: "Acme Labs", memberCount: 6 }];
  const { main } = await openPersonaPage("Ada");
  button(main, "Add people or bots").click();
  await settle();
  const dialog = document.querySelector<HTMLDialogElement>("dialog.share-dialog")!;
  const input = dialog.querySelector<HTMLInputElement>("#app-people-query")!;
  input.value = "labs";
  input.dispatchEvent(new window.Event("input"));
  await new Promise((r) => setTimeout(r, 180));
  const result = [...dialog.querySelectorAll<HTMLButtonElement>(".project-member-result")].find((b) =>
    b.textContent?.includes("Acme Labs"),
  );
  assert.ok(result, "expected Acme Labs team in share search");
  result.click();
  await settle();
  const invite = dialog.querySelector<HTMLElement>(".permission-invite")!;
  invite.querySelector<HTMLButtonElement>(".menu-button")!.click();
  const labels = [...invite.querySelectorAll('[role="menuitemradio"]')].map((el) => el.textContent?.trim());
  assert.deepEqual(labels, ["Owner", "Can edit", "Can chat"]);
  [...invite.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
    .find((el) => el.textContent?.trim() === "Owner")!
    .click();
  await settle();
  calls = [];
  button(dialog, "Add").click();
  await settle();
  assert.deepEqual(putBody(), {
    access: [
      { scopeId: "personal:tester", role: "owner" },
      { scopeId: "channel:C9", role: "read" },
      { scopeId: "team:acme-labs", role: "owner" },
    ],
  });
  assert.match(dialog.textContent ?? "", /Acme Labs/);
  dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();

  confirmExposure = "Anyone in Acme can join #eng-launch and use your github credential through Ada.";
  button(main, "Add channel").click();
  await settle();
  const chanDialog = document.querySelector<HTMLDialogElement>("dialog.bot-pick")!;
  calls = [];
  chanDialog.querySelector<HTMLButtonElement>(".bot-pick-row")!.click();
  await settle();
  const confirmBox = chanDialog.querySelector(".bot-exposure-confirm");
  assert.ok(confirmBox);
  assert.match(
    confirmBox.textContent ?? "",
    /Anyone in Acme can join #eng-launch and use your github credential through Ada./,
  );
  button(confirmBox, "Add channel").click();
  await settle();
  assert.equal(accessPuts().at(-1)?.body?.confirmPublicCredentialAccess, true);
});
