import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  effortLevelsForModel,
  offeredEffort,
  groupModelsByProvider,
  loadoutActions,
  loadLoadout,
  ultrafastChoice,
  modelLoadoutOptions,
  parseLoadout,
  reconcileLoadout,
  upsertLoadout,
  type LoadoutEntry,
} from "../src/composer-loadout.ts";
import type { ModelOption } from "../src/model-options.ts";

test("saved loadouts migrate harness prefixes once and keep every model across default and account preferences", () => {
  const dom = new JSDOM("", { url: "http://localhost/" });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: dom.window.localStorage });
  try {
    for (const key of ["web-ui:loadout", "web-ui:loadout:account:a", "web-ui:loadout:account:b"]) {
      const others = ["provider:model", "c", "d", "e", "f", "g", "h"].map((id) => entry(id, "medium"));
      localStorage.setItem(
        key,
        JSON.stringify([
          entry("pi:alpha", "high", true),
          entry("claude:alpha", "low"),
          entry("pi:gpt-6.1-sol-ultrafast", "xhigh"),
          ...others,
        ]),
      );
      const expected = [entry("alpha", "high", true), entry("gpt-6.1-sol-ultrafast", "xhigh"), ...others];
      assert.deepEqual(loadLoadout(key), expected);
      assert.deepEqual(JSON.parse(localStorage.getItem(key)!), expected);
      assert.deepEqual(loadLoadout(key), expected);
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
    dom.window.close();
  }
});

function entry(value: string, effort: LoadoutEntry["effort"] = "auto", fast = false): LoadoutEntry {
  return { value, effort, fast };
}

function option(id: string): ModelOption {
  return {
    value: id,
    label: id,
    buttonLabel: id,
    groupLabel: "Models",
    model: {
      id,
      name: id,
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100_000,
      maxTokens: 4096,
    },
  };
}

test("invalid persistence cannot create a loadout or invent an effort level", () => {
  for (const raw of [null, "", "{", "null", "true", '"model"', "{}"]) assert.deepEqual(parseLoadout(raw), []);
  assert.deepEqual(
    parseLoadout(
      JSON.stringify([
        null,
        8,
        [],
        { value: 7, effort: "high" },
        { value: " ", effort: "auto" },
        { value: "bad", effort: "extreme", fast: true },
        { value: "missing" },
        { value: "valid", effort: "low", fast: "true" },
        { value: "other", effort: "xhigh", fast: true },
      ]),
    ),
    [entry("valid", "low"), entry("other", "xhigh", true)],
  );
});

test("persistence keeps the first valid model settings and every unique model in order", () => {
  const saved = [
    entry("first", "high", true),
    entry("second", "medium"),
    entry("first", "low"),
    ...["third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth"].map((id) => entry(id)),
  ];
  assert.deepEqual(parseLoadout(JSON.stringify(saved)), [saved[0], saved[1], ...saved.slice(3)]);
});

test("model identity preserves colon-containing model ids", () => {
  const free = entry("provider/model:free", "high");
  const paid = entry("provider/model:paid", "low");
  assert.deepEqual(parseLoadout(JSON.stringify([free, entry("provider/model:free"), paid])), [free, paid]);
});

test("reconciliation removes unavailable models and keeps a valid active model's position and current tweaks", () => {
  const saved = [entry("gone"), entry("one", "high"), entry("two", "low", true)];
  const snapshot = structuredClone(saved);
  const active = entry("one", "xhigh", true);
  assert.deepEqual(reconcileLoadout(saved, [option("two"), option("one")], active), [active, saved[2]]);
  assert.deepEqual(saved, snapshot);
});

test("reconciliation never restores an unavailable active model", () => {
  const saved = [entry("gone", "max", true), entry("one", "medium")];
  assert.deepEqual(reconcileLoadout(saved, [option("one")], saved[0]!), [saved[1]]);
  assert.deepEqual(reconcileLoadout(saved, [], saved[0]!), []);
});

test("a new active model joins the loadout without displacing any saved model", () => {
  const saved = ["one", "two", "three", "four", "five", "six", "seven", "eight"].map((id) => entry(id));
  const active = entry("nine", "xhigh", true);
  const options = [...saved, active].map(({ value }) => option(value));
  assert.deepEqual(reconcileLoadout(saved, options, active), [...saved, active]);
  assert.deepEqual(reconcileLoadout([], options, active), [active]);
});

test("editing a setup preserves order and other models' independent effort and fast settings", () => {
  const first = entry("first", "low", true);
  const second = entry("second", "high");
  const saved = [first, second];
  const updated = entry(second.value, "xhigh", true);
  const next = upsertLoadout(saved, updated);
  assert.deepEqual(next, [first, updated]);
  assert.deepEqual(saved, [first, second]);
  assert.deepEqual(parseLoadout(JSON.stringify(next)), next);
});

test("adding appends the newly selected model and never duplicates an existing setup", () => {
  const saved = ["one", "two", "three", "four", "five", "six", "seven", "eight"].map((id) => entry(id));
  const active = entry("nine", "xhigh", true);
  assert.deepEqual(upsertLoadout(saved, active), [...saved, active]);
  assert.deepEqual(upsertLoadout([...saved, active], active), [...saved, active]);
  const updated = entry(saved[1]!.value, "max", true);
  assert.deepEqual(upsertLoadout(saved, updated), [saved[0], updated, ...saved.slice(2)]);
  assert.deepEqual(upsertLoadout([saved[0]!, saved[0]!], updated), [saved[0], updated]);
});

