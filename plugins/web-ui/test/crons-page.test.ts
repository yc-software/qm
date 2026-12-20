import assert from "node:assert/strict";
import test, { after } from "node:test";
import { browserEnv } from "./browser-env.ts";

const crons: Array<Record<string, unknown>> = [
  {
    id: "c1",
    ownerScopeId: "personal:tester",
    owner: "tester",
    message: "Please summarize the **open PRs** in qm: list each one with its author and age.",
    schedule: { cron: "0 9 * * *", timezone: "America/Los_Angeles" },
    enabled: true,
    createdAt: 2,
  },
  {
    id: "c2",
    ownerScopeId: "personal:tester",
    owner: "tester",
    title: "Gmail digest",
    message: "check gmail",
    schedule: { cron: "0 8 * * *" },
    enabled: true,
    createdAt: 1,
  },
  {
    id: "c3",
    ownerScopeId: "personal:tester",
    owner: "tester",
    message: "",
    schedule: { cron: "0 7 * * *" },
    enabled: true,
    createdAt: 0,
  },
];

const patches: unknown[] = [];
let rejectPatch: string | null = null;
let releaseRuns: (() => void) | null = null;
let holdRuns = false;
let releaseScopeLabels: (() => void) | null = null;
let holdScopeLabels = false;
let scopeLabelRequests = 0;
let failScopeLabelsOnce = false;
const scopeLabelPaths: string[] = [];

const { vite, close } = await browserEnv({
  dom: { url: "http://localhost/crons" },
  fetch: (input, init) => {
    const path = String(input);
    if (init?.method === "PATCH") {
      patches.push(JSON.parse(String(init.body)));
      if (rejectPatch) return Promise.resolve(Response.json({ error: "bad", message: rejectPatch }, { status: 400 }));
    }
    if (path.includes("/runs") && holdRuns) {
      return new Promise<Response>((resolve) => {
        releaseRuns = () => resolve(Response.json({ runs: [] }));
      });
    }
    if (path === "/api/contexts") return Promise.resolve(Response.json({ contexts: [] }));
    if (path.startsWith("/api/runtime-config")) return Promise.resolve(Response.json(null));
    if (path === "/api/crons") return Promise.resolve(Response.json({ crons }));
    if (path.startsWith("/api/scope-labels")) {
      scopeLabelPaths.push(path);
      if (failScopeLabelsOnce) {
        failScopeLabelsOnce = false;
        return Promise.resolve(Response.json({ error: "boom", message: "boom" }, { status: 500 }));
      }
      if (holdScopeLabels) {
        scopeLabelRequests++;
        return new Promise<Response>((resolve) => {
          releaseScopeLabels = () =>
            resolve(
              Response.json({
                labels: { "personal:oidc:auth0|casey-sub": "personal:oidc:auth0|casey-sub" },
                names: { "personal:oidc:auth0|casey-sub": "Casey Morgan" },
              }),
            );
        });
      }
      return Promise.resolve(
        Response.json({
          labels: { "personal:oidc:auth0|blair-sub": "personal:oidc:auth0|blair-sub" },
          names: { "personal:oidc:auth0|blair-sub": "Blair Reeves" },
        }),
      );
    }
    return Promise.resolve(Response.json({}));
  },
});
after(close);

async function openCronsPage(cronId?: string): Promise<HTMLElement> {
  document.body.innerHTML = '<div id="app"></div><main></main>';
  const main = document.querySelector("main")!;
  const { appState } = await vite.ssrLoadModule("/src/shell.ts");
  const { openCronById, renderCronsPage } = await vite.ssrLoadModule("/src/crons.ts");
  appState.currentView = "crons";
  appState.mainEl = main;
  appState.me = { user: "tester", personalScope: "personal:tester", org: "test" };
  if (cronId) openCronById(cronId);
  await renderCronsPage();
  return main;
}

test("an untitled cron is listed by its clipped task text, a titled one by its title", async () => {
  const main = await openCronsPage();
  assert.deepEqual(
    [...main.querySelectorAll(".cron-title-line")].map((row) => row.textContent?.trim()),
    ["Please summarize the open PRs in qm: list each one with…", "Gmail digest", "(untitled cron)"],
  );
});

