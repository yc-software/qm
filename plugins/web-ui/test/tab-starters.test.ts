import assert from "node:assert/strict";
import test, { after } from "node:test";
import { browserEnv } from "./browser-env.ts";

let facts: unknown[] = [];
let skills: unknown[] = [];

const { vite, close } = await browserEnv({
  dom: { url: "http://localhost/memory" },
  fetch: (input) => {
    const path = String(input);
    if (path === "/api/memory") return Promise.resolve(Response.json({ facts }));
    if (path.startsWith("/api/skills")) return Promise.resolve(Response.json({ skills }));
    if (path === "/api/contexts") return Promise.resolve(Response.json({ contexts: [] }));
    if (path.startsWith("/api/runtime-config")) return Promise.resolve(Response.json(null));
    return Promise.resolve(Response.json({}));
  },
});
after(close);

async function open(view: string, module: string, render: string, welcome?: unknown): Promise<HTMLElement> {
  document.body.innerHTML = '<div id="app"></div><main></main>';
  const main = document.querySelector("main")!;
  const { appState } = await vite.ssrLoadModule("/src/shell.ts");
  appState.currentView = view;
  appState.mainEl = main;
  appState.me = { user: "tester", personalScope: "personal:tester", org: "test", welcome };
  await (await vite.ssrLoadModule(module))[render]();
  return main;
}

const starters = (main: HTMLElement) => main.querySelectorAll<HTMLButtonElement>(".starter");

test("an empty Memory page offers ways to start and drafts the chosen one; remembered facts replace them", async () => {
  const MEMORY_IDEAS = (await vite.ssrLoadModule("/src/tab-starters.ts")).ideasFor("memory");
  const main = await open("memory", "/src/memory.ts", "renderMemory");
  assert.equal(starters(main).length, MEMORY_IDEAS.length);
  starters(main)[0]!.click();
  const { storedDraft, newChatDraftKey } = await vite.ssrLoadModule("/src/drafts.ts");
  assert.equal(storedDraft(newChatDraftKey("tester")), MEMORY_IDEAS[0].prompt);

  facts = [{ id: "f1", text: "Ships on Fridays", createdAt: 1 }];
  const filled = await open("memory", "/src/memory.ts", "renderMemory");
  assert.equal(starters(filled).length, 0);
  assert.match(filled.textContent ?? "", /Ships on Fridays/);
});

test("an organization's own starters take the place of the built-in ones on that tab", async () => {
  const own = {
    icon: "⚓",
    title: "Harbor pilots",
    detail: "What we know about each pilot.",
    prompt: "Recall the pilots.",
  };
  const welcome = { activities: [], apps: {}, tabs: { memory: [own] } };
  facts = [];
  const main = await open("memory", "/src/memory.ts", "renderMemory", welcome);
  assert.deepEqual(
    [...starters(main)].map((card) => card.querySelector(".starter-title")?.textContent),
    [own.title],
  );
  starters(main)[0]!.click();
  const { storedDraft, newChatDraftKey } = await vite.ssrLoadModule("/src/drafts.ts");
  assert.equal(storedDraft(newChatDraftKey("tester")), own.prompt);
  assert.ok(starters(await open("skills", "/src/skills.ts", "renderSkills", welcome)).length > 1);
});

test("Skills suggests teaching one until the person has a skill of their own", async () => {
  const builtin = { id: "s1", name: "coding", description: "Write code", scope: "org", scopeId: "org:test" };
  skills = [builtin];
  const fresh = await open("skills", "/src/skills.ts", "renderSkills");
  assert.ok(starters(fresh).length > 0);
  assert.match(fresh.textContent ?? "", /coding/);

  skills = [builtin, { id: "s2", name: "triage", description: "Mine", scope: "personal", scopeId: "personal:tester" }];
  assert.equal(starters(await open("skills", "/src/skills.ts", "renderSkills")).length, 0);

  skills = [];
  const none = await open("skills", "/src/skills.ts", "renderSkills");
  assert.ok(starters(none).length > 0);
  assert.match(none.textContent ?? "", /No skills yet/);
});