test("effort choices without model metadata exclude provider-native settings and label extra high clearly", () => {
  assert.deepEqual(
    effortLevelsForModel().map(({ value }) => value),
    ["auto", "low", "medium", "high", "xhigh", "max", "ultracode"],
  );
  assert.equal(effortLevelsForModel().find(({ value }) => value === "xhigh")?.label, "Extra high");
});

test("native reasoning choices require model metadata and always offer Default", () => {
  const model = { ...option("one").model, effortLevels: ["auto", "adaptive", "default", "low", "high"] };
  assert.deepEqual(effortLevelsForModel(model), [
    { value: "auto", label: "Default" },
    { value: "adaptive", label: "Auto" },
    { value: "default", label: "Provider default" },
    { value: "low", label: "Low" },
    { value: "high", label: "High" },
  ]);
  assert.ok(
    effortLevelsForModel(option("one").model).every(({ value }) => value !== "adaptive" && value !== "default"),
  );
  assert.deepEqual(
    (["max", "medium", "default"] as const).map((effort) => offeredEffort(model, effort)),
    ["high", "high", "default"],
  );
  const withoutEfforts = { ...model, effortLevels: [] };
  const highOnly = { ...model, effortLevels: ["auto", "high"] };
  assert.equal(offeredEffort(highOnly, "adaptive", "high"), "high");
  assert.deepEqual(effortLevelsForModel(withoutEfforts), [{ value: "auto", label: "Default" }]);
  const saved = [entry("one", "adaptive"), entry("two", "default"), entry("three", "auto")];
  assert.deepEqual(parseLoadout(JSON.stringify(saved)), saved);
});

for (const modelId of ["gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-astra"]) {
  test(`${modelId} speed variants share a preset and preserve a saved tier`, () => {
    const base = option(modelId);
    const ultra = option(`${modelId}-ultrafast`);
    const saved = entry(ultra.value, "high");
    assert.deepEqual(modelLoadoutOptions([ultra, base], []), [base]);
    assert.deepEqual(modelLoadoutOptions([base, ultra], [saved]), [ultra]);
    assert.deepEqual(modelLoadoutOptions([ultra], []), [ultra]);
    assert.deepEqual(upsertLoadout([entry(base.value)], saved), [saved]);
    assert.deepEqual(parseLoadout(JSON.stringify([saved, entry(base.value)])), [saved]);
    assert.equal(ultrafastChoice([base, ultra], base), ultra);
    assert.equal(ultrafastChoice([base, ultra], ultra), base);
    assert.equal(ultrafastChoice([base], base), undefined);
    let current = saved;
    const actions = loadoutActions(
      () => [base, ultra],
      () => current,
      (_, next) => {
        current = next;
      },
      (id) => id === modelId,
    );
    actions.toggleFastMode();
    assert.deepEqual(current, entry(base.value, "high", true));
    actions.toggleFastMode();
    assert.deepEqual(current, entry(base.value, "high", false));
  });
}

test("picker models group by provider label, branded providers first and the rest A-Z, each family's newest version first inside groups", () => {
  const as = (id: string, groupLabel: string, provider: string, displayProvider?: string): ModelOption => {
    const base = option(id);
    return { ...base, groupLabel, model: { ...base.model, provider }, ...(displayProvider ? { displayProvider } : {}) };
  };
  const groups = groupModelsByProvider([
    as("custom", "Abliteration", "abliteration"),
    as("gateway/router/grok", "Gateway", "qm:gateway"),
    as("gateway/router/gemini-flash", "Google", "qm:gateway", "google"),
    as("sonnet", "Anthropic", "anthropic"),
    as("gpt-5.6-sol", "OpenAI", "openai"),
    as("gpt-6.2-sol", "OpenAI", "openai"),
    as("gpt-6.3-astra", "OpenAI", "openai"),
    as("gpt-6.2-astra", "OpenAI", "openai"),
    as("gpt-6-luna", "OpenAI", "openai"),
    as("gateway/claude-opus", "Anthropic", "qm:gateway", "anthropic"),
    as("gateway/bedrock/glm", "Gateway", "qm:gateway"),
    as("gateway/wafer/glm-5.3", "Gateway", "qm:gateway"),
  ]);
  assert.deepEqual(
    groups.map(({ label, options, latest }) => [label, options.map(({ value }) => value), latest]),
    [
      ["Anthropic", ["sonnet", "gateway/claude-opus"], 2],
      ["OpenAI", ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna", "gpt-6.2-astra", "gpt-5.6-sol"], 3],
      ["Google", ["gateway/router/gemini-flash"], 1],
      ["Abliteration", ["custom"], 1],
      ["Gateway", ["gateway/wafer/glm-5.3", "gateway/router/grok", "gateway/bedrock/glm"], 2],
    ],
  );
  const sourced = [
    { ...as("a", "OpenAI", "openai"), source: "Shared gateway" },
    { ...as("b", "OpenAI", "openai"), source: "Company OpenAI key" },
    { ...as("c", "Anthropic", "anthropic"), source: "Shared gateway" },
  ];
  assert.deepEqual(
    groupModelsByProvider(sourced).map(({ label }) => label),
    ["Company OpenAI key", "Shared gateway · Anthropic", "Shared gateway · OpenAI"],
  );
});
