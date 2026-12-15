import assert from "node:assert/strict";
import test from "node:test";
import { mountPage, type Route } from "./fixture.ts";

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const withResolvers = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
type Page = Awaited<ReturnType<typeof mountPage>>;
const visit = async (admin: Page, url: string) => {
  admin.window.history.pushState(null, "", url);
  await admin.mount();
  await admin.settle();
};
const type = (admin: Page, selector: string, value: string, event = "input") => {
  const input = admin.document.querySelector<HTMLInputElement>(selector)!;
  input.value = value;
  input.dispatchEvent(new admin.window.Event(event, { bubbles: true }));
};
const click = (admin: Page, selector: string) => admin.document.querySelector<HTMLButtonElement>(selector)!.click();

test("a refreshed model catalog only reaches the view that asked for it", async () => {
  for (const stale of [false, true]) {
    const refresh = withResolvers<unknown>();
    let reads = 0;
    const admin = await mountPage("/settings/models", {
      "/scopes/org:acme": ({ url }) =>
        url.searchParams.get("catalog") === "refresh"
          ? refresh.promise
          : {
              modelCatalogRefreshing: reads++ === 0,
              baseModelOptions: [{ id: "configured", name: "Configured" }],
              webuiModels: [],
            },
      "/custom-providers": { providers: [] },
    });
    await admin.settle();
    if (stale) await visit(admin, "/settings/models?again=1");
    refresh.resolve({
      baseModelOptions: [{ id: "new", name: "New model" }],
    });
    await admin.settle();
    const offered = [...admin.document.querySelectorAll<HTMLOptionElement>("#webui-models-options option")].map(
      (option) => option.value,
    );
    assert.equal(offered.includes("new"), !stale, stale ? "stale" : "current");
    assert.ok(offered.includes("configured"));
    admin.close();
  }
});

