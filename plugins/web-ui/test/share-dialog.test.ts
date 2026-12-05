import assert from "node:assert/strict";
import test, { after } from "node:test";
import { browserEnv } from "./browser-env.ts";

const owner = "personal:tester@acme.com";
let grantees = [{ scope: "personal:bo@acme.com", permission: "write" }];
let posts: unknown[] = [];
let serverOwner = owner;
const view = () => ({
  owner: serverOwner,
  offers: { org: true, manage: true, email: true, public: true },
  grantees,
  labels: {},
  people: { "personal:bo@acme.com": { name: "Bo Person" }, "personal:ann@acme.com": { name: "Ann Owner" } },
  public: false,
  externalSharing: true,
  url: "https://tracker.apps.example",
});
const json = (body: unknown) => Promise.resolve(Response.json(body));

const { vite, dom, close } = await browserEnv({
  fetch: async (input, init) => {
    const path = String(input);
    if (path.startsWith("/api/directory/resolve"))
      return json({
        matches: [
          { principalId: "cy@acme.com", scopeId: "personal:cy@acme.com", displayName: "Cy Young", type: "internal" },
        ],
      });
    if (path === "/api/contexts") return json({ contexts: [] });
    if (init?.method !== "POST") return json(view());
    const body = JSON.parse(String(init.body)) as { scope?: string; access?: string };
    posts.push(body);
    if (body.scope) grantees = [...grantees, { scope: body.scope, permission: "read" }];
    return json({ ...view(), target: { scope: body.scope } });
  },
});
dom.window.HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
  this.setAttribute("open", "");
};
dom.window.HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
  this.removeAttribute("open");
};
after(close);

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const names = (dialog: Element) =>
  [...dialog.querySelectorAll(".share-row .permission-person-label")].map((label) =>
    label.textContent!.replace(label.querySelector("small")?.textContent ?? "", "").trim(),
  );

test("the share dialog names people from the directory and adds a search result in one step", async () => {
  const { appState } = await vite.ssrLoadModule("/src/shell-state.ts");
  const { openShare } = await vite.ssrLoadModule("/src/share-dialog.ts");
  appState.me = { user: "tester@acme.com", personalScope: owner, org: "acme", displayName: "Tess Ter" };
  await openShare({ type: "deploy", id: "tracker", title: "Tracker", owner });
  const dialog = document.querySelector("dialog.share-dialog")!;
  assert.deepEqual(names(dialog), ["You", "Bo Person"]);

  const input = dialog.querySelector<HTMLInputElement>("#app-people-query")!;
  input.value = "cy";
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await settle();
  assert.deepEqual(posts, [{ scope: "personal:cy@acme.com", access: "view" }]);
  assert.deepEqual(names(dialog), ["You", "Cy Young", "Bo Person"]);
  assert.equal(input.value, "");

  posts = [];
  [...dialog.querySelectorAll<HTMLButtonElement>(".share-general .menu-option")]
    .find((option) => option.textContent!.includes("Public"))!
    .click();
  await settle();
  assert.deepEqual(posts, [{ public: true }]);
});

test("the owner row shows the owner the server reports, not the person sharing", async () => {
  const { openShare } = await vite.ssrLoadModule("/src/share-dialog.ts");
  serverOwner = "personal:ann@acme.com";
  grantees = grantees.slice(0, 1);
  await openShare({ type: "deploy", id: "tracker", title: "Tracker", owner });
  const dialog = [...document.querySelectorAll("dialog.share-dialog")].at(-1)!;
  assert.deepEqual(names(dialog), ["Ann Owner", "Bo Person"]);
});
