import assert from "node:assert/strict";
import { test } from "node:test";
import { annotations, indexChoices, InvalidDecision } from "../src/auto-pilot/merge-choices.ts";
import { hashId } from "../src/util/crypto.ts";
import { priorDeadline, permission, validateGrants } from "../src/auto-pilot/merge-grants.ts";
import { permissionWindow } from "../src/auto-pilot/merge-time.ts";

const seven = ["o/r#7"],
  eight = ["o/r#8"],
  both = [...seven, ...eight];

function resolveChoice(text: string, refs: string[], evidence: Record<string, unknown> = {}, offered = both) {
  const requested = new Set(refs);
  const revision = offered.length === 1 ? { ref: offered[0]! } : undefined;
  const op = typeof evidence.action === "string" ? evidence.action.split(" ").at(-1) : text.split(" ")[0];
  const verb = op && ["merge", "ship", "land"].includes(op.toLowerCase()) ? op : undefined;
  return indexChoices(text, new Map([[1, offered]]), 1, revision).resolve(
    requested,
    annotations({ action: verb, operation: verb, ...evidence }, requested, text),
    (description) => (description ? [] : [offered]),
  );
}

const selected = { "o/r#7": "selected", "o/r#8": "selected" };
const land = { action: "land", operation: "land", roles: {}, timings: {}, immediate: {}, pins: {}, group: false };
const merge = { ...land, action: "merge", operation: "merge" };

function assertUnrestricted(result: ReturnType<typeof resolveChoice>, refs: string[], text: string) {
  assert.ok(typeof result !== "string", text);
  assert.deepEqual(
    result.restrictions,
    Object.fromEntries(refs.map((ref) => [ref, { timing: null, pin: null }])),
    text,
  );
}

test("the instruction anchors elapsed durations and local days across year boundaries", (t) => {
  const instructedAt = Date.parse("2026-12-31T23:59:59Z");
  t.mock.timers.enable({ apis: ["Date"], now: instructedAt });
  const from = "2027-01-01T00:00:00Z",
    until = "2027-01-02T00:00:00Z";
  const requested = new Set(seven);
  const decision = (timing = "Tomorrow", timezone = "UTC", cited = timing) =>
    validateGrants(
      { prior: "clear", source: "instruction" },
      requested,
      { timings: { "o/r#7": cited }, pins: {} },
      {
        instructedAt,
        timezone,
        reviewed: { "o/r#7": { base: "a", head: "c" } },
        restrictions: { "o/r#7": { timing: hashId([timing], 64), pin: null } },
      },
    );
  const limit = (timing?: string, zone?: string, cited?: string) => decision(timing, zone, cited).grants?.["o/r#7"];
  assert.deepEqual(permissionWindow("Tomorrow", instructedAt, "UTC"), {
    from: Date.parse(from),
    until: Date.parse(until),
  });
  assert.equal(limit(), "condition");
  t.mock.timers.tick(2000);
  assert.equal(limit(), Date.parse(until));
  assert.equal(limit("Tomorrow", "America/Los_Angeles"), "condition");
  for (const timing of ["after 2 days", "after two days", "at 8 pm"]) assert.equal(limit(timing), "condition");
  assert.equal(limit("within an hour"), instructedAt + 3600_000);
  assert.equal(limit("today"), Date.parse(from));
  for (const timing of ["after lunch", "Tomorrow at 8 pm", "today at 5 pm"]) assert.equal(limit(timing), "timing");
  assert.equal(limit("within an hour", "UTC", "within two hours"), "timing");
  const expiring = decision("within two hours");
  const expiresAt = Date.parse("2027-01-01T01:59:59Z");
  assert.equal(expiring.grants?.["o/r#7"], expiresAt);
  t.mock.timers.tick(expiresAt - Date.now() - 1);
  const check = () => permission(expiring, "o/r#7", requested, false, true);
  assert.deepEqual(check(), { until: expiresAt, answer: false });
  t.mock.timers.tick(1);
  assert.ok("hold" in check());
  t.mock.timers.tick(1000);
  assert.ok("hold" in check());
});