test("enabled models and custom providers save their payloads", async () => {
  const saves: [string, string, unknown][] = [];
  const record: Route = ({ method, path, body }) => {
    saves.push([method, decodeURIComponent(path), body]);
    return { ok: true };
  };
  const admin = await mountPage("/settings/models", {
    "/scopes/org:acme": { baseModelOptions: [{ id: "a", name: "Alpha" }, { id: "b" }], webuiModels: ["a"] },
    "/custom-providers": { providers: [] },
    "PUT /scopes/org:acme/webui-models": record,
    "PUT /custom-providers/gw": record,
  });
  await admin.settle();
  type(admin, "#webui-models-add", "b");
  click(admin, "#webui-models-add-button");
  admin.document
    .querySelector('[data-model-row="b"] .model-grip')!
    .dispatchEvent(new admin.window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
  click(admin, '[data-save="webui-models"]');
  await admin.settle();
  click(admin, "#add-custom-provider");
  assert.equal(admin.document.querySelector<HTMLDialogElement>("#custom-provider-dialog")!.open, true);
  type(admin, "#custom-provider-id", "gw");
  type(admin, "#custom-provider-name", "Gateway");
  type(admin, "#custom-provider-url", "https://gw.example/v1");
  type(admin, "#custom-provider-models", "m1 | Model one | 1000");
  click(admin, "#custom-provider-save");
  await admin.settle();
  assert.deepEqual(plain(saves), [
    ["PUT", "/scopes/org:acme/webui-models", { ids: ["b", "a"] }],
    [
      "PUT",
      "/custom-providers/gw",
      {
        name: "Gateway",
        protocol: "openai",
        baseUrl: "https://gw.example/v1",
        models: [{ id: "m1", name: "Model one", contextWindow: 1000 }],
      },
    ],
  ]);
  assert.equal(admin.document.querySelector<HTMLDialogElement>("#custom-provider-dialog")!.open, false);
  assert.ok(admin.requests.filter((r) => r.path === "/custom-providers").length >= 2);
  admin.close();
});

test("saving branding merges the saved theme and reloads only when no other draft is open", async () => {
  for (const otherDraft of [false, true]) {
    const saves: any[] = [];
    const admin = await mountPage("/settings/customize", {
      "/scopes/org:acme": {
        branding: { selfLabel: "Saved name", accent: "#111111", iconUrl: "https://example.com/icon.png" },
        soul: "Original SOUL",
      },
      "PUT /scopes/org:acme/branding": ({ body }) => {
        saves.push(body);
        return { ok: true };
      },
    });
    await admin.settle();
    type(admin, "#branding-accent", "#123456");
    if (otherDraft) type(admin, "#card-soul textarea", "Unsaved SOUL");
    click(admin, '[data-save="branding"]');
    await admin.settle();
    assert.equal(saves.length, 1);
    assert.equal(saves[0].selfLabel, "Saved name");
    assert.equal(saves[0].accent, "#123456");
    assert.equal(saves[0].iconUrl, "https://example.com/icon.png");
    assert.equal(admin.document.querySelector<HTMLButtonElement>('[data-save="branding"]')!.disabled, true);
    assert.equal(
      admin.document.querySelector<HTMLTextAreaElement>("#card-soul textarea")!.value,
      otherDraft ? "Unsaved SOUL" : "Original SOUL",
    );
    assert.equal(
      admin.jsdomErrors.some((message) => /navigation/i.test(message)),
      !otherDraft,
      otherDraft ? "kept the SOUL draft" : "reloaded",
    );
    admin.close();
  }
});

test("a SOUL conflict loads the latest revision and keeps the draft", async () => {
  let version = 3;
  const admin = await mountPage("/settings/customize", {
    "/scopes/org:acme": () => ({ soul: "Server v" + version, soulVersion: version }),
    "PUT /scopes/org:acme/soul": ({ body }) => {
      assert.equal(body.expectedVersion, 3);
      version = 4;
      return { status: 409, body: { message: "conflict" } };
    },
  });
  await admin.settle();
  click(admin, "#soul-edit");
  type(admin, "#soul", "My draft");
  click(admin, '[data-save="soul"]');
  await admin.settle();
  assert.equal(admin.document.querySelector<HTMLTextAreaElement>("#soul")!.value, "My draft");
  assert.equal(admin.document.getElementById("soul-ver")!.textContent, "Saved version 4");
  assert.equal(
    admin.document.getElementById("st-soul")!.textContent,
    "SOUL changed; latest revision loaded and your draft was preserved.",
  );
  admin.close();
});

test("the app handle saves only a well-formed handle and shows the server's refusal", async () => {
  const saves: unknown[] = [];
  const admin = await mountPage("/settings/customize", {
    "/scopes/org:acme": { appHandle: "nitroduck" },
    "PUT /scopes/org:acme/app-handle": ({ body }) => {
      saves.push(plain(body));
      return body.handle === "taken1"
        ? { status: 409, body: { message: "another workspace already uses that handle" } }
        : { ok: true };
    },
  });
  await admin.settle();
  assert.equal(admin.document.querySelector<HTMLInputElement>("#app-handle")!.value, "nitroduck");
  type(admin, "#app-handle", "nitro-duck-");
  click(admin, '[data-save="app-handle"]');
  await admin.settle();
  assert.equal(
    admin.document.getElementById("st-app-handle")!.textContent,
    "Use 2–61 lowercase letters, digits or hyphens, not starting or ending with a hyphen.",
  );
  assert.deepEqual(saves, []);
  type(admin, "#app-handle", "taken1");
  click(admin, '[data-save="app-handle"]');
  await admin.settle();
  assert.equal(
    admin.document.getElementById("st-app-handle")!.textContent,
    "another workspace already uses that handle",
  );
  type(admin, "#app-handle", " nitro-duck2 ");
  click(admin, '[data-save="app-handle"]');
  await admin.settle();
  assert.deepEqual(saves, [{ handle: "taken1" }, { handle: "nitro-duck2" }]);
  admin.close();
});

test("feature flags search people by name, enable on pick and list who has it", async () => {
  const saves: unknown[] = [];
  const admin = await mountPage("/settings/customize", {
    "/scopes/org:acme": {
      featureFlags: [
        { featureName: "alpha", label: "Alpha", teamTarget: "members", enabledScopes: ["personal:bo"] },
        { featureName: "solo", label: "Solo", personalOnly: true, enabledScopes: [] },
      ],
    },
    "/users": ({ url }) =>
      url.searchParams.get("view") === "team-picker"
        ? { status: 503, body: { message: "Team lookup unavailable" } }
        : {
            users: [
              { scopeId: "personal:ann", label: "Ann" },
              { scopeId: "personal:bo", label: "Bo" },
              ...Array.from({ length: 10 }, (_, i) => ({
                scopeId: `personal:pat${i}`,
                principalId: `pat${i}@example.test`,
                label: "Pat",
              })),
            ],
          },
    "/api/scope-labels": { labels: { "personal:bo": "personal:bo" }, names: { "personal:bo": "Bo" } },
    "/scopes": {
      scopes: [
        { scopeId: "channel:c1", label: "#annex" },
        { scopeId: "persona:ops", label: "Ops bot" },
      ],
    },
    "PUT /scopes/org:acme/feature-flags": ({ body }) => (saves.push(body), { ok: true }),
  });
  await admin.settle();
  const names = (selector: string) => [...admin.document.querySelectorAll(selector)].map((n) => n.textContent?.trim());
  const card = "#card-feature-flags";
  assert.deepEqual(names("#feature-flag-list .scope-chip"), ["Bo"]);
  assert.equal(
    admin.requests.some(({ path }) => path === "/scopes" || path === "/users"),
    false,
  );
  type(admin, "#feature-flag-search", "ops");
  await admin.settle();
  assert.deepEqual(names(card + " .project-member-name"), ["Ops bot"]);
  type(admin, "#feature-flag-search", "AN");
  assert.deepEqual(names(card + " .project-member-name"), ["Ann", "#annex"]);
  assert.deepEqual(names(card + ' [role="alert"]'), ["Team lookup unavailable"]);
  type(admin, "#feature-flag-name", "solo", "change");
  assert.deepEqual(names(card + ' [role="alert"]'), []);
  type(admin, "#feature-flag-search", "an");
  assert.deepEqual(names(card + " .project-member-name"), ["Ann"]);
  type(admin, "#feature-flag-search", "org-wide");
  assert.deepEqual(names(card + " .project-member-name"), ["org-wide"]);
  type(admin, "#feature-flag-search", "pat");
  assert.equal(names(card + " .project-member-result").length, 10);
  type(admin, "#feature-flag-name", "alpha", "change");
  type(admin, "#feature-flag-search", "annex");
  click(admin, card + " .project-member-result");
  await admin.settle();
  click(admin, '#feature-flag-list [aria-label="Disable for Bo"]');
  await admin.settle();
  assert.deepEqual(plain(saves), [
    { featureName: "alpha", scopeId: "channel:c1", on: true },
    { featureName: "alpha", scopeId: "personal:bo", on: false },
  ]);
  assert.deepEqual(names("#feature-flag-list .scope-chip"), ["#annex"]);
  admin.close();
});

test("an org owner sees no feature flags card", async () => {
  const owner = await mountPage(
    "/settings/customize",
    { "/scopes/org:acme": { featureFlags: [{ featureName: "solo", label: "Solo", enabledScopes: [] }] } },
    { fullAdmin: false },
  );
  await owner.settle();
  assert.equal(owner.document.querySelector("#card-feature-flags")?.classList.contains("hidden"), true);
  owner.close();
});

test("an org admin can target a roster member or an eligible team", async () => {
  const saves: unknown[] = [];
  const admin = await mountPage(
    "/settings/customize",
    {
      "/scopes/org:acme": {
        featureFlags: [
          { featureName: "solo", label: "Solo", personalOnly: true },
          { featureName: "pilot", label: "Pilot", personalOnly: true, teamTarget: "members" },
          { featureName: "team_scopes", label: "Team scopes", orgOnly: true },
        ],
      },
      "/users": ({ url }) =>
        url.searchParams.get("view") === "picker"
          ? { users: [{ scopeId: "personal:u1", principalId: "ann@example.com", label: "Ann" }] }
          : { teams: [{ scopeId: "team:design", label: "Design team" }] },
      "PUT /scopes/org:acme/feature-flags": ({ body }) => (saves.push(body), { ok: true }),
    },
    { fullAdmin: true },
  );
  await admin.settle();
  assert.equal(
    admin.requests.some(({ path }) => path === "/scopes" || path === "/users"),
    false,
  );
  type(admin, "#feature-flag-search", "example.com");
  await admin.settle();
  assert.equal(
    admin.requests.some(({ path, url }) => path === "/scopes" || url.searchParams.get("view") === "team-picker"),
    false,
  );
  assert.equal(admin.document.querySelectorAll("#card-feature-flags .project-member-result").length, 1);
  click(admin, "#card-feature-flags .project-member-result");
  await admin.settle();
  assert.deepEqual(plain(saves), [{ featureName: "solo", scopeId: "personal:u1", on: true }]);
  assert.equal(admin.document.querySelector("#feature-flag-list .scope-chip span")?.textContent, "Ann");
  type(admin, "#feature-flag-search", "Design team");
  assert.equal(admin.document.querySelector("#card-feature-flags .project-member-result"), null);
  type(admin, "#feature-flag-name", "pilot", "change");
  type(admin, "#feature-flag-search", "Design team");
  await admin.settle();
  click(admin, "#card-feature-flags .project-member-result");
  await admin.settle();
  assert.deepEqual(plain(saves).at(-1), { featureName: "pilot", scopeId: "team:design", on: true });
  type(admin, "#feature-flag-name", "team_scopes", "change");
  assert.equal(admin.document.querySelector("#feature-flag-search"), null);
  click(admin, "#card-feature-flags .feature-flag-editor > button");
  await admin.settle();
  assert.deepEqual(plain(saves).at(-1), { featureName: "team_scopes", scopeId: "org:acme", on: true });
  type(admin, "#feature-flag-name", "pilot", "change");
  type(admin, "#feature-flag-search", "Design team");
  await admin.settle();
  assert.equal(admin.requests.filter(({ url }) => url.searchParams.get("view") === "team-picker").length, 2);
  admin.close();
});

test("credentials show loading, then a visible retry when the read fails", async () => {
  const read = withResolvers<unknown>();
  const admin = await mountPage("/settings/credentials", {
    "/scopes/org:acme": () => read.promise,
    "/keychain": { users: 2, standing: 1 },
  });
  await admin.settle();
  assert.equal(admin.document.querySelector("#sc-list [role=status]")!.textContent, "Loading credentials…");
  assert.equal(admin.document.querySelector<HTMLButtonElement>("#sc-add")!.disabled, true);
  assert.equal(admin.document.getElementById("keychain-user-count")!.textContent, "2");
  read.resolve({ status: 500, body: { message: "boom" } });
  await admin.settle();
  assert.match(admin.document.getElementById("sc-list")!.textContent!, /Could not load credentials\./);
  const reads = admin.requests.filter((r) => r.path === "/scopes/org%3Aacme").length;
  click(admin, "#sc-list button");
  await admin.settle();
  assert.equal(admin.requests.filter((r) => r.path === "/scopes/org%3Aacme").length, reads + 1);
  admin.close();
});

test("credential usage fills in when it arrives, survives failure, and ignores replies for a view left behind", async () => {
  for (const outcome of ["current", "failed", "view"] as const) {
    const usage = withResolvers<unknown>();
    const admin = await mountPage("/settings/credentials", {
      "/scopes/org:acme": {
        serviceCredentials: [{ slug: "example", name: "Example", host: "example.com", grantees: ["org:acme"] }],
      },
      "/scopes/org:acme/credential-usage": () => usage.promise,
      "/keychain": {},
      "/custom-providers": { providers: [] },
    });
    await admin.settle();
    const list = () => admin.document.getElementById("sc-list")?.textContent ?? "";
    assert.doesNotMatch(list(), /\buses?\b|Usage unavailable/);
    if (outcome === "view") await visit(admin, "/settings/models");
    usage.resolve(
      outcome === "failed"
        ? { status: 500, body: {} }
        : { summaries: [{ slug: "example", usageCount: 7, usageSince: Date.UTC(2026, 10, 12, 12) }] },
    );
    await admin.settle();
    if (outcome === "current") {
      assert.match(list(), /7 uses since Nov 12/);
      const links = [...admin.document.querySelectorAll<HTMLAnchorElement>("#app-view a.viewlink")].map(
        (a) => a.textContent,
      );
      assert.deepEqual(links, ["View usage ›", "View users ›"]);
    }
    if (outcome === "failed") assert.match(list(), /Usage unavailable/);
    if (outcome === "view") assert.equal(list(), "");
    admin.close();
  }
});

test("credentials save from the dialog and delete after review", async () => {
  const saves: unknown[] = [];
  let rows: unknown[] = [];
  const admin = await mountPage("/settings/credentials", {
    "/scopes/org:acme": () => ({
      serviceCredentials: rows,
      directoryMembers: [{ principalId: "ann", displayName: "Ann" }],
    }),
    "/scopes/org:acme/credential-usage": { summaries: [] },
    "/keychain": {},
    "PUT /scopes/org:acme/service-credentials": ({ body }) => {
      saves.push(body);
      rows = body.delete ? [] : [{ ...body, hasSecret: true, updatedAt: 5 }];
      return { ok: true };
    },
  });
  await admin.settle();
  click(admin, "#sc-add");
  const dialog = admin.document.querySelector<HTMLDialogElement>("#sc-dialog")!;
  assert.equal(dialog.open, true);
  type(admin, "#sc-slug", "svc");
  type(admin, "#sc-name", "Service");
  type(admin, "#sc-host", "api.example.com");
  type(admin, "#sc-secret", "s3cret");
  click(admin, "#sc-save");
  await admin.settle();
  assert.equal(dialog.open, false);
  assert.match(admin.document.getElementById("sc-list")!.textContent!, /Service/);
  click(admin, '#sc-list [aria-label="Edit Service"]');
  click(admin, "#sc-delete");
  await admin.settle();
  assert.match(admin.document.getElementById("governance-review-title")!.textContent!, /Delete “Service”/);
  click(admin, "#governance-review-confirm");
  await admin.settle();
  assert.deepEqual(plain(saves), [
    {
      slug: "svc",
      name: "Service",
      delivery: "broker",
      host: "api.example.com",
      secret: "s3cret",
      injection: {},
      allowedMethods: [],
      allowedPathPrefixes: [],
      enabled: true,
      deployments: true,
      grantees: ["org:acme"],
    },
    { slug: "svc", delete: true, expectedUpdatedAt: 5 },
  ]);
  assert.match(admin.document.getElementById("sc-list")!.textContent!, /No credentials configured/);
  admin.close();
});

const meta = (id: string) => ({
  id,
  name: id,
  label: id,
  buttonLabel: id,
  provider: "openai",
  api: "openai-responses",
});

test("the models view saves runtime rows chosen in the composer picker", async () => {
  const saves: [string, unknown][] = [];
  const save: Route = ({ path, body }) => {
    saves.push([decodeURIComponent(path), body]);
    return { ok: true };
  };
  const admin = await mountPage("/settings/models", {
    "/scopes/org:acme": {
      baseModelDefault: "model",
      baseModelOptions: [{ id: "model" }, { id: "fast" }],
      modelCatalog: { model: meta("model"), fast: meta("fast") },
      fastModeModelIds: ["fast"],
      runtime: { modelId: "fast", effortLevel: "auto", fastMode: false },
      cronRuntime: null,
      subagentRuntime: null,
      fallbackRuntime: null,
      memoryEmbeddingModel: null,
      memoryEmbeddingOptions: [{ id: "gateway/embed", name: "embed", provider: "qm:gateway" }],
      compactionKeepPercent: null,
      compactionKeepPercentDefault: 40,
      historyBudgetTokens: null,
      historyBudgetTokensDefault: 150000,
    },
    "PUT /scopes/org:acme/runtime": save,
    "PUT /scopes/org:acme/cron-runtime": save,
    "PUT /scopes/org:acme/memory-embedding-model": save,
    "PUT /scopes/org:acme/compaction-keep-percent": save,
    "PUT /scopes/org:acme/history-budget-tokens": save,
  });
  await admin.settle();
  const doc = admin.document;
  const row = (key: string) => doc.querySelector(`[data-runtime-row="${key}"]`)!;
  const open = (key: string) => row(key).querySelector<HTMLButtonElement>(".loadout-button")!.click();
  const recall = row("memory-embedding-model").querySelector("select")!;
  const pickRecall = (modelId: string) => {
    recall.value = modelId;
    recall.dispatchEvent(new admin.window.Event("change"));
  };
  const keep = row("compaction-keep-percent").querySelector("input")!;
  const typeKeep = (value: string) => {
    keep.value = value;
    keep.dispatchEvent(new admin.window.Event("input"));
  };
  const budget = row("history-budget-tokens").querySelector("input")!;
  const typeBudget = (value: string) => {
    budget.value = value;
    budget.dispatchEvent(new admin.window.Event("input"));
  };
  const saveAll = async () => {
    for (const save of doc.querySelectorAll<HTMLButtonElement>(".settings-section-save")) save.click();
    await admin.settle(10);
  };

  assert.equal(row("cron-runtime").querySelector(".menu-label")!.textContent, "Job's scope default");
  open("cron-runtime");
  assert.deepEqual(
    [...row("cron-runtime").querySelectorAll(".loadout-pick .loadout-name")].map((name) => name.textContent),
    ["model", "fast"],
  );
  for (const preset of ['[data-loadout-section="add"]', ".loadout-head", ".loadout-remove"])
    assert.equal(row("cron-runtime").querySelector(preset), null);
  row("cron-runtime").querySelector<HTMLButtonElement>(".loadout-pick")!.click();

  open("runtime");
  row("runtime").querySelector<HTMLButtonElement>('button[aria-label="Fast"]')!.click();
  row("runtime").querySelector<HTMLButtonElement>('[data-loadout-section="effort"]')!.click();
  [...row("runtime").querySelectorAll<HTMLButtonElement>(".loadout-effort")]
    .find((button) => button.textContent!.trim() === "High")!
    .click();
  assert.deepEqual(
    [...recall.options].map((option) => option.value),
    ["", "gateway/embed"],
  );
  pickRecall("gateway/embed");
  assert.equal(keep.placeholder, "40");
  typeKeep("25");
  assert.equal(budget.placeholder, "150000");
  typeBudget("60000");

  await saveAll();
  assert.deepEqual(plain(saves), [
    ["/scopes/org:acme/runtime", { modelId: "fast", effortLevel: "high", fastMode: true }],
    ["/scopes/org:acme/cron-runtime", { modelId: "model", effortLevel: "auto", fastMode: false }],
    ["/scopes/org:acme/memory-embedding-model", { modelId: "gateway/embed" }],
    ["/scopes/org:acme/compaction-keep-percent", { percent: "25" }],
    ["/scopes/org:acme/history-budget-tokens", { tokens: "60000" }],
  ]);
  assert.equal(doc.querySelector(".dirty"), null);
  assert.equal(admin.window.localStorage.length, 0);

  open("cron-runtime");
  row("cron-runtime").querySelector<HTMLButtonElement>(".loadout-foot-btn")!.click();
  pickRecall("");
  typeKeep("");
  typeBudget("");
  await saveAll();
  assert.deepEqual(plain(saves.slice(5)), [
    ["/scopes/org:acme/cron-runtime", { inherit: true }],
    ["/scopes/org:acme/memory-embedding-model", { modelId: null }],
    ["/scopes/org:acme/compaction-keep-percent", { percent: null }],
    ["/scopes/org:acme/history-budget-tokens", { tokens: null }],
  ]);
  assert.equal(row("cron-runtime").querySelector(".menu-label")!.textContent, "Job's scope default");
  admin.close();
});
