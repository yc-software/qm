import { test } from "node:test";
import assert from "node:assert/strict";
import {
  channelPath,
  deepLinkPath,
  fileLinkTarget,
  hashTarget,
  parseDeepLink,
  sessionLink,
  sessionLinkTarget,
} from "../src/deep-link.ts";

test("chats view with an active session is addressed by /s/<id>", () => {
  assert.equal(deepLinkPath("", "chats", "abc-123"), "/s/abc-123");
});

test("a uuid session round-trips through /s/<uuid>", () => {
  const uuid = "fd8f1b46-4445-4912-8871-9b9f8690107f";
  assert.equal(deepLinkPath("", "chats", uuid), `/s/${uuid}`);
  assert.deepEqual(parseDeepLink("", `/s/${uuid}`, ""), { view: "chats", session: uuid, item: null });
});

test("legacy ?session= links still parse", () => {
  assert.deepEqual(parseDeepLink("", "/", "?session=s1"), { view: null, session: "s1", item: null });
});

test("chats view with no session yields the bare root", () => {
  assert.equal(deepLinkPath("", "chats", null), "/");
});

test("non-chat views are path-addressed regardless of any session", () => {
  assert.equal(deepLinkPath("", "webhooks", null), "/webhooks");
  assert.equal(deepLinkPath("", "files", "abc"), "/files");
  assert.equal(deepLinkPath("", "keychain", null), "/keychain");
  assert.equal(deepLinkPath("", "apps", null), "/apps");
});

test("the contexts view carries its open scope", () => {
  assert.equal(deepLinkPath("", "contexts", null, "channel:C1"), "/contexts?scope=channel%3AC1");
});

test("a channel has its own address, by id when the id is plain and by scope otherwise", () => {
  const chats = { view: "chats", session: null, item: null };
  assert.equal(channelPath("", "channel:C1"), "/channel/C1");
  assert.equal(channelPath("/web-ui/", "channel:C1"), "/web-ui/channel/C1");
  assert.equal(channelPath("", "group:G1"), "/channel?scope=group%3AG1");
  assert.equal(channelPath("", "channel:19:a@thread.v2"), "/channel?scope=channel%3A19%3Aa%40thread.v2");
  assert.deepEqual(parseDeepLink("", "/channel/C1", ""), { ...chats, channel: "channel:C1" });
  assert.deepEqual(parseDeepLink("/web-ui", "/web-ui/channel", "?scope=group%3AG1"), { ...chats, channel: "group:G1" });
  assert.deepEqual(parseDeepLink("", "/channel", ""), chats);
});

test("a non-root base is prefixed, with or without its trailing slash", () => {
  assert.equal(deepLinkPath("/web-ui/", "webhooks", null), "/web-ui/webhooks");
  assert.equal(deepLinkPath("/web-ui/", "crons", null), "/web-ui/crons");
  assert.equal(deepLinkPath("/web-ui", "chats", "s1"), "/web-ui/s/s1");
});

test("session ids are URI-encoded", () => {
  assert.equal(deepLinkPath("", "chats", "a b&c"), "/s/a%20b%26c");
});

test("parseDeepLink reads the view from the path", () => {
  assert.deepEqual(parseDeepLink("", "/webhooks", ""), { view: "webhooks", session: null, item: null });
  assert.deepEqual(parseDeepLink("", "/crons", ""), { view: "crons", session: null, item: null });
  assert.deepEqual(parseDeepLink("", "/apps", ""), { view: "apps", session: null, item: null });
  assert.deepEqual(parseDeepLink("/web-ui/", "/web-ui/crons", ""), { view: "crons", session: null, item: null });
  assert.deepEqual(parseDeepLink("", "/", "?session=s1"), { view: null, session: "s1", item: null });
});

test("apps links resolve to the Apps view", () => {
  assert.deepEqual(parseDeepLink("/web-ui/", "/web-ui/apps", ""), {
    view: "apps",
    session: null,
    item: null,
  });
  assert.deepEqual(parseDeepLink("", "/", "?view=apps"), { view: "apps", session: null, item: null });
});