test("the schedule picker saves a weekday preset as a calendar schedule in the cron's timezone", async () => {
  const main = await openCronsPage("c1");
  assert.equal(main.querySelector(".cron-when-main")?.textContent?.trim(), "Every day at 9:00 AM");
  main.querySelector<HTMLButtonElement>(".cron-when .btn")!.click();
  [...main.querySelectorAll<HTMLButtonElement>(".cron-segments button")]
    .find((b) => b.textContent?.trim() === "Weekdays")!
    .click();
  main.querySelector<HTMLFormElement>(".cron-schedule-form")!.requestSubmit();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(patches.at(-1), { schedule: { cron: "0 9 * * 1-5", timezone: "America/Los_Angeles" } });
});

test("a one-time cron's schedule card offers Change with QM instead of the calendar picker", async () => {
  crons.push({ ...crons[1], id: "once", schedule: { firstFireAt: Date.UTC(2027, 0, 2, 18) } });
  const main = await openCronsPage("once");
  crons.pop();
  const sent = patches.length;
  const change = main.querySelector<HTMLButtonElement>(".cron-when .btn")!;
  change.click();
  main.querySelector<HTMLFormElement>(".cron-schedule-form")?.requestSubmit();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const chat = location.pathname === "/" && main.textContent?.includes("Gmail digest");
  assert.deepEqual([change.textContent?.trim(), chat, patches.length - sent], ["Change with QM…", true, 0]);
});

test("cron detail menu, delete dialog Escape/reset, failed notice, unsaved edit, and list disable", async () => {
  document.body.innerHTML = '<div id="app"></div><main></main>';
  const main = document.querySelector("main")!;
  const { appState } = await vite.ssrLoadModule("/src/shell.ts");
  const { openCronById, renderCronsPage, resetActiveCron } = await vite.ssrLoadModule("/src/crons.ts");
  appState.currentView = "crons";
  appState.mainEl = main;
  appState.me = { user: "tester", personalScope: "personal:tester", org: "test" };
  holdRuns = true;
  openCronById("c1");
  await renderCronsPage();
  assert.ok(main.querySelector(".cron-more")?.classList.contains("menu-control"));
  main.querySelector<HTMLButtonElement>(".cron-title-button")!.click();
  main.querySelector<HTMLInputElement>('.cron-title-form input[name="title"]')!.value = "Unsaved";
  holdRuns = false;
  releaseRuns?.();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(main.querySelector<HTMLInputElement>('.cron-title-form input[name="title"]')?.value, "Unsaved");
  main.querySelector<HTMLButtonElement>(".cron-more .menu-button")!.click();
  [...main.querySelectorAll<HTMLButtonElement>(".cron-more .menu-option")].at(-1)!.click();
  main
    .querySelector<HTMLElement>(".cron-edit-dialog")!
    .dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(main.querySelector(".cron-edit-dialog"), null);
  main.querySelector<HTMLButtonElement>(".cron-more .menu-button")!.click();
  [...main.querySelectorAll<HTMLButtonElement>(".cron-more .menu-option")].at(-1)!.click();
  resetActiveCron();
  openCronById("c1");
  await renderCronsPage();
  assert.equal(main.querySelector(".cron-edit-dialog"), null);
  rejectPatch = "schedule.cron must be a 5-field cron expression";
  main.querySelector<HTMLButtonElement>(".cron-when .btn")!.click();
  main.querySelector<HTMLFormElement>(".cron-schedule-form")!.requestSubmit();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(main.querySelector(".action-notice")?.textContent?.trim(), rejectPatch);
  rejectPatch = null;
  await renderCronsPage();
  main.querySelector<HTMLButtonElement>('.cron-row-actions button[aria-label="Disable cron"]')!.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(main.querySelector(".cron-detail"), null);
});

