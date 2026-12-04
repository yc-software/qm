import assert from "node:assert/strict";
import test, { after } from "node:test";
import { browserEnv } from "./browser-env.ts";

const crons = [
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
const enables: Array<{ path: string; body: unknown }> = [];
let cronPayload: { crons: unknown[]; visible?: unknown[] } = { crons };
let enableReply: (() => Response) | null = null;
let rejectPatch: string | null = null;
let releaseRuns: (() => void) | null = null;
let holdRuns = false;

const { vite, close } = await browserEnv({
  dom: { url: "http://localhost/crons" },
  fetch: (input, init) => {
    const path = String(input);
    if (init?.method === "PATCH") {
      patches.push(JSON.parse(String(init.body)));
      if (rejectPatch) return Promise.resolve(Response.json({ error: "bad", message: rejectPatch }, { status: 400 }));
    }
    if (init?.method === "POST" && path.endsWith("/enable")) {
      enables.push({ path, body: init.body ? JSON.parse(String(init.body)) : null });
      if (enableReply) return Promise.resolve(enableReply());
    }
    if (path.includes("/runs") && holdRuns) {
      return new Promise<Response>((resolve) => {
        releaseRuns = () => resolve(Response.json({ runs: [] }));
      });
    }
    if (path === "/api/contexts") return Promise.resolve(Response.json({ contexts: [] }));
    if (path === "/api/crons") return Promise.resolve(Response.json(cronPayload));
    return Promise.resolve(Response.json({}));
  },
});
after(close);

test("an untitled cron is listed by its clipped task text, a titled one by its title", async () => {
  document.body.innerHTML = '<div id="app"></div><main></main>';
  const main = document.querySelector("main")!;
  const { appState } = await vite.ssrLoadModule("/src/shell.ts");
  const { renderCronsPage } = await vite.ssrLoadModule("/src/crons.ts");
  appState.currentView = "crons";
  appState.mainEl = main;
  appState.me = { user: "tester", personalScope: "personal:tester", org: "test" };
  await renderCronsPage();
  assert.deepEqual(
    [...main.querySelectorAll(".cron-title-line")].map((row) => row.textContent?.trim()),
    ["Please summarize the open PRs in qm: list each one with…", "Gmail digest", "(untitled cron)"],
  );
});

test("the schedule picker saves a weekday preset as a calendar schedule in the cron's timezone", async () => {
  document.body.innerHTML = '<div id="app"></div><main></main>';
  const main = document.querySelector("main")!;
  const { appState } = await vite.ssrLoadModule("/src/shell.ts");
  const { openCronById, renderCronsPage } = await vite.ssrLoadModule("/src/crons.ts");
  appState.currentView = "crons";
  appState.mainEl = main;
  appState.me = { user: "tester", personalScope: "personal:tester", org: "test" };
  openCronById("c1");
  await renderCronsPage();
  assert.equal(main.querySelector(".cron-when-main")?.textContent?.trim(), "Every day at 9:00 AM");
  main.querySelector<HTMLButtonElement>(".cron-when .btn")!.click();
  [...main.querySelectorAll<HTMLButtonElement>(".cron-segments button")]
    .find((b) => b.textContent?.trim() === "Weekdays")!
    .click();
  main.querySelector<HTMLFormElement>(".cron-schedule-form")!.requestSubmit();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(patches.at(-1), { schedule: { cron: "0 9 * * 1-5", timezone: "America/Los_Angeles" } });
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

test("shared copy consent shows provenance and settings, sends reviewedRevision, and never auto-retries on 412", async () => {
  const revA = "a".repeat(64);
  const revB = "b".repeat(64);
  const copyBase = {
    id: "shared-1",
    ownerScopeId: "personal:tester",
    owner: "tester",
    createdBy: "tester",
    title: "Shared digest",
    action: "Summarize v1",
    schedule: { everyMs: 3_600_000, firstFireAt: 1_800_000_000_000 },
    runtime: { modelId: "gpt-test", effortLevel: "high", fastMode: true },
    destination: { type: "principal", target: "tester", unfurlLinks: false },
    enabled: false,
    createdAt: 10,
    sharedFrom: "src-1",
    sharedBy: "alice",
    sharedOrigin: { ownerScopeId: "persona:p-helper", personaId: "p-helper" },
    reviewRevision: revA,
    canAccept: true,
  };
  const otherCopy = {
    ...copyBase,
    id: "shared-other",
    owner: "other",
    createdBy: "other",
    permission: "manage",
    canAccept: false,
  };
  cronPayload = { crons: [copyBase, { ...copyBase, id: "shared-held", canAccept: false }], visible: [otherCopy] };
  enables.length = 0;
  try {
    document.body.innerHTML = '<div id="app"></div><main></main>';
    const main = document.querySelector("main")!;
    const { appState } = await vite.ssrLoadModule("/src/shell.ts");
    const { openCronById, renderCronsPage, resetActiveCron } = await vite.ssrLoadModule("/src/crons.ts");
    appState.currentView = "crons";
    appState.mainEl = main;
    appState.me = { user: "tester", personalScope: "personal:tester", org: "test" };
    resetActiveCron();
    await renderCronsPage();
    if (!main.querySelector('.cron-row-actions button[aria-label="Review cron to enable"]'))
      main.querySelector<HTMLButtonElement>(".cron-disabled-toggle")!.click();
    assert.equal(main.querySelectorAll(".cron-row-actions").length, 2);
    assert.equal(main.querySelectorAll('.cron-row-actions button[aria-label="Review cron to enable"]').length, 1);
    main.querySelector<HTMLButtonElement>('.cron-row-actions button[aria-label="Review cron to enable"]')!.click();
    assert.equal(enables.length, 0);
    const detailText = main.textContent ?? "";
    assert.match(detailText, /Uses bot.*p-helper/);
    assert.match(detailText, /Origin\s*Bot/);
    assert.match(detailText, /owner can change/);
    assert.match(detailText, /gpt-test.*effort high.*fast mode on/);
    assert.match(detailText, /link previews off/);

    let calls = 0;
    enableReply = () => {
      calls++;
      if (calls === 1) {
        cronPayload = { crons: [{ ...copyBase, action: "Summarize v2", reviewRevision: revB }], visible: [otherCopy] };
        return Response.json(
          { error: "review_changed", message: "The cron changed. Review its current settings before trying again." },
          { status: 412 },
        );
      }
      cronPayload = {
        crons: [{ ...copyBase, action: "Summarize v2", enabled: true, reviewRevision: revB }],
        visible: [otherCopy],
      };
      return Response.json({ cron: cronPayload.crons[0] });
    };
    main.querySelector<HTMLButtonElement>(".cron-banner-actions .btn.primary")!.click();
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(enables, [{ path: "/api/crons/shared-1/enable", body: { reviewedRevision: revA } }]);
    assert.match(main.querySelector(".action-notice")?.textContent ?? "", /cron changed/i);
    assert.match(main.textContent ?? "", /Summarize v2/);

    main.querySelector<HTMLButtonElement>(".cron-banner-actions .btn.primary")!.click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(enables.length, 2);
    assert.deepEqual(enables[1], { path: "/api/crons/shared-1/enable", body: { reviewedRevision: revB } });

    resetActiveCron();
    openCronById("shared-other");
    await renderCronsPage();
    assert.equal(main.querySelector(".cron-banner-actions .btn.primary"), null);
    assert.equal(main.querySelector(".cron-switch"), null);
    assert.match(main.textContent ?? "", /Only Other can turn on this copy/);
  } finally {
    cronPayload = { crons };
    enableReply = null;
  }
});
