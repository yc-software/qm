import assert from "node:assert/strict";
import test from "node:test";
import { harness, runtimeConfig, SESSION, settle, stubMotion } from "./deep-link-boot-fixture.ts";
import { welcomeActivities } from "../src/welcome-ideas.ts";

const idea = (id: string, icon: string, title: string) => ({ id, icon, title, prompt: title });

test("a new person sees their company's seeded activities, only apps they connected themselves add theirs, and a click sends it as their first message", async () => {
  const welcome = {
    activities: [
      { ...idea("crm", "📇", "Build a tracker for the harbor pilots we are courting"), source: "from your goals" },
      idea("outreach", "✉️", "Draft notes to last week's demo attendees"),
    ],
    apps: {
      gmail: [{ ...idea("g1", "📥", "Find the pilot replies I still owe"), replaces: "outreach" }],
      slack: [idea("s1", "💬", "Summarize the channels I missed")],
    },
  };
  const me = {
    displayName: "Maya Lin",
    companyName: "Harbor Line",
    teammate: "Omar Haddad",
    welcome,
    suggestedActivitiesGeneration: true,
  };
  const h = await harness({
    path: "/",
    listSessions: [],
    connectionReturn: true,
    api: (path) => {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", permissions: [], ...me });
      if (path === "/api/turn") return Response.json({ status: "queued" });
      return path.startsWith("/api/runtime-config") ? Response.json(runtimeConfig) : undefined;
    },
  });
  const restoreMotion = stubMotion();
  try {
    h.releaseSessions();
    await h.boot();
    const rows = () =>
      [
        ...document.querySelectorAll(
          "qm-onboarding-welcome .suggested-activity-row:not(.is-leaving) .suggested-activity",
        ),
      ].map((row) => row.textContent!.replace(/\s+/g, " ").trim());
    for (let i = 0; i < 100 && !rows()[0]?.includes("Gmail"); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(h.mainText(), /Hi Maya!\s*Welcome to QM/);
    assert.ok(document.querySelector("qm-onboarding-welcome .welcome-start > .welcome-composer .composer-input"));
    assert.equal(document.querySelector(".chat-bottom-dock .composer-input"), null);
    assert.deepEqual(
      rows().map((row) => row.replace(/^\S+ /, "")),
      [
        "Find the pilot replies I still owe from Gmail",
        "Build a tracker for the harbor pilots we are courting from your goals",
      ],
    );
    assert.match(h.mainText(), /Connect your accounts/);
    assert.doesNotMatch(h.mainText(), /Connect your apps/);
    const link = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>(".welcome-what button")].find((button) =>
        button.textContent!.includes(label),
      )!;
    link("What is this?").click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const about = document.querySelector("qm-welcome-about")!.textContent!.replace(/\s+/g, " ");
    for (const shown of ["What is this?", "@qm make me a CRM", "A virtual employee in Slack", "Agent swarms"])
      assert.ok(about.includes(shown), shown);
    const scenes = () => document.querySelector("qm-welcome-about .W-figs")!.textContent!.replace(/\s+/g, " ");
    for (const shown of ["Maya", "Omar", "Harbor Line /", "claims.harborline.apps"])
      assert.ok(scenes().includes(shown), shown);
    assert.doesNotMatch(scenes(), /Tidewater|tidewater|\bDev\b/);
    assert.equal(rows().length, 0);
    link("Back to welcome").click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(document.querySelector("qm-welcome-about"), null);
    assert.equal(rows().length, 2);
    document.querySelector<HTMLButtonElement>("qm-onboarding-welcome .suggested-activity")!.click();
    await settle(() => h.requests.includes("/api/turn") && !document.querySelector("qm-onboarding-welcome"));
    assert.ok(h.requests.includes("/api/turn"));
    assert.equal(document.querySelector("qm-onboarding-welcome"), null);
    assert.match(h.mainText(), /Find the pilot replies I still owe/);
    assert.equal(document.querySelector<HTMLTextAreaElement>(".chat-bottom-dock .composer-input")!.value, "");
  } finally {
    await h.close();
    restoreMotion();
  }
});

test("activities from the app a person just connected are marked new and none of the company's are dropped", () => {
  const activities = ["a", "b", "c", "d", "e"].map((id) => idea(id, "📌", `Idea ${id}`));
  const apps = { gmail: [idea("g1", "📥", "From mail")] };
  const shown = welcomeActivities({ activities, apps }, [{ id: "gmail", name: "Gmail" }], "gmail");
  assert.deepEqual(
    shown.activities.map((activity) => [activity.id, activity.source]),
    [
      ["g1", "from Gmail"],
      ["a", undefined],
      ["b", undefined],
      ["c", undefined],
      ["d", undefined],
      ["e", undefined],
    ],
  );
  assert.deepEqual([...shown.fresh], ["g1"]);
});

test("/onboard shows the welcome to a person who already has conversations, with their linked Slack's ideas", async () => {
  const welcome = {
    activities: [idea("crm", "📇", "Build a tracker for the harbor pilots")],
    apps: { slack: [idea("s1", "💬", "Summarize the channels I missed")] },
  };
  const h = await harness({
    path: "/onboard",
    listSessions: [{ ...SESSION, createdAt: 1 }],
    api: (path) => {
      if (path === "/me")
        return Response.json({
          user: "tester",
          personalScope: "personal:tester",
          org: "test",
          permissions: [],
          welcome,
        });
      if (path === "/api/composio/slack") return Response.json({ connected: true, workspaceInstalled: true });
      return path.startsWith("/api/runtime-config") ? Response.json(runtimeConfig) : undefined;
    },
  });
  const restoreMotion = stubMotion();
  try {
    h.releaseSessions();
    await h.boot();
    assert.ok(h.sessionsState.list.length > 0);
    for (let i = 0; i < 100 && !h.mainText().includes("from Slack"); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(h.mainText(), /Welcome to QM!\s*What is this\?\s*Where to start/);
    assert.match(h.mainText(), /Summarize the channels I missed\s*from Slack/);
    assert.equal(location.pathname, "/");
  } finally {
    await h.close();
    restoreMotion();
  }
});