test("linked copy owned by an OIDC recipient renders their resolved display name", async () => {
  crons.push({
    id: "c4",
    ownerScopeId: "personal:tester",
    owner: "tester",
    title: "Copied cron",
    message: "daily digest",
    schedule: { cron: "0 10 * * *" },
    enabled: true,
    createdAt: 3,
    copies: [{ id: "c4-copy", owner: "oidc:auth0|blair-sub", status: "paused", deliversTo: "principal" }],
  });
  try {
    document.body.innerHTML = '<div id="app"></div><main></main>';
    const main = document.querySelector("main")!;
    const { appState } = await vite.ssrLoadModule("/src/shell.ts");
    const { openCronById, renderCronsPage, resetActiveCron } = await vite.ssrLoadModule("/src/crons.ts");
    appState.currentView = "crons";
    appState.mainEl = main;
    appState.me = { user: "tester", personalScope: "personal:tester", org: "test" };
    resetActiveCron();
    openCronById("c4");
    await renderCronsPage();
    await new Promise((r) => setTimeout(r, 20));
    const names = [...main.querySelectorAll(".cron-delivery-who")].map((el) => el.textContent?.trim());
    assert.deepEqual(names, ["You", "Blair Reeves"]);

    const sharedA = {
      id: "c5a",
      ownerScopeId: "personal:tester",
      owner: "tester",
      title: "Copy A",
      message: "a",
      schedule: { cron: "0 11 * * *" },
      enabled: false,
      createdAt: 4,
      sharedFrom: "src-a",
      sharedBy: "oidc:auth0|casey-sub",
    };
    const sharedB = { ...sharedA, id: "c5b", title: "Copy B", sharedFrom: "src-b" };
    crons.push(sharedA, sharedB);
    holdScopeLabels = true;
    scopeLabelRequests = 0;
    try {
      resetActiveCron();
      openCronById("c5a");
      await renderCronsPage();
      openCronById("c5b");
      await renderCronsPage();
      assert.equal(scopeLabelRequests, 1);
      releaseScopeLabels?.();
      await new Promise((r) => setTimeout(r, 20));
      assert.match(main.querySelector(".cron-banner")?.textContent ?? "", /Casey Morgan/);
    } finally {
      holdScopeLabels = false;
      releaseScopeLabels = null;
      crons.splice(crons.indexOf(sharedA), 2);
    }
  } finally {
    crons.pop();
  }
  const sl = await vite.ssrLoadModule("/src/scope-labels.ts");
  sl.resetScopeLabels();
  const botOnlyUuid = "personal:12345678-1234-4234-8234-1234567890ab";
  sl.rememberScopeLabels(undefined, { [botOnlyUuid]: "Dana Mercer" });
  scopeLabelPaths.length = 0;
  failScopeLabelsOnce = true;
  assert.equal(await sl.loadScopeLabels([botOnlyUuid]), false);
  assert.equal(await sl.loadScopeLabels([botOnlyUuid]), true);
  assert.equal(scopeLabelPaths.length, 2);

  sl.resetScopeLabels();
  holdScopeLabels = true;
  const inflight = sl.loadScopeLabels(["channel:C_RESET"]);
  sl.resetScopeLabels();
  holdScopeLabels = false;
  (releaseScopeLabels as (() => void) | null)?.();
  assert.equal(await inflight, false);
  assert.equal(sl.scopeName("channel:C_RESET"), null);
});

test("the Crons page suggests things to schedule, under the list and when there is none, but not while searching", async () => {
  const main = await openCronsPage();
  assert.ok(main.querySelector(".cron-title-line"));
  assert.ok(main.querySelector(".starter"));
  const search = main.querySelector<HTMLInputElement>(".list-search input")!;
  search.value = "gmail";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  assert.equal(main.querySelector(".starter"), null);
  search.value = "";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  const kept = crons.splice(0);
  try {
    const empty = await openCronsPage();
    assert.ok(empty.querySelector(".starter"));
    assert.match(empty.textContent ?? "", /No crons yet/);

    const { contextsState } = await vite.ssrLoadModule("/src/contexts.ts");
    contextsState.selected = "channel:C1";
    const scoped = await openCronsPage();
    assert.equal(scoped.querySelector(".starter"), null);
    assert.match(scoped.textContent ?? "", /No crons in this context/);
  } finally {
    crons.push(...kept);
  }
});