test("contexts paths parse directly without legacy project remapping", () => {
  assert.deepEqual(parseDeepLink("", "/contexts/alice", ""), { view: "contexts", session: null, item: "alice" });
  assert.deepEqual(parseDeepLink("/web-ui/", "/web-ui/contexts", "?scope=channel:C0123"), {
    view: "contexts",
    session: null,
    item: null,
  });
  assert.deepEqual(parseDeepLink("", "/contexts", "?scope=group:web-project-p1"), {
    view: "contexts",
    session: null,
    item: null,
  });
  assert.deepEqual(parseDeepLink("", "/projects", ""), { view: "projects", session: null, item: null });
  assert.deepEqual(parseDeepLink("", "/projects/web-project-p1", ""), {
    view: "projects",
    session: null,
    item: "web-project-p1",
  });
  assert.deepEqual(parseDeepLink("", "/", "?view=projects"), { view: "projects", session: null, item: null });
});

test("bot paths open the personas view, and personas links are written as bot paths", () => {
  assert.equal(deepLinkPath("", "personas", null), "/bots");
  assert.equal(deepLinkPath("/web-ui", "personas", null, null, "p-ada"), "/web-ui/bots/p-ada");
  assert.deepEqual(parseDeepLink("", "/bots/p-ada", ""), { view: "personas", session: null, item: "p-ada" });
  assert.deepEqual(parseDeepLink("", "/personas/p-ada", ""), { view: "personas", session: null, item: "p-ada" });
});

test("parseDeepLink degrades a malformed percent-escape to no view instead of throwing", () => {
  assert.deepEqual(parseDeepLink("", "/%E0%A4%A", ""), { view: null, session: null, item: null });
});

test("parseDeepLink still honors legacy ?view= links", () => {
  assert.deepEqual(parseDeepLink("", "/", "?view=crons"), { view: "crons", session: null, item: null });
  assert.deepEqual(parseDeepLink("", "/", "?view=webhooks"), { view: "webhooks", session: null, item: null });
  assert.deepEqual(parseDeepLink("/web-ui/", "/web-ui/", "?view=contexts&scope=channel:C1"), {
    view: "contexts",
    session: null,
    item: null,
  });
});

test("legacy connectors links resolve to the keychain view", () => {
  assert.deepEqual(parseDeepLink("", "/connectors", ""), { view: "keychain", session: null, item: null });
  assert.deepEqual(parseDeepLink("", "/", "?view=connectors"), { view: "keychain", session: null, item: null });
});

test("a keychain row is addressed by /keychain/<id> or #<id>", () => {
  assert.deepEqual(parseDeepLink("", "/keychain/doordash", ""), { view: "keychain", session: null, item: "doordash" });
  assert.equal(hashTarget("#cred%201"), "cred 1");
  assert.equal(hashTarget(""), null);
});

test("a cron is addressed by /crons/<id>", () => {
  assert.equal(deepLinkPath("", "crons", null, null, "abc 1"), "/crons/abc%201");
  assert.deepEqual(parseDeepLink("", "/crons/abc%201", ""), { view: "crons", session: null, item: "abc 1" });
  assert.deepEqual(parseDeepLink("/web-ui/", "/web-ui/crons/c1", ""), {
    view: "crons",
    session: null,
    item: "c1",
  });
});

test("an item id is rejected for views that are not addressed that way", () => {
  assert.throws(() => deepLinkPath("", "chats", "s1", null, "x"));
  assert.throws(() => deepLinkPath("", "contexts", null, "channel:C1", "x"));
});

test("only the first two path segments are addressed", () => {
  assert.deepEqual(parseDeepLink("", "/crons/a/b", ""), { view: "crons", session: null, item: "a" });
});