test("reaffirmation intersects windows at their own submission times without restarting the clock", (t) => {
  const at = Date.parse("2026-12-31T23:59:59Z");
  t.mock.timers.enable({ apis: ["Date"], now: at });
  const choices = indexChoices("Land 7", new Map([[1, both]]), 1);
  const sources: { text: string; at: number; claim?: Record<string, unknown> }[] = [
    { text: "Status?", at: at - 3600000 },
    { text: "Land 7 within 2 seconds", at, claim: { action: "Land", operation: "Land" } },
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
  sources.push({ text: "Merge #7 tomorrow", at, claim: { action: "Merge", operation: "Merge" } });
  assert.deepEqual(deadline(), { hold: "the wait in earlier instruction 3 has not ended" });
  t.mock.timers.tick(1000);
  assert.equal(deadline(), at + 2000);
  t.mock.timers.tick(1000);
  assert.deepEqual(deadline(), { hold: "the deadline in earlier instruction 2 has passed" });
  sources.splice(1, 2, {
    text: "Land #7 after lunch",
    at,
    claim: { action: "Land", operation: "Land", timings: { "o/r#7": "after lunch" } },
  });
  assert.deepEqual(deadline(), { hold: "the timing in earlier instruction 2 could not be verified" });
  sources[1] = {
    text: "Land #7 only at deadbee",
    at,
    claim: { action: "Land", operation: "Land", roles: { "o/r#7": "pinned" }, pins: { "o/r#7": "deadbee" } },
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
    const evidence = land;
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
      ...land,
      ...(text.includes("and merge") && { operations: { "o/r#9": "merge" } }),
      roles,
      timings,
      immediate,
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
  for (const text of ["Merge only 8", "Only 8", "Just 8", "8 please", "8 now", "Ship 8", "Merge 8 if green"]) {
    assertUnrestricted(
      resolveChoice(text, eight, text.includes("if green") ? { checks: "if green" } : {}),
      eight,
      text,
    );
  }

  for (const phrase of ["immediately", "right now"]) {
    const result = resolveChoice(`Land 7 ${phrase}, 8 after 2 days`, both, {
      roles: selected,
      immediate: { "o/r#7": phrase },
      timings: { "o/r#8": "after 2 days" },
    });
    assert.ok(
      typeof result !== "string" && !result.restrictions["o/r#7"]?.timing && result.restrictions["o/r#8"]?.timing,
    );
  }
  const mislabeled = resolveChoice("Land 7 after lunch, 8 tomorrow", both, {
    roles: selected,
    immediate: { "o/r#7": "after lunch" },
    timings: { "o/r#8": "tomorrow" },
  });
  assert.equal(typeof mislabeled, "string");
  for (const condition of ["if approved", "if green and approved", "if green after lunch"]) {
    const result = resolveChoice(`Merge 7 ${condition}, 8 immediately`, both, {
      roles: selected,
      immediate: { "o/r#8": "immediately" },
    });
    assert.equal(typeof result, "string", condition);
  }
  const text = "Merge 7 and 8 if green";
  assertUnrestricted(resolveChoice(text, both, { roles: selected, checks: "if green" }), both, text);
  assert.equal(typeof resolveChoice("Merge 7, 8 PT", both, { roles: selected }), "string");
});

test("an implicit clock time preserves the sole proposal's restriction but cannot choose among reports", () => {
  const requested = new Set(eight);
  const evidence = {
    ...land,
    subject: { quote: "it", kind: "one" as const },
    timings: { "o/r#8": "at 8 pm" },
  };
  const reports = new Map([[2, eight]]);
  const solve = () => indexChoices("Land it at 8 pm", reports, 2).resolve(requested, evidence);
  for (const [text, quote] of [
    ["Land it tomorrow at 8 pm", "at 8 pm"],
    ["Merge the first one after an hour and a half", "after an hour"],
  ] as const) {
    const choice = indexChoices(text, reports, 2);
    assert.equal(
      choice.resolve(requested, {
        ...evidence,
        ...(text.startsWith("Merge") && { action: "merge", operation: "merge", subject: undefined }),
        timings: { "o/r#8": quote },
      }),
      "timing-binding",
    );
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
  const check = (phrase: string, requested: string[], slots: (string | undefined)[] = order) =>
    typeof indexChoices(`Land the ${phrase}`, new Map([[1, order]]), 1).resolve(new Set(requested), land, [slots]);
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
      const choice = indexChoices(`Land ${target} ${acceptance}`, receipts, 1, revision);
      const evidence = {
        ...land,
        ...(target !== "#7" && { subject: { quote: target, kind: "revision" as const } }),
      };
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
  for (const [text, requests, kind] of [
    ["Merge", both],
    ["Merge it", both, "one"],
    ["Merge the PR", both, "one"],
    ["Merge both", seven, "pair"],
    ["Merge all", eight, "all"],
    ["Merge #7 or #8", both],
    ["Merge #7 or #8", seven],
  ] as const) {
    const roles: Record<string, string> = text.includes("#")
      ? { "o/r#7": "selected", "o/r#8": requests === seven ? "excluded" : "selected" }
      : {};
    const choice = indexChoices(text, new Map([[1, both]]), 1);
    assert.equal(
      typeof choice.resolve(new Set(requests), {
        ...merge,
        roles,
        ...(kind && { subject: { quote: text.slice(6).toLowerCase(), kind } }),
      }),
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
      .filter((s) => s !== "#8" && s !== "PR")
      .at(-1) ?? "#8",
    polarity: "prohibit" | "preserve" = "prohibit",
  ) =>
    indexChoices(text, reports, 1).resolve(new Set(seven), {
      ...merge,
      roles,
      exclusions: { "o/r#8": { clause, effect, polarity } },
    });
  for (const [clause, polarity, effect] of [
    ["but keep #8 open", "preserve"],
    ["#8 stays open", "preserve"],
    ["leave #8 out", "preserve"],
    ["leave out #8", "preserve"],
    ["leave #8 alone", "preserve"],
    ["keep #8 untouched", "preserve"],
    ["but hold #8", "prohibit"],
    ["please hold #8", "prohibit"],
    ["kindly hold #8", "prohibit"],
    ["go ahead and hold #8", "prohibit"],
    ["hold off on #8", "prohibit", "hold off on"],
    ["hold off on #8", "prohibit", "hold"],
    ["not #8", "prohibit"],
    ["except #8", "prohibit"],
    ["put #8 on hold", "prohibit"],
    ["postpone #8", "prohibit"],
    ["but please hold PR #8", "prohibit"],
    ["leave #8 unmerged", "preserve"],
    ["put #8 aside", "preserve"],
    ["do not integrate #8", "prohibit", "do not integrate"],
    ["do not merge #8", "prohibit", "do not merge"],
  ] as const) {
    const text = `Merge #7, ${clause}`;
    assertUnrestricted(select(text, clause, effect, polarity), seven, text);
    assert.equal(
      typeof select(text, clause, effect, polarity === "preserve" ? "prohibit" : "preserve"),
      "string",
      text,
    );
    assert.equal(typeof select(text, "#8", undefined, polarity), "string", text);
    assert.equal(typeof select(text, clause, "#8", polarity), "string", text);
    assert.equal(typeof select(text, clause, "Merge", polarity), "string", text);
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
    "ship #8",
    "and land #8",
    "kindly ship #8",
    "#8 gets shipped",
  ]) {
    for (const polarity of ["prohibit", "preserve"] as const)
      assert.equal(typeof select(`Merge #7 ${clause}`, clause, undefined, polarity), "string", clause);
  }
  for (const clause of [
    "pending approval of #8",
    "#8 needs signoff",
    "await #8",
    "pending approval of #8 staying open",
    "keeping #8 open until review",
  ])
    for (const polarity of ["prohibit", "preserve"] as const)
      assert.equal(typeof select(`Merge #7, ${clause}`, clause, undefined, polarity), "string", clause);
  for (const [clause, effect] of [
    ["ship then hold #8", "hold"],
    ["hold off pending signoff on #8", "hold off pending signoff on"],
    ["hold off until next week on #8", "hold off"],
    ["ship then hold #8", "ship then hold"],
    ["ship #8 and keep open", "open"],
    ["subject to legal clearance keep #8 open", "open"],
    ["hold subject to clearance #8", "hold"],
    ["do not delay shipping #8", "do not delay shipping"],
    ["release #8 as is", "as is"],
    ["#8 goes live then stays open", "open"],
  ] as const)
    for (const polarity of ["prohibit", "preserve"] as const)
      assert.equal(typeof select(`Merge #7, ${clause}`, clause, effect, polarity), "string", clause);
  for (const text of ["Merge #7 and merge but hold #8", "Merge hold #8 and #7"])
    assert.equal(typeof select(text, "hold #8"), "string", text);
  for (const effect of ["kindly ship", "ship"])
    assert.equal(typeof select("Merge #7, kindly ship #8", "kindly ship #8", effect), "string");
  assertUnrestricted(
    select("Merge #7 but keep #8 open", "but keep #8 open", "open", "preserve"),
    seven,
    "but keep #8 open",
  );
  assert.equal(typeof select("Merge #7 but keep #8 open", "#7 but keep #8 open", "open", "preserve"), "string");
  for (const [effect, allowed] of [
    ["as is", true],
    ["as is until the meeting", false],
    ["as is after lunch", false],
    ["as is pending signoff", false],
  ] as const) {
    for (const verb of ["leave", "please leave", "go ahead and leave"]) {
      const clause = `${verb} #8 ${effect}`;
      assert.equal(
        typeof select(`Merge #7, ${clause}`, clause, effect, "preserve"),
        allowed ? "object" : "string",
        clause,
      );
    }
  }
});

test("only the cited slot of a long report can be selected", () => {
  const refs = Array.from({ length: 32 }, (_, i) => `o/r#${200 - i}`);
  const reports = new Map([[0, refs]]);
  const evidence = merge;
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

test("an independent closing cannot absorb a condition or a withdrawal", () => {
  for (const closing of [
    "Thanks!",
    "Cancel that.",
    "Remove the fee.",
    "Pending approval.",
    "After lunch.",
    "Not now.",
    "If approved.",
  ]) {
    const expected = closing === "Thanks!" ? "object" : "string";
    const action = "Yes, merge";
    assert.equal(typeof resolveChoice(`${action} #7. ${closing}`, seven, { action, closing }), expected, closing);
    assert.equal(typeof resolveChoice(`Merge the first, ${closing}`, seven, { closing }), expected, closing);
  }
});

test("an action may repeat its exact target but cannot omit conditions or substitute a different PR", () => {
  for (const [short, target] of [
    ["Yes, merge", "#7."],
    ["Go ahead and merge", "#7"],
    ["Ok, merge", "7"],
    ["Sure, land", "#7"],
    ["Approved, merge", "o/r#7"],
    ["Definitely, please merge", "#7."],
    ["I’m happy with that — go ahead and land", "#7"],
    ["Merge", "o/r#7"],
    ["Land", "https://github.com/o/r/pull/7"],
    ["Please merge", "PR #7"],
  ] as const) {
    const text = `${short} ${target}`;
    for (const action of [short, text])
      assertUnrestricted(resolveChoice(text, seven, { action, operation: short.split(" ").at(-1) }), seven, text);
  }
  assert.equal(typeof resolveChoice("Yes, #7.", seven, { action: "Yes" }), "string");
  for (const action of ["Yes, tomorrow merge", "Yes, if approved, merge", "Yes, do not merge"])
    assert.equal(typeof resolveChoice(`${action} #7.`, seven, { action }), "string", action);
  for (const prefix of ["Go ahead after lunch and", "Only after signoff,", "I object,", "Tomorrow,"])
    assert.equal(typeof resolveChoice(`${prefix} merge #7`, seven, { action: "merge" }), "string", prefix);
  for (const short of ["Do not merge", "Hold until Friday, then merge"]) {
    const text = `${short} #7`;
    for (const action of [short, text])
      assert.equal(typeof resolveChoice(text, seven, { action, operation: "merge" }), "string", text);
  }
  for (const text of ["Land 7:30", "Land other/repo#7"]) {
    assert.equal(typeof resolveChoice(text, seven), "string", text);
    assert.throws(() => resolveChoice(text, seven, { action: text, operation: "Land" }), InvalidDecision);
  }
  for (const text of ["Merge other/repo#7", "Land https://github.com/other/repo/pull/7 now"])
    assert.equal(typeof resolveChoice(text, seven, {}, seven), "string", text);
});

test("a redundant literal subject and action bind the same choice, not a new selector", () => {
  const text = "Yes, merge #7.";
  const proof = { action: "Yes, merge", operation: "merge" };
  const request = new Set(seven);
  const plain = annotations(proof, request, text);
  const withSubject = (quote: string, reply = text) =>
    annotations({ ...proof, action: reply, subject: { quote, kind: "one" } }, request, reply);
  for (const quote of ["#7", "merge #7", text]) assert.deepEqual(withSubject(quote), plain);
  assert.throws(() => withSubject("#8", "Yes, merge #8."), InvalidDecision);
  assert.throws(
    () =>
      annotations(
        { ...proof, subject: { quote: "after lunch #7", kind: "one" } },
        request,
        "Yes, merge after lunch #7",
      ),
    InvalidDecision,
  );
  assert.throws(() => withSubject("#7 after lunch", "Yes, merge #7 after lunch."), InvalidDecision);
});

test("a quoted operation still needs an unambiguous target", () => {
  const instruction = { action: "Please integrate", operation: "integrate" };
  const text = "Please integrate 7";
  assertUnrestricted(resolveChoice(text, seven, instruction), seven, text);
  for (const target of ["7:30", "7 pm", "7pm", "7.5", "#7 when approved", "#8"])
    assert.equal(typeof resolveChoice(`Please integrate ${target}`, seven, instruction), "string", target);
  assert.throws(() => resolveChoice("Do not integrate #7", seven, instruction), InvalidDecision);
});

test("agreement cannot replace or widen the person's numeric choice", () => {
  for (const text of [
    "Merge #7",
    "Please merge #7",
    "Merge PR7 please",
    "Merge (#7), please!",
    "Could you land 7?",
    "Please land 7",
    "#7, again #7",
    "Please merge o/r#7.",
    "Land https://github.com/o/r/pull/7 now",
  ]) {
    for (const guess of [eight, both]) assert.equal(typeof resolveChoice(text, guess), "string", text);
  }
});

test("a mixed instruction cannot silently become a list, nor a list become a subset", () => {
  const answer = { action: "Yes to that one", roles: { "o/r#7": "excluded" } };
  const reply = "Yes to that one, not https://github.com/o/r/pull/7.";
  assertUnrestricted(resolveChoice(reply, eight, answer), eight, reply);
  const except = { group: true, roles: { ...selected, "o/r#7": "excluded" } };
  assertUnrestricted(resolveChoice("Land both except 7", eight, except), eight, "group exception");
  assertUnrestricted(resolveChoice("Merge #7 and #8 please", both, { roles: selected }), both, "polite list");
  const partial = { roles: selected, timings: { "o/r#8": "after 2 days" } };
  for (const text of ["Land 7 and 8 after 2 days", "Land 7 now, 8 after 2 days"])
    assert.equal(typeof resolveChoice(text, both, partial), "string", text);
  for (const [text, guess] of [
    ["Merge #7, #8 stays open", both],
    ["Merge #7 and #8 within 8 days", both],
    ["Merge the first one within 8 days", eight],
    ["Merge #7 but leave #8 open", eight],
    ["Merge #7 but leave #8 open", both],
    ["Merge #7 and #8", seven],
    ["Land both except 7", both],
    ["Land both but 7 only at ccccccc", both],
  ] as const) {
    assert.equal(typeof resolveChoice(text, guess), "string", text);
  }
});

test("an unreported clock matching another PR cannot release the scheduled PR", () => {
  const clocks = [
    "8 pm",
    "8pm",
    "8:30pm",
    "8:30 pm",
    "20:00",
    "8 tonight",
    "8:30pmPT",
    "8pmPT",
    "8\u202fPM",
    "8PT",
    "8p",
  ];
  for (const clock of [
    ...clocks.map((time) => `${time}, #8`),
    "8 tonight, PR 8",
    "8 tonight, PR\u202f8",
    "8 tonight, 8",
  ]) {
    const text = `Land #7 at ${clock} now`;
    assert.equal(typeof resolveChoice(text, both, { roles: selected, immediate: { "o/r#8": "now" } }), "string", text);
  }
});

test("a bare hour cannot pass as a selected or excluded PR", () => {
  for (const role of ["selected", "excluded"]) {
    for (const text of ["Land #7 at 8 tonight", "Land 7 at 8 tonight", "Land 7 at 8 PT"]) {
      const roles = { ...selected, "o/r#8": role };
      assert.equal(typeof resolveChoice(text, role === "selected" ? both : seven, { roles }), "string", text);
    }
  }
});

test("repeating an explicit reference does not introduce a clock", () => {
  for (const refs of [
    "#8, starting with #8",
    "#8, starting with #7",
    "#8, starting with PR 8",
    "PR 8, starting with PR 8",
    "PR\u202f8, starting with PR\u202f8",
  ]) {
    assertUnrestricted(resolveChoice(`Land #7 and ${refs}`, both, { roles: selected }), both, refs);
  }
});

test("a corroborated clock binds its full time only to the selected PR", () => {
  for (const timing of ["at 8 pm", "at 8pm", "at 8:30pm", "at 8:30 pm"]) {
    const result = resolveChoice(`Merge #7 ${timing}`, seven, { timings: { "o/r#7": timing } });
    assert.ok(typeof result !== "string", timing);
    assert.deepEqual(result.restrictions, { "o/r#7": { timing: hashId([timing], 64), pin: null } });
  }
});

test("implicit commands retain qualifiers omitted by every reader", () => {
  assertUnrestricted(resolveChoice("Merge", seven, {}, seven), seven, "Merge");
  for (const subject of ["the fourth", "the fourth please", "the fourth revision"]) {
    assert.equal(resolveChoice(`Merge ${subject}`, seven, {}, seven), "report-target", subject);
  }
  for (const subject of ["it", "the first one", "the PR", "the reviewed update", "the revision"]) {
    const text = `Merge ${subject}`;
    const claim =
      subject === "the first one"
        ? {}
        : {
            subject: {
              quote: subject,
              kind: subject.includes("reviewed") || subject.includes("revision") ? "revision" : "one",
            },
          };
    for (const tail of ["", " tomorrow"]) {
      const result = resolveChoice(text + tail, seven, claim, seven);
      assert.ok(typeof result !== "string", text + tail);
      assert.equal(result.restrictions["o/r#7"]?.timing, tail ? hashId(["tomorrow"], 64) : null, text + tail);
    }
    assert.equal(typeof resolveChoice(`${text} after an hour and a half`, seven, claim, seven), "string", text);
  }
});

test("a group restriction applies even without a numbered target", () => {
  for (const subject of ["both PRs", "green PRs", "all green PRs", "the first two"]) {
    for (const tail of ["", " tomorrow", " after an hour"]) {
      const text = `Merge ${subject}${tail}`;
      const claim =
        subject === "the first two"
          ? {}
          : { subject: { quote: subject, kind: subject.startsWith("both") ? "pair" : "all" } };
      if (tail) assert.equal(typeof resolveChoice(text, both, claim), "string", text);
      else assertUnrestricted(resolveChoice(text, both, claim), both, text);
    }
  }
});

test("an incidental number matching the sole proposal cannot confirm an unrestricted merge", () => {
  for (const text of [
    "Land it after 8 tonight",
    "Land it around 8 PT",
    "Land it in slot 8",
    "Land 8 PT",
    "Land 8 Pacific time",
  ]) {
    assert.equal(typeof resolveChoice(text, eight, {}, eight), "string", text);
  }
});

test("a matching pin does not account for an unrelated qualifier", () => {
  const pin = "ccccccc";
  const pinned = (text: string, ref: string) =>
    resolveChoice(text, [ref], { roles: { [ref]: "pinned" }, pins: { [ref]: pin } }, [ref]);
  for (const text of ["Land 8 at ccccccc", "Land #8 at ccccccc"]) {
    const result = pinned(text, "o/r#8");
    assert.ok(typeof result !== "string", text);
    assert.deepEqual(result.restrictions["o/r#8"], { pin: hashId([pin], 64), timing: null });
  }
  for (const text of ["Land #8 after lunch at ccccccc", "Land 8 PT at ccccccc"])
    assert.equal(typeof pinned(text, "o/r#8"), "string", text);
  const reply = `Yes, only at ${pin}`;
  for (const text of [`${reply} tomorrow`, `Yes, after an hour only at ${pin}`, `${reply} if authorized`])
    assert.equal(typeof pinned(text, "o/r#7"), "string", text);
});

test("every selected reference accounts for exactly its quoted immediate direction without a delayed sibling", () => {
  for (const [text, choice, quote, allowed] of [
    ["Merge 8 immediately", eight, "immediately", true],
    ["Merge #8 immediately", eight, "immediately", true],
    ["Merge 7 and 8 right now", both, "right now", true],
    ["Merge 8 immediately after lunch", eight, "immediately", false],
    ["Merge #8 immediately after lunch", eight, "immediately", false],
    ["Land PR 8 immediately after lunch", eight, "immediately", false],
    ["Merge o/r#8 immediately after lunch", eight, "immediately", false],
    ["Ship https://github.com/o/r/pull/8 immediately after lunch", eight, "immediately", false],
    ["Merge #7 and #8 right now if green", both, "right now", true],
    ["Merge #7 when CI passes", seven, undefined, true],
    ["Merge #7 when CI is passing", seven, undefined, true],
    ["Merge #7 when all checks pass", seven, undefined, true],
    ["Merge #7 when all checks pass and I approve", seven, undefined, false],
    ["Merge the PR tonight", seven, undefined, false],
    ["Merge the docs PR once I approve", seven, undefined, false],
    ["Merge the first PR in the first report", seven, undefined, true],
    ["Merge the first PR in the first report once I approve", seven, undefined, false],
    ["Merge the first one in the first report", seven, undefined, true],
    ["Merge the first one in the first report once I approve", seven, undefined, false],
    ["Merge #7 after CI passes", seven, undefined, true],
    ["Merge #7 after CI passes and I approve", seven, undefined, false],
    ["Merge the docs PR after lunch", seven, undefined, false],
    ["Merge 8 once checks pass", eight, undefined, true],
    ["Merge #7 when CI passes after lunch", seven, undefined, false],
    ["Merge 8 once checks pass and I approve", eight, undefined, false],
    ["Merge 8 after lunch", eight, "after lunch", false],
    ["Merge PR 8 after lunch", eight, undefined, false],
    ["After lunch, merge #8", eight, undefined, false],
    ["Tomorrow merge 8", eight, undefined, false],
    ["After lunch, merge #7 and #8 right now", both, "right now", false],
    ["Merge 8 not now", eight, "not now", false],
    ["Merge 8 immediately if approved", eight, "immediately", false],
    ["Merge 7 tomorrow, 8 right now", both, "right now", false],
  ] as const) {
    const roles = Object.fromEntries(choice.map((ref) => [ref, "selected"]));
    const immediate = quote && Object.fromEntries(choice.map((ref) => [ref, quote]));
    const checks = [
      "if green",
      "when CI passes",
      "when CI is passing",
      "when all checks pass",
      "after CI passes",
      "once checks pass",
    ].find((quote) => text.includes(quote));
    const result = resolveChoice(text, choice, { roles, immediate, checks });
    if (allowed) assertUnrestricted(result, choice, text);
    else assert.equal(typeof result, "string", text);
  }
});
