import assert from "node:assert/strict";
import test from "node:test";
import { harness, SESSION, settle } from "./deep-link-boot-fixture.ts";

async function meetingsPage(opts: {
  desktop?: object;
  meetings?: number;
}): Promise<{ offers: string[]; text: string }> {
  const h = await harness({
    path: "/meetings",
    listSessions: Array.from({ length: opts.meetings ?? 0 }, (_, i) => ({
      ...SESSION,
      id: `m${i}`,
      meetingId: `m${i}`,
    })),
    api: (path) => (path === "/api/meetings" ? Response.json({ enabled: true }) : undefined),
  });
  if (opts.desktop) Object.assign(window, { qmDesktop: opts.desktop });
  try {
    h.releaseSessions();
    await h.boot();
    await settle(() => document.querySelectorAll(".meetings-page .chat-row-open").length === (opts.meetings ?? 0));
    await settle(() => /meetings yet|Mac/.test(h.mainText()) || Boolean(opts.meetings));
    const offers = [...document.querySelectorAll(".meetings-page a")].filter((a) => /Mac/.test(a.textContent!));
    return {
      offers: offers.map((a) => `${a.textContent!.trim()} → ${a.getAttribute("href")}`),
      text: h.mainText(),
    };
  } finally {
    Reflect.deleteProperty(window, "qmDesktop");
    await h.close();
  }
}

test("a browser gets one offer of the Mac app on the meetings page", async () => {
  assert.deepEqual((await meetingsPage({})).offers, ["Download for Mac → /api/desktop/download"]);
  assert.deepEqual((await meetingsPage({ meetings: 1 })).offers, ["Get the Mac app → /api/desktop/download"]);
});

test("the desktop app is never offered the Mac app, even one too old to record", async () => {
  const old = await meetingsPage({ desktop: {} });
  assert.deepEqual(old.offers, []);
  assert.match(old.text, /Recording needs a newer QM for Mac/);
  const meetings = {
    start: async () => ({ path: "" }),
    stop: async () => {},
    state: async () => ({ recording: false }),
    onState: () => {},
  };
  const current = await meetingsPage({ desktop: { meetings } });
  assert.deepEqual(current.offers, []);
  assert.match(current.text, /Press Record to start one/);
});
