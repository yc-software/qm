import assert from "node:assert/strict";
import test from "node:test";
import { resourceResults, matchBots, matchResources } from "../src/search-resources.ts";

test("bots match by name before description and link to their bot page", () => {
  const bots = [
    { id: "b1", name: "Helper", description: "Runs QM dev chores" },
    { id: "b2", name: "QM Dev", description: "Builds things" },
    { id: "b3", name: "Writer", description: "Drafts posts" },
  ];
  const result = matchBots(bots, "qm dev", "/chat");
  assert.deepEqual(
    result.hits.map((hit) => [hit.title, hit.href]),
    [
      ["QM Dev", "/chat/bots/b2"],
      ["Helper", "/chat/bots/b1"],
    ],
  );
  assert.equal(result.named, true);
  assert.equal(matchBots(bots, "chores", "/chat").named, false);
});

test("compact server results link to each resource without downloading lists", () => {
  const result = resourceResults(
    {
      hits: [
        { id: "skill/1", kind: "skills", title: "Review", snippet: "Changes" },
        { id: "cron1", kind: "crons", title: "Daily", snippet: "Digest" },
        { id: "app1", kind: "apps", title: "Sales", snippet: "Tracker" },
        { id: "group:team", kind: "contexts", title: "Team", snippet: "Group" },
        { id: "hook1", kind: "webhooks", title: "Review", snippet: "GitHub" },
        { id: "7", kind: "memory", title: "Prefers tea", snippet: "" },
      ],
      failed: ["crons"],
    },
    "/chat",
  );
  assert.deepEqual(
    result.hits.map((hit) => hit.href),
    [
      "/chat/skills/skill%2F1",
      "/chat/crons/cron1",
      "/chat/apps/app1",
      "/chat/contexts?scope=group%3Ateam",
      "/chat/webhooks/hook1",
      "/chat/memory?fact=7",
    ],
  );
  assert.deepEqual(result.failed, ["Crons"]);
  assert.equal(matchResources(result.hits, "review skills").length, 1);
});
