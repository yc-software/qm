import assert from "node:assert/strict";
import { test } from "node:test";
import { annotations, indexChoices } from "../src/auto-pilot/merge-choices.ts";
import { hashId } from "../src/util/crypto.ts";
import { priorDeadline, validateGrants } from "../src/auto-pilot/merge-grants.ts";

const seven = ["o/r#7"],
  eight = ["o/r#8"],
  both = [...seven, ...eight];

test("the instruction anchors elapsed durations and local days across year boundaries", (t) => {
  const instructedAt = Date.parse("2026-12-31T23:59:59Z");
  t.mock.timers.enable({ apis: ["Date"], now: instructedAt });
  const from = "2027-01-01T00:00:00Z",
    until = "2027-01-02T00:00:00Z";
  const decision = (start: string | null, end: string | null, timing = "Tomorrow", timezone = "UTC") =>
    validateGrants(
      { prior: "clear", source: "instruction", grants: { "o/r#7": { from: start, until: end, timing, pin: null } } },
      `Merge it ${timing}`,
      {
        instructedAt,
        timezone,
        reviewed: { "o/r#7": { base: "a", head: "c" } },
        restrictions: { "o/r#7": { timing: hashId([timing], 64), pin: null } },
      },
    ).grants?.["o/r#7"];
  assert.equal(decision(from, until), "condition");
  t.mock.timers.tick(2000);
  assert.equal(decision(from, until), Date.parse(until));
  assert.equal(decision(from, null), "timing");
  const reply = new Date(instructedAt).toISOString();
  assert.equal(decision(reply, until), "timing");
  assert.equal(decision(from, until, "Tomorrow", "America/Los_Angeles"), "timing");
  assert.equal(decision(from, until, "after 2 days"), "timing");
  assert.equal(decision(reply, null, "after two days"), "timing");
  assert.equal(decision(null, until, "within an hour"), "timing");
  assert.equal(decision(null, until, "today"), "timing");
  assert.equal(decision(from, null, "at 8 pm"), "timing");
  assert.equal(decision(from, null, "after lunch"), "timing");
  assert.equal(decision(from, until, "Tomorrow at 8 pm"), "timing");
  assert.equal(decision(reply, until, "today at 5 pm"), "timing");
  assert.equal(decision(null, "2027-01-01T01:59:59Z", "within two hours"), Date.parse("2027-01-01T01:59:59Z"));
  assert.equal(decision(null, "2027-01-01T02:00:00Z", "within two hours"), "timing");
});

test("reaffirmation intersects windows at their own submission times without restarting the clock", (t) => {
  const at = Date.parse("2026-12-31T23:59:59Z");
  t.mock.timers.enable({ apis: ["Date"], now: at });
  const choices = indexChoices("Land 7", new Map([[1, both]]), 1);
  const sources: { text: string; at: number; claim?: Record<string, unknown> }[] = [
    { text: "Status?", at: at - 3600000 },
    { text: "Land 7 within 2 seconds", at, claim: { action: "Land" } },
  ];
  const deadline = (until: number | null = null) =>
    priorDeadline(
      sources.map(({ text, at, claim }, i) => {
        const requested = new Set(seven);
        const bound = claim && choices.earlier(text, "o/r").resolve(requested, annotations(claim, requested, text));
        assert.notEqual(typeof bound, "string");
        return { instruction: i + 1, at, limit: typeof bound === "object" ? bound.restrictions[seven[0]!] : undefined };
      }),
      "ccccccc",
      "UTC",
      until,
    );
  assert.equal(deadline(), at + 2000);
  assert.equal(deadline(at + 500), at + 500);
  sources.push({ text: "Merge #7 tomorrow", at, claim: { action: "Merge" } });
  assert.deepEqual(deadline(), { hold: "the wait in earlier instruction 3 has not ended" });
  t.mock.timers.tick(1000);
  assert.equal(deadline(), at + 2000);
  t.mock.timers.tick(1000);
  assert.deepEqual(deadline(), { hold: "the deadline in earlier instruction 2 has passed" });
  sources.splice(1, 2, {
    text: "Land #7 after lunch",
    at,
    claim: { action: "Land", timings: { "o/r#7": "after lunch" } },
  });
  assert.deepEqual(deadline(), { hold: "the timing in earlier instruction 2 could not be verified" });
  sources[1] = {
    text: "Land #7 only at deadbee",
    at,
    claim: { action: "Land", roles: { "o/r#7": "pinned" }, pins: { "o/r#7": "deadbee" } },
  };
  assert.deepEqual(deadline(), {
    hold: "the restriction in earlier instruction 2 could not be matched to this PR and revision",
  });
});

