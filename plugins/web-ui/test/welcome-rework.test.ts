import assert from "node:assert/strict";
import test from "node:test";
import { harness, runtimeConfig, settle, stubMotion } from "./deep-link-boot-fixture.ts";

const page = {
  jobs: [
    {
      icon: "🔔",
      title: "Ping me when a retail buyer replies about the pilot",
      trigger: "On new email",
      needs: ["gmail"],
      prompt: "When a retail buyer replies about our pilot, ping me in Slack.",
      source: "from your goals",
    },
    {
      icon: "📝",
      title: "Draft the monthly investor update",
      trigger: "1st of each month",
      needs: [],
      prompt: "Draft our monthly investor update from this month's metrics.",
    },
  ],
  bots: [
    {
      name: "Closer",
      emoji: "🛍️",
      mandate: "Turn the retail pilots into signed contracts.",
      owns: ["Drafts replies when a buyer emails", "Preps you before every buyer call", "Chases quiet threads"],
      prompt: "You are Closer. You own turning Harbor Line's retail pilots into signed contracts.",
    },
  ],
  apps: [
    {
      title: "Pilot tracker",
      description: "Stage, next step and owner for each retail pilot.",
      kind: "tracker",
      prompt: "Build a QM app for Harbor Line: a pilot tracker behind team sign-in.",
    },
  ],
  code: { title: "Fix the flaky signup test and open a PR", prompt: "Fix the flaky signup test and open a PR." },
};

const cron = {
  id: "c1",
  ownerScopeId: "personal:tester",
  owner: "tester",
  title: "Morning brief",
  schedule: { cron: "0 8 * * 1-5", timezone: "America/Los_Angeles" },
  enabled: true,
  createdAt: 1,
};

const click = async (selector: string, text = "") => {
  const target = [...document.querySelectorAll<HTMLElement>(selector)].find((el) => el.textContent!.includes(text));
  assert.ok(target, `${selector} ${text}`);
  target.click();
  await new Promise((resolve) => setTimeout(resolve, 40));
};

test("the reworked welcome shows a company's jobs, bots and apps: an app fills the composer, a job waiting on an app asks to connect it, an answer about chat platforms is saved, and a bot opens New bot filled in", async () => {
  const posted: Array<[string, unknown]> = [];
  const h = await harness({
    path: "/",
    listSessions: [],
    api: (path, init) => {
      if (path === "/me")
        return Response.json({
          user: "tester",
          personalScope: "personal:tester",
          org: "test",
          displayName: "Maya Chen",
          companyName: "Harbor Line",
          permissions: ["owner", "welcome_rework"],
          welcome: { activities: [], apps: {}, page },
        });
      if (path === "/api/composio/slack") return Response.json({ connected: false, workspaceInstalled: false });
      if (path === "/api/crons")
        return Response.json({
          crons: [
            cron,
            { ...cron, id: "c2", title: "Kickoff", schedule: { firstFireAt: 1 }, enabled: false, lastFiredAt: 2 },
          ],
        });
      if (path === "/api/personas") return Response.json({ personas: [] });
      if (init?.method === "POST" && ["/api/chat-platform-requests", "/api/crons/c1/disable"].includes(path)) {
        posted.push([path, init.body ? JSON.parse(String(init.body)) : null]);
        return Response.json({ saved: true });
      }
      return path.startsWith("/api/runtime-config") ? Response.json(runtimeConfig) : undefined;
    },
  });
  const restoreMotion = stubMotion();
  try {
    h.releaseSessions();
    await h.boot();
    const text = () =>
      h
        .mainText()
        .split("\n")
        .flatMap((line) => line.trim() || [])
        .join(" ");
    await settle(() => text().includes("Closer") && text().includes("Morning brief") && text().includes("Gmail"));
    for (const shown of [
      "Hi Maya!",
      "Add QM to Harbor Line’s Slack",
      "Set up for you",
      "Morning briefWeekdays at 8:00 AM·",
      "More recurring jobs for Harbor Line",
      "On new email· Gmail·from your goals",
      "Bots and apps for Harbor Line",
      "QM also writes code in your repo, like fix the flaky signup test and open a PR.",
      "Connect your accounts",
      "Invite your team",
      "QM is also on Mac, where it can use your computer, and iPhone.",
    ])
      assert.ok(text().includes(shown), shown);
    for (const hidden of ["Where to start", "Microsoft Teams", "Kickoff"]) assert.ok(!text().includes(hidden), hidden);
    assert.equal(document.querySelector<HTMLTextAreaElement>(".composer-input")!.value, "");

    await click("qm-welcome-jobs .welcome-row", "retail buyer");
    assert.ok(text().includes("Connect Gmail to turn this on."));
    assert.equal(document.querySelector<HTMLTextAreaElement>(".composer-input")!.value, "");
    await click(".welcome-app", "Pilot tracker");
    assert.equal(document.querySelector<HTMLTextAreaElement>(".composer-input")!.value, page.apps[0]!.prompt);
    assert.ok(!h.requests.includes("/api/turn"));

    await click("qm-welcome-chat-platform button", "Not on Slack?");
    assert.ok(text().includes("Where does Harbor Line work together?"));
    document.querySelector<HTMLInputElement>("qm-welcome-chat-platform input")!.value = " Discord ";
    document.querySelector<HTMLFormElement>("qm-welcome-chat-platform form")!.requestSubmit();
    await settle(() => text().includes("Thanks. We’ve noted Discord."));
    await click("qm-welcome-setup .cron-switch");
    await settle(() => posted.length === 2);
    assert.deepEqual(posted, [
      ["/api/chat-platform-requests", { platform: "Discord" }],
      ["/api/crons/c1/disable", null],
    ]);

    const entries = history.length;
    await click(".welcome-bot", "Closer");
    await settle(() => Boolean(document.querySelector(".new-bot-form")));
    assert.equal(history.length, entries + 1);
    const field = (name: string) => document.querySelector<HTMLInputElement>(`.new-bot-form [name="${name}"]`)!.value;
    assert.deepEqual(
      [location.pathname, field("name"), field("description"), field("instructions")],
      ["/bots/new", "Closer", page.bots[0]!.mandate, page.bots[0]!.prompt],
    );
    assert.deepEqual(
      [...document.querySelectorAll('.bot-new-jobpick[aria-pressed="true"]')].map((job) => job.textContent!.trim()),
      page.bots[0]!.owns,
    );
    assert.ok(text().includes("Jobs it could take on"));
    assert.ok(text().includes("It sets up these 3 jobs in its first chat."));
  } finally {
    await h.close();
    restoreMotion();
  }
});
