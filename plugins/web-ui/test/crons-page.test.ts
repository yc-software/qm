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
const requests: string[] = [];
let rejectPatch: string | null = null;
let releaseRuns: (() => void) | null = null;
let holdRuns = false;

const { vite, close } = await browserEnv({
  dom: { url: "http://localhost/crons" },
  fetch: (input, init) => {
    const path = String(input);
    requests.push(`${init?.method ?? "GET"} ${path}`);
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
    if (path === "/api/crons") return Promise.resolve(Response.json({ crons }));
    return Promise.resolve(Response.json({}));
  },
});
after(close);

async function mount(): Promise<{ main: HTMLElement; crons: typeof import("../src/crons.ts") }> {
  document.body.innerHTML = '<div id="app"></div><main></main>';
  const main = document.querySelector("main")!;
  const { appState } = await vite.ssrLoadModule("/src/shell.ts");
  appState.currentView = "crons";
  appState.mainEl = main;
  appState.me = { user: "tester", personalScope: "personal:tester", org: "test" };
  return { main, crons: (await vite.ssrLoadModule("/src/crons.ts")) as typeof import("../src/crons.ts") };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("the index lists daily tasks in clock order, untitled ones by their clipped text", async () => {
  const { main, crons } = await mount();
  await crons.renderCronsPage();
  assert.deepEqual(
    [...main.querySelectorAll(".cron-row")].map((row) => [
      row.querySelector(".cron-row-lead")?.textContent?.trim(),
      row.querySelector(".cron-row-title > span")?.textContent?.trim(),
    ]),
    [
      ["7:00 AM", "(untitled task)"],
      ["8:00 AM", "Gmail digest"],
      ["9:00 AM", "Please summarize the open PRs in qm: list each one with…"],
    ],
  );
  assert.equal(main.querySelector(".cron-group-label")?.textContent?.trim(), "Daily3");
});

test("the schedule picker saves chosen weekdays as a calendar schedule in the task's timezone", async () => {
  const { main, crons } = await mount();
  crons.openCronById("c1");
  await crons.renderCronsPage();
  assert.equal(main.querySelector(".cron-when-main")?.textContent?.trim(), "Every day at 9:00 AM");
  main.querySelector<HTMLButtonElement>(".cron-when-rule .btn")!.click();
  [...main.querySelectorAll<HTMLButtonElement>(".cron-day-shortcuts button")]
    .find((b) => b.textContent?.trim() === "Weekdays")!
    .click();
  main.querySelector<HTMLButtonElement>('.cron-day[aria-label="Friday"]')!.click();
  assert.equal(main.querySelector(".cron-preview strong")?.textContent?.trim(), "Mon, Tue, Wed and Thu at 9:00 AM");
  main.querySelector<HTMLFormElement>(".cron-schedule-form")!.requestSubmit();
  await settle();
  assert.deepEqual(patches.at(-1), { schedule: { cron: "0 9 * * 1,2,3,4", timezone: "America/Los_Angeles" } });
});

test("the schedule picker refuses an empty interval and a one-time date in the past", async () => {
  const { main, crons } = await mount();
  crons.openCronById("c1");
  await crons.renderCronsPage();
  const saved = patches.length;
  const pick = (label: string) =>
    [...main.querySelectorAll<HTMLButtonElement>(".cron-segments button")]
      .find((b) => b.textContent?.trim() === label)!
      .click();
  const type = (selector: string, value: string) => {
    const input = main.querySelector<HTMLInputElement>(selector)!;
    input.value = value;
    input.dispatchEvent(new window.Event(input.type === "number" ? "input" : "change", { bubbles: true }));
  };
  const refused = () => [
    main.querySelector<HTMLButtonElement>('.cron-schedule-form button[type="submit"]')?.disabled,
    main.querySelector(".cron-preview.invalid")?.textContent?.trim(),
  ];
  main.querySelector<HTMLButtonElement>(".cron-when-rule .btn")!.click();
  pick("Repeating");
  type('input[aria-label="How often"]', "");
  assert.deepEqual(refused(), [true, "Enter a whole number of hours."]);
  pick("Once");
  type('input[type="datetime-local"]', "2020-01-01T08:00");
  assert.deepEqual(refused(), [true, "Pick a time that hasn't passed yet."]);
  main.querySelector<HTMLFormElement>(".cron-schedule-form")!.requestSubmit();
  await settle();
  assert.equal(patches.length, saved);
});

test("detail menu, delete dialog Escape/reset, failed notice, unsaved edit, and pausing from the index", async () => {
  const { main, crons } = await mount();
  holdRuns = true;
  crons.openCronById("c1");
  await crons.renderCronsPage();
  assert.ok(main.querySelector(".trigger-more")?.classList.contains("menu-control"));
  main.querySelector<HTMLButtonElement>(".trigger-title-button")!.click();
  main.querySelector<HTMLInputElement>('.trigger-title-form input[name="title"]')!.value = "Unsaved";
  holdRuns = false;
  releaseRuns?.();
  await settle();
  assert.equal(main.querySelector<HTMLInputElement>('.trigger-title-form input[name="title"]')?.value, "Unsaved");
  main.querySelector<HTMLButtonElement>(".trigger-more .menu-button")!.click();
  [...main.querySelectorAll<HTMLButtonElement>(".trigger-more .menu-option")].at(-1)!.click();
  main
    .querySelector<HTMLElement>(".trigger-dialog")!
    .dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(main.querySelector(".trigger-dialog"), null);
  main.querySelector<HTMLButtonElement>(".trigger-more .menu-button")!.click();
  [...main.querySelectorAll<HTMLButtonElement>(".trigger-more .menu-option")].at(-1)!.click();
  crons.resetActiveCron();
  crons.openCronById("c1");
  await crons.renderCronsPage();
  assert.equal(main.querySelector(".trigger-dialog"), null);
  rejectPatch = "schedule.cron must be a 5-field cron expression";
  main.querySelector<HTMLButtonElement>(".cron-when-rule .btn")!.click();
  main.querySelector<HTMLFormElement>(".cron-schedule-form")!.requestSubmit();
  await settle();
  assert.equal(main.querySelector(".action-notice")?.textContent?.trim(), rejectPatch);
  rejectPatch = null;
  await crons.renderCronsPage();
  const posts = requests.length;
  main.querySelector<HTMLButtonElement>(".cron-row .trigger-switch")!.click();
  await settle();
  assert.deepEqual(requests.slice(posts), ["POST /api/crons/c3/disable", "GET /api/crons"]);
  assert.equal(main.querySelector(".cron-detail"), null);
});