test("numeric repository components belong to one qualified PR identity", () => {
  for (const repo of ["team-2/product", "org/2026", "team-2-west/service", "org/service-2-west"]) {
    const expected = new Set([`${repo}#7`]);
    const choices = indexChoices(`Land https://github.com/${repo}/pull/7`, new Map([[1, expected]]), 1);
    assert.deepEqual(choices.named, expected);
    const evidence = { roles: {}, timings: {}, immediate: {}, pins: {}, group: false };
    assert.equal(typeof choices.resolve(expected, evidence), "object");
    assert.equal(choices.resolve(new Set(["o/r#7"]), evidence), "target-set");
    const resolve = (suffix: string) =>
      indexChoices(`Land ${repo}#7${suffix}`, new Map([[1, [...expected, ...eight]]]), 1).resolve(expected, evidence);
    assert.equal(typeof resolve(""), "object");
    const delayed = resolve(" after 2 days");
    assert.ok(typeof delayed !== "string" && delayed.restrictions[`${repo}#7`]?.timing);
    for (const suffix of [", 8", " and o/r#8", " after 2027-01-02", " at abcdef1"])
      assert.equal(typeof resolve(suffix), "string", suffix);
  }
});

test("a repeated immediate direction must occur in each selected PR's own clause", () => {
  const refs = ["o/r#7", "o/r#8", "o/r#9"];
  const roles = Object.fromEntries(refs.map((ref) => [ref, "selected"]));
  const resolve = (text: string, timings: Record<string, string> = { "o/r#9": "tomorrow" }) => {
    const immediate = Object.fromEntries(refs.filter((ref) => !timings[ref]).map((ref) => [ref, "now"]));
    return indexChoices(text, new Map([[1, refs]]), 1).resolve(new Set(refs), {
      roles,
      timings,
      immediate,
      pins: {},
      group: false,
    });
  };
  assert.equal(typeof resolve("Land #7 now, #8 now, #9 tomorrow"), "object");
  assert.equal(typeof resolve("Land #7 now, 8 now and merge 9 tomorrow"), "object");
  const shared = Object.fromEntries(refs.map((ref) => [ref, "tomorrow"]));
  assert.equal(typeof resolve("Land #7, #8 and #9 tomorrow", shared), "object");
  assert.equal(typeof resolve("Land #7 tomorrow, #8 and #9 next week", shared), "string");
  assert.equal(typeof resolve("Land #7 next week, #8 and #9 tomorrow", shared), "string");
  assert.equal(typeof resolve("Land #7 now, #8 now and merge PR 9 tomorrow"), "object");
  assert.equal(typeof resolve("Land #7 now, #8 now after lunch and merge PR 9 tomorrow"), "string");
  assert.equal(resolve("Land #7 now, #8, #9 tomorrow"), "timing-binding");
  assert.equal(resolve("Land #7 once snow clears, #8 now, #9 tomorrow"), "timing-binding");
  const times = { "o/r#7": "at 5 pm", "o/r#8": "at 5 pm" };
  assert.equal(typeof resolve("Land #7 at 5 pm, #8 at 5 pm, #9 now", times), "object");
});

test("bare selections preserve direct orders but not an unexplained qualifier in a list", () => {
  const reports = new Map([[1, both]]);
  const evidence = { roles: {}, timings: {}, immediate: {}, pins: {}, group: false };
  for (const text of ["Merge only 8", "Only 8", "Just 8", "8 please", "8 now", "Ship 8", "Merge 8 if green"]) {
    const result = indexChoices(text, reports, 1).resolve(new Set(eight), evidence);
    assert.ok(typeof result !== "string" && result.restrictions["o/r#8"]?.timing === null, text);
  }
  const roles = { "o/r#7": "selected", "o/r#8": "selected" };
  for (const phrase of ["immediately", "right now"]) {
    const choices = indexChoices(`Land 7 ${phrase}, 8 after 2 days`, reports, 1);
    const result = choices.resolve(new Set(both), {
      ...evidence,
      roles,
      immediate: { "o/r#7": phrase },
      timings: { "o/r#8": "after 2 days" },
    });
    assert.ok(
      typeof result !== "string" && !result.restrictions["o/r#7"]?.timing && result.restrictions["o/r#8"]?.timing,
    );
  }
  const mislabeled = indexChoices("Land 7 after lunch, 8 tomorrow", reports, 1).resolve(new Set(both), {
    ...evidence,
    roles,
    immediate: { "o/r#7": "after lunch" },
    timings: { "o/r#8": "tomorrow" },
  });
  assert.equal(typeof mislabeled, "string");
  for (const condition of ["if approved", "if green and approved", "if green after lunch"]) {
    const choices = indexChoices(`Merge 7 ${condition}, 8 immediately`, reports, 1);
    const result = choices.resolve(new Set(both), {
      ...evidence,
      roles,
      immediate: { "o/r#8": "immediately" },
    });
    assert.equal(typeof result, "string", condition);
  }
  const conditional = indexChoices("Merge 7 and 8 if green", reports, 1).resolve(new Set(both), {
    ...evidence,
    roles,
  });
  assert.ok(typeof conditional !== "string" && Object.values(conditional.restrictions).every(({ timing }) => !timing));
  const result = indexChoices("Merge 7, 8 PT", reports, 1).resolve(new Set(both), {
    ...evidence,
    roles,
  });
  assert.equal(typeof result, "string");
});