test("sessionLink builds an absolute link under the serving base", () => {
  assert.equal(sessionLink("https://portal.example", "/web-ui/", "s1"), "https://portal.example/web-ui/s/s1");
  assert.equal(sessionLink("http://localhost:8096", "", "s1"), "http://localhost:8096/s/s1");
});

test("/c/<id> is accepted as an alias for /s/<id> (links shared from Slack)", () => {
  assert.deepEqual(parseDeepLink("", "/c/abc-123", ""), { view: "chats", session: "abc-123", item: null });
  assert.deepEqual(parseDeepLink("/web-ui", "/web-ui/c/abc-123", ""), {
    view: "chats",
    session: "abc-123",
    item: null,
  });
});

test("sent and pending email URLs use the same id route shape", () => {
  for (const base of ["", "/web-ui"]) {
    const path = deepLinkPath(base, "inbox", null, null, "96e58b52e75bf97f");
    assert.equal(path, `${base}/inbox/96e58b52e75bf97f`);
    assert.deepEqual(parseDeepLink(base, path, ""), {
      view: "inbox",
      session: null,
      item: "96e58b52e75bf97f",
    });
  }
});

test("in-app session links resolve to the session and optional message seq", () => {
  const origin = "https://qm.example.com";
  assert.deepEqual(sessionLinkTarget(`${origin}/s/abc`, origin, ""), { session: "abc", seq: null });
  assert.deepEqual(sessionLinkTarget(`${origin}/s/abc?seq=12`, origin, ""), { session: "abc", seq: 12 });
  assert.deepEqual(sessionLinkTarget("/ui/s/abc", origin, "/ui"), { session: "abc", seq: null });
  assert.deepEqual(sessionLinkTarget(`${origin}/c/abc`, origin, ""), { session: "abc", seq: null });
  assert.deepEqual(sessionLinkTarget(`${origin}/s/abc?seq=abc`, origin, ""), { session: "abc", seq: null });
});

test("other links are not treated as session links", () => {
  const origin = "https://qm.example.com";
  assert.equal(sessionLinkTarget("https://elsewhere.example.com/s/abc", origin, ""), null);
  assert.equal(sessionLinkTarget(`${origin}/d/my-app/`, origin, ""), null);
  assert.equal(sessionLinkTarget(`${origin}/apps`, origin, ""), null);
  assert.equal(sessionLinkTarget(`${origin}/s/abc`, origin, "/ui"), null);
  assert.equal(sessionLinkTarget("not a url", "null", ""), null);
});

test("in-app file links resolve to the file id", () => {
  const origin = "https://qm.example.com";
  assert.equal(fileLinkTarget(`${origin}/files/doc1`, origin, ""), "doc1");
  assert.equal(fileLinkTarget(`${origin}/files?file=doc1`, origin, ""), "doc1");
  assert.equal(fileLinkTarget("/ui/files?file=doc1", origin, "/ui"), "doc1");
  assert.equal(fileLinkTarget(`${origin}/files`, origin, ""), null);
  assert.equal(fileLinkTarget(`${origin}/s/abc?file=doc1`, origin, ""), null);
  assert.equal(fileLinkTarget("https://elsewhere.example.com/files?file=doc1", origin, ""), null);
});

test("legacy /sessions/<id> links resolve to the session", () => {
  const uuid = "98e9f742-698f-4bd4-aaaa-4f474019fec6";
  assert.deepEqual(parseDeepLink("", `/sessions/${uuid}`, ""), { view: "chats", session: uuid, item: null });
  assert.deepEqual(parseDeepLink("/web-ui", `/web-ui/sessions/${uuid}`, ""), {
    view: "chats",
    session: uuid,
    item: null,
  });
});

test("bot manage deep link round-trips through deepLinkPath and parseDeepLink", () => {
  const path = deepLinkPath("", "personas", null, null, "p-ada", "manage");
  assert.equal(path, "/bots/p-ada/manage");
  assert.deepEqual(parseDeepLink("", path, ""), { view: "personas", session: null, item: "p-ada", sub: "manage" });
});
