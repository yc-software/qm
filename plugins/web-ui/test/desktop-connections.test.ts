import assert from "node:assert/strict";
import test from "node:test";
import { harness, settle } from "./deep-link-boot-fixture.ts";

test("settings lists popular apps from the first catalog page while the rest load", async () => {
  let release = (): void => {};
  const rest = new Promise<void>((resolve) => (release = resolve));
  const page = (id: string, nextCursor: string | null) => Response.json({ items: [{ id, name: id }], nextCursor });
  const toolkits = (path: string) =>
    path.includes("cursor=2") ? rest.then(() => page("notion", null)) : page("gmail", "2");
  const h = await harness({
    path: "/settings/connections",
    welcome: true,
    api: (path) => (path.startsWith("/api/composio/toolkits") ? toolkits(path) : undefined),
  });
  h.releaseSessions();
  await h.boot();
  const names = () => [...document.querySelectorAll(".connection-picker-name")].map((name) => name.textContent);
  await settle(() => names().length > 0);
  assert.deepEqual(names(), ["gmail"]);
  release();
  await settle(() => names().length > 1);
  assert.deepEqual(names(), ["gmail", "notion"]);
  await h.close();
});

test("desktop connection buttons hand off before creating authorization state", async () => {
  const h = await harness({ path: "/settings/connections", welcome: true });
  const fetchBefore = globalThis.fetch;
  const browserUrls: string[] = [];
  const authorized: string[] = [];
  globalThis.fetch = async (input, init) => {
    if (String(input).includes("/authorize")) authorized.push(String(input));
    return fetchBefore(input, init);
  };
  try {
    Object.assign(window, {
      qmDesktop: {
        openBrowser: async (url: string) => {
          browserUrls.push(url);
        },
      },
    });
    h.releaseSessions();
    await h.boot();
    const slack = document.querySelector("qm-slack-account")!;
    assert.ok(slack);
    (slack as unknown as { connect(): Promise<void> }).connect();
    const apps = document.querySelector("qm-onboarding-welcome")!;
    assert.ok(apps);
    await (apps as unknown as { authorize(service: { id: string; name: string }): Promise<void> }).authorize({
      id: "gmail",
      name: "Gmail",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(browserUrls, ["/settings/connections?connect=slack", "/settings/connections?connect=gmail"]);
    assert.deepEqual(authorized, []);
    assert.equal(sessionStorage.getItem("qm-slack-account"), null);
    assert.equal(sessionStorage.getItem("qm-connection-return:test:tester"), null);
  } finally {
    Reflect.deleteProperty(window, "qmDesktop");
    globalThis.fetch = fetchBefore;
    await h.close();
  }
});

test("the browser starts the connect flow the desktop app handed off", async () => {
  const bodies: string[] = [];
  const h = await harness({
    path: "/settings/connections?connect=gmail&replaces=ca_old",
    welcome: true,
    api: (path, init) => void (path === "/api/composio/authorize" && bodies.push(String(init?.body))),
  });
  h.releaseSessions();
  await h.boot();
  await settle(() => bodies.length > 0);
  assert.equal(document.querySelector(".sidebar, .connection-picker"), null);
  const lookups = h.requests.filter((path) => path.startsWith("/api/composio/toolkits"));
  assert.deepEqual(
    lookups.map((path) => new URL(path, location.href).searchParams.get("toolkit")),
    ["gmail"],
  );
  assert.equal(JSON.parse(bodies[0]!).toolkit, "gmail");
  assert.equal(JSON.parse(sessionStorage.getItem("qm-connection-return:test:tester")!).replaces, "ca_old");
  assert.equal(location.search, "");
  await h.close();
});

test("an unavailable app offers a path back to connections without starting another app", async () => {
  const h = await harness({ path: "/settings/connections?connect=granola" });
  try {
    await h.boot();
    await settle(() => Boolean(document.querySelector('[role="alert"] a')));
    assert.equal(document.querySelector('[role="alert"] a')?.getAttribute("href"), "/settings/connections");
    assert.equal(h.requests.includes("/api/composio/authorize"), false);
  } finally {
    await h.close();
  }
});