test("an implicit clock time preserves the sole proposal's restriction but cannot choose among reports", () => {
  const requested = new Set(eight);
  const evidence = { roles: {}, timings: { "o/r#8": "at 8 pm" }, immediate: {}, pins: {}, group: false };
  const reports = new Map([[2, eight]]);
  const solve = () => indexChoices("Land it at 8 pm", reports, 2).resolve(requested, evidence);
  for (const [text, quote] of [
    ["Land it tomorrow at 8 pm", "at 8 pm"],
    ["Merge the first one after an hour and a half", "after an hour"],
  ] as const) {
    const choice = indexChoices(text, reports, 2);
    assert.equal(choice.resolve(requested, { ...evidence, timings: { "o/r#8": quote } }), "timing-binding");
  }
  const sole = solve();
  assert.ok(typeof sole !== "string" && sole.restrictions["o/r#8"]?.timing);
  for (const text of ["Land it at 8 tonight", "Land at 8 PT"]) {
    assert.equal(indexChoices(text, reports, 2).resolve(requested, { ...evidence, timings: {} }), "unaccounted-number");
  }
  reports.set(1, seven);
  assert.equal(solve(), "unbound-timing");
});

test("a counted choice needs the exact distinct verified prefix, not just a matching count", () => {
  const order = ["o/r#8", "o/r#7", "o/r#9"];
  const evidence = { roles: {}, timings: {}, immediate: {}, pins: {}, group: false };
  const check = (phrase: string, requested: string[], slots: (string | undefined)[] = order) =>
    typeof indexChoices(`Land the ${phrase}`, new Map([[1, order]]), 1).resolve(new Set(requested), evidence, [slots]);
  for (const phrase of ["first two", "first two PRs", "first two in the first report"]) {
    assert.equal(check(phrase, both), "object");
    for (const wrong of [seven, order, order.slice(1)]) assert.equal(check(phrase, wrong), "string");
    for (const slots of [
      [undefined, ...both],
      [...seven, ...both],
    ])
      assert.equal(check(phrase, both, slots), "string");
  }
  for (const phrase of ["first available", "first, thanks", "first two docs PRs", "first two once I approve"])
    assert.equal(check(phrase, both), "string");
});

test("a refreshed change requires positive acceptance of exactly the recorded effect", () => {
  const receipts = new Map([[1, seven]]);
  const revision = { ref: "o/r#7", disclosure: "Adds a service fee" };
  for (const verb of ["including", "with", "without", "excluding", "removing"]) {
    const acceptance = `${verb} the service fee`;
    for (const target of ["the reviewed update", "#7"]) {
      const choice = indexChoices(`Land ${target} ${acceptance}`, receipts, 1, false, revision);
      const evidence = { group: false, roles: {}, timings: {}, immediate: {}, pins: {}, action: "land" };
      const bound = choice.resolve(new Set(seven), { ...evidence, acceptance });
      assert.equal(
        typeof bound === "object" && bound.restrictions["o/r#7"]?.timing === null,
        verb === "including" || verb === "with",
      );
      assert.equal(typeof choice.resolve(new Set(seven), evidence), "string");
    }
  }
});

test("an unnumbered order cannot change quantity and alternatives are not a list", () => {
  for (const [text, requests] of [
    ["Merge", both],
    ["Merge it", both],
    ["Merge the PR", both],
    ["Merge both", seven],
    ["Merge all", eight],
    ["Merge #7 or #8", both],
    ["Merge #7 or #8", seven],
  ] as const) {
    const roles: Record<string, string> = text.includes("#")
      ? { "o/r#7": "selected", "o/r#8": requests === seven ? "excluded" : "selected" }
      : {};
    const choice = indexChoices(text, new Map([[1, both]]), 1);
    assert.equal(
      typeof choice.resolve(new Set(requests), { roles, pins: {}, timings: {}, immediate: {}, group: false }),
      "string",
      text,
    );
  }
});

test("an exclusion must identify one whole distinct clause without absorbing an order or time limit", () => {
  const reports = new Map([[1, both]]);
  const roles = { "o/r#7": "selected", "o/r#8": "excluded" };
  const select = (
    text: string,
    clause: string,
    effect = clause
      .split(" ")
      .filter((s) => s !== "#8")
      .at(-1) ?? "#8",
  ) =>
    indexChoices(text, reports, 1).resolve(new Set(seven), {
      roles,
      exclusions: { "o/r#8": { clause, effect } },
      group: false,
      timings: {},
      immediate: {},
      pins: {},
    });
  for (const clause of [
    "but keep #8 open",
    "#8 stays open",
    "leave #8 out",
    "leave #8 alone",
    "keep #8 untouched",
    "but hold #8",
    "leave #8 unmerged",
    "put #8 aside",
    "do not integrate #8",
  ]) {
    const text = `Merge #7, ${clause}`;
    const effect = clause.startsWith("do not") ? "do not integrate" : undefined;
    assert.equal(typeof select(text, clause, effect), "object", text);
    assert.equal(typeof select(text, "#8"), "string", text);
    assert.equal(typeof select(text, clause, "#8"), "string", text);
    assert.equal(typeof select(text, clause, "Merge"), "string", text);
  }
  for (const clause of [
    "or #8",
    "and #8",
    "after two days but keep #8 open",
    "#8 if approved",
    "#8 tomorrow",
    "before Friday, but keep #8 open",
    "unless legal objects, but hold #8",
    "only with approval, but leave #8 out",
    "pending review, leave #8 out",
    "unless authorized leave #8 unmerged",
    "merge #8",
    "and merge #8",
  ]) {
    assert.equal(typeof select(`Merge #7 ${clause}`, clause), "string", clause);
  }
  for (const clause of [
    "pending approval of #8",
    "#8 needs signoff",
    "await #8",
    "pending approval of #8 staying open",
    "keeping #8 open until review",
  ])
    assert.equal(typeof select(`Merge #7, ${clause}`, clause), "string", clause);
  assert.equal(typeof select("Merge #7 but keep #8 open", "#7 but keep #8 open"), "string");
  for (const [effect, allowed] of [
    ["as is", true],
    ["as is until the meeting", false],
    ["as is after lunch", false],
    ["as is pending signoff", false],
  ] as const) {
    for (const verb of ["leave", "please leave", "go ahead and leave"]) {
      const clause = `${verb} #8 ${effect}`;
      assert.equal(typeof select(`Merge #7, ${clause}`, clause, effect), allowed ? "object" : "string", clause);
    }
  }
});

test("only the cited slot of a long report can be selected", () => {
  const refs = Array.from({ length: 32 }, (_, i) => `o/r#${200 - i}`);
  const reports = new Map([[0, refs]]);
  const evidence = { roles: {}, timings: {}, pins: {}, immediate: {}, group: false };
  for (const [phrase, n] of [
    ["fourth", 4],
    ["ninth", 9],
    ["twenty-first", 21],
    ["32nd", 32],
  ] as const) {
    const choice = indexChoices(`Merge the ${phrase} one`, reports, 0);
    const ref = refs[n - 1]!;
    const latest = indexChoices(`Merge the ${phrase} one in the latest report`, reports, 0);
    const slots = [refs.slice().reverse(), refs];
    assert.equal(typeof latest.resolve(new Set([ref]), evidence, slots), "object", phrase);
    assert.equal(typeof latest.resolve(new Set([slots[0]![n - 1]!]), evidence, slots), "string", phrase);
    assert.equal(typeof choice.resolve(new Set([ref]), evidence, [refs]), "object", phrase);
    assert.equal(typeof choice.resolve(new Set([refs[0]!]), evidence, [refs]), "string", phrase);
    assert.equal(typeof choice.resolve(new Set([ref]), evidence, [refs.slice(0, n - 1)]), "string", phrase);
  }
});

test("a timing quote cannot replace the only numbered choice", () => {
  const choices = indexChoices("Merge 7", new Map([[1, both]]), 1);
  const evidence = { roles: {}, timings: { "o/r#8": "Merge 7" }, immediate: {}, pins: {}, group: false };
  assert.equal(typeof choices.resolve(new Set(eight), evidence), "string");
});
