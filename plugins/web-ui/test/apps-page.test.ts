import assert from "node:assert/strict";
import test, { after, beforeEach, mock } from "node:test";
import { browserEnv } from "./browser-env.ts";
import type { AppView } from "../src/app-view.ts";

let requests: Array<{ path: string; resolve: (body: unknown, status?: number) => void }> = [];
const { vite, close, dom } = await browserEnv({
  dom: { url: "http://localhost/apps" },
  fetch: (input) => {
    const path = String(input);
    if (path === "/api/contexts") return Promise.resolve(Response.json({ contexts: [] }));
    return new Promise<Response>((resolve) =>
      requests.push({
        path,
        resolve: (body, status) =>
          resolve(typeof body === "string" ? new Response(body) : Response.json(body, { status })),
      }),
    );
  },
});
after(close);
const rasters: string[] = [];
const screens = new Map<HTMLCanvasElement, string>();
Object.assign(globalThis, {
  DOMParser: dom.window.DOMParser,
  XMLSerializer: dom.window.XMLSerializer,
  devicePixelRatio: 2,
  createImageBitmap: async (png: Blob) => ({ width: 448, height: 274, png: await png.text(), close() {} }),
});
let cardWidth = 223.4;
Object.defineProperty(dom.window.HTMLImageElement.prototype, "src", {
  get(this: HTMLImageElement) {
    return this.getAttribute("src");
  },
  set(this: HTMLImageElement, picture: string) {
    this.setAttribute("src", picture);
    queueMicrotask(() => this.onload!(new Event("load")));
  },
});
Object.assign(dom.window.HTMLCanvasElement.prototype, {
  getContext(this: HTMLCanvasElement) {
    return {
      fillRect() {},
      drawImage: (drawn: { src?: string; png?: string }) =>
        drawn.png ? screens.set(this, drawn.png) : rasters.push(drawn.src!),
    };
  },
  toBlob(this: HTMLCanvasElement, done: (png: Blob) => void) {
    done(new Blob([`${this.width}x${this.height}`]));
  },
});

let offscreen: Array<() => void> | undefined;
let nearView: IntersectionObserverCallback = () => {};
const scroll = (target: Element, isIntersecting: boolean): void =>
  nearView(
    [{ isIntersecting, target, boundingClientRect: { width: cardWidth } } as IntersectionObserverEntry],
    {} as IntersectionObserver,
  );
globalThis.IntersectionObserver = class extends IntersectionObserver {
  constructor(inView: IntersectionObserverCallback) {
    super(inView);
    nearView = inView;
  }

  observe(target: Element): void {
    if (offscreen) offscreen.push(() => scroll(target, true));
    else scroll(target, true);
  }
};

let appState: {
  currentView: string;
  viewRenderSeq: number;
  mainEl: HTMLElement | null;
  me: { user: string; personalScope: string; org: string } | null;
};
let renderApps: () => Promise<void>;
let openAppById: (id: string) => void;
let main: HTMLElement;

beforeEach(async () => {
  requests = [];
  document.body.innerHTML = '<div id="app"></div><main></main>';
  main = document.querySelector("main")!;
  vite.moduleGraph.invalidateAll();
  ({ appState } = await vite.ssrLoadModule("/src/shell.ts"));
  ({ renderApps, openAppById } = await vite.ssrLoadModule("/src/apps-page.ts"));
  appState.currentView = "apps";
  appState.mainEl = main;
  appState.me = { user: "tester", personalScope: "personal:tester", org: "test" };
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const request = (path: string) => {
  const found = requests.find((r) => r.path === path);
  assert.ok(found, `requested ${path}`);
  return found;
};
const listedIds = () =>
  [...main.querySelectorAll(".app-row .list-row-title")].map((row) => row.textContent?.trim() ?? "");
const detail = () => main.querySelector(".app-detail-pane");
const loadingDetail = () => Boolean(detail()?.querySelector(".hint")?.textContent?.includes("Loading"));

test("the initial list refresh redraws the list when no detail was opened", async () => {
  const rendering = renderApps();
  await settle();
  assert.match(main.textContent ?? "", /Loading apps…/);
  request("/api/apps").resolve({ apps: [{ id: "app", ownerScopeId: "personal:tester" }] });
  await rendering;
  assert.deepEqual(listedIds(), ["app"]);
});

test("grid cards draw an app's stored thumbnail as a picture while near view and keep the icon for the rest", async () => {
  const rendering = renderApps();
  await settle();
  request("/api/apps").resolve({
    apps: [
      { id: "drawn", ownerScopeId: "personal:tester", thumbnailAt: 5 },
      { id: "plain", ownerScopeId: "personal:tester" },
      { id: "later", ownerScopeId: "personal:tester", thumbnailAt: 6 },
    ],
  });
  await rendering;
  offscreen = [];
  main.querySelector<HTMLButtonElement>('.list-layout-toggle [aria-label="Grid view"]')!.click();
  localStorage.removeItem("qm.apps.layout");
  assert.equal(main.querySelector(".app-card canvas"), null);
  assert.equal(requests.length, 1);
  for (const scrollIn of offscreen) scrollIn();
  offscreen = undefined;
  const card = (id: string) => [...main.querySelectorAll(".app-card")].find((el) => el.textContent?.includes(id))!;
  const [drawn, plain, later] = [card("drawn"), card("plain"), card("later")];
  const screen = drawn.querySelector("canvas")!;
  const laterScreen = later.querySelector("canvas")!;
  request("/api/apps/drawn/thumbnail?at=5").resolve(
    "<style>svg{width:9px}</style><script>steal()</script><b>Drawn&nbsp;app<br>",
  );
  const warned = mock.method(console, "warn", () => {});
  request("/api/apps/later/thumbnail?at=6").resolve({ error: "not_found" }, 404);
  await settle();
  await settle();
  const [reported] = warned.mock.calls.map((call) => String(call.arguments[0]));
  warned.mock.restore();
  assert.ok(
    reported!.startsWith(
      "[handled] web:app_thumbnail: app thumbnail /api/apps/later/thumbnail?at=6 did not draw <- Error: HTTP 404",
    ),
  );
  assert.equal(rasters.length, 1);
  const svg = new DOMParser().parseFromString(
    decodeURIComponent(rasters[0]!.slice("data:image/svg+xml,".length)),
    "image/svg+xml",
  );
  assert.equal(svg.querySelector("parsererror"), null);
  assert.ok(svg.documentElement.getAttribute("style")!.includes("width:360px!important"));
  assert.equal(svg.querySelector("foreignObject b")!.textContent, "Drawn\u00a0app");
  assert.equal(svg.querySelector("foreignObject body")!.getAttribute("style"), "height: 220px;");
  assert.ok(svg.querySelector("svg > style")!.textContent!.includes("animation-duration:0s!important"));
  assert.equal(screens.get(screen), "448x274");
  assert.equal(screens.has(laterScreen), false);
  assert.equal(main.querySelector("iframe"), null);
  assert.deepEqual([screen.hidden, laterScreen.hidden], [false, true]);
  assert.equal(plain.querySelector("canvas"), null);
  assert.ok(plain.querySelector(".app-card-fallback svg"));

  const search = main.querySelector<HTMLInputElement>(".list-search input")!;
  const shown = () => [drawn, plain, later].filter((el) => !el.hasAttribute("hidden"));
  search.value = "later";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  assert.deepEqual(shown(), [later]);
  search.value = "";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  assert.deepEqual(shown(), [drawn, plain, later]);
  assert.deepEqual(
    [card("drawn").querySelector("canvas"), card("later").querySelector("canvas")],
    [screen, laterScreen],
  );

  requests = [];
  const refreshing = renderApps();
  await settle();
  request("/api/apps").resolve({ message: "core is restarting" }, 503);
  await refreshing;
  assert.equal(main.querySelector(".app-list-notice")?.textContent, "core is restarting");
  assert.equal(card("drawn").querySelector("canvas"), screen);

  assert.equal(card("later").querySelector("a")!.hasAttribute("href"), false);
  requests = [];
  const starting = renderApps();
  await settle();
  const started = { id: "later", ownerScopeId: "personal:tester", thumbnailAt: 6, status: "running" };
  const kept = { id: "drawn", ownerScopeId: "personal:tester", thumbnailAt: 5 };
  request("/api/apps").resolve({ apps: [kept, { ...started, webUrl: "https://later.example/" }] });
  await starting;
  assert.equal(card("later").querySelector("a")!.getAttribute("href"), "https://later.example/");
  assert.equal(card("drawn").querySelector("canvas"), screen);

  const thumb = card("drawn").querySelector("qm-app-thumb")!;
  const laterThumb = card("later").querySelector("qm-app-thumb")!;
  scroll(thumb, false);
  assert.equal(thumb.querySelector("canvas"), null);
  requests = [];
  scroll(thumb, true);
  await settle();
  assert.equal(screens.get(thumb.querySelector("canvas")!), "448x274");
  assert.deepEqual([requests.length, rasters.length], [0, 1]);
  cardWidth = 300;
  for (const widened of [laterThumb, thumb]) {
    scroll(widened, false);
    scroll(widened, true);
  }
  assert.deepEqual(
    requests.map((r) => r.path),
    ["/api/apps/later/thumbnail?at=6", "/api/apps/drawn/thumbnail?at=5"],
  );
});

test("the initial list refresh leaves an opened detail and its loading state untouched", async () => {
  const first = renderApps();
  await settle();
  request("/api/apps").resolve({ apps: [{ id: "opened-app", ownerScopeId: "personal:tester" }] });
  await first;
  requests = [];
  const rendering = renderApps();
  await settle();
  main.querySelector<HTMLButtonElement>(".app-manage")!.click();
  await settle();
  assert.deepEqual(
    requests.map((r) => r.path),
    ["/api/apps", "/api/apps/opened-app"],
  );
  request("/api/apps").resolve({ apps: [] });
  await rendering;
  assert.equal(listedIds().length, 0);
  assert.ok(loadingDetail());
  request("/api/apps/opened-app").resolve({ app: { id: "opened-app", displayName: "Opened" } });
  await settle();
  assert.equal(detail()?.querySelector("h2")?.textContent, "Opened");
  assert.equal(loadingDetail(), false);
});

for (const listed of [false, true]) {
  test(`app deep links load details when the requested app is ${listed ? "in" : "absent from"} the list`, async () => {
    openAppById("linked-app");
    const rendering = renderApps();
    await settle();
    request("/api/apps").resolve({
      apps: listed ? [{ id: "linked-app", displayName: "Linked app" }] : [],
    });
    await settle();
    assert.ok(request("/api/apps/linked-app"));
    assert.ok(loadingDetail());
    request("/api/apps/linked-app").resolve({ app: { id: "linked-app" } });
    await rendering;
    assert.ok(detail());
    assert.equal(loadingDetail(), false);
  });
}

for (const supersede of ["view", "render"] as const) {
  test(`a pending app deep link cannot open after another ${supersede}`, async () => {
    openAppById("linked-app");
    const rendering = renderApps();
    await settle();
    if (supersede === "view") appState.currentView = "skills";
    else appState.viewRenderSeq++;
    request("/api/apps").resolve({ apps: [{ id: "linked-app" }] });
    await rendering;
    assert.deepEqual(
      requests.map((r) => r.path),
      ["/api/apps"],
    );
    assert.equal(detail(), null);
  });
}

async function openDetail(publishedApp: AppView): Promise<HTMLElement> {
  openAppById(publishedApp.id);
  const rendering = renderApps();
  await settle();
  request("/api/apps").resolve({ apps: [] });
  await settle();
  request(`/api/apps/${publishedApp.id}`).resolve({ app: publishedApp });
  await rendering;
  return detail() as HTMLElement;
}

test("the detail page shows the URL core gives the app, not one built from its slug", async () => {
  const pane = await openDetail({
    id: "linked",
    name: "sales",
    status: "running",
    permission: "write",
    webUrl: "https://acme-sales.apps.example.com/",
  });
  assert.equal(pane.querySelector(".app-detail-url")?.textContent, "https://acme-sales.apps.example.com/");
  const urlSetting = [...pane.querySelectorAll(".app-setting-row")].find((row) => row.textContent?.includes("App URL"));
  assert.equal(urlSetting?.querySelector("code")?.textContent, "https://acme-sales.apps.example.com/");
});

for (const count of [0, 7, 23, 150]) {
  test(`version history reveals ${count} versions in newest-first batches of ten`, async () => {
    const publishedApp = {
      id: "history-app",
      currentVersion: count,
      appliedVersion: 1,
      versions: Array.from({ length: count }, (_, index) => ({ version: index + 1, createdAt: 1000 })),
    };
    const pane = await openDetail(publishedApp);
    const history = () =>
      [...pane.querySelectorAll(".app-detail-section")].find(
        (s) => s.querySelector("h3")?.textContent === "Version history",
      )!;
    const olderButton = () =>
      [...history().querySelectorAll("button")].find((b) => b.textContent?.includes("Show older versions"));
    let shown = 10;
    for (;;) {
      const section = history();
      const numbers = [...section.querySelectorAll(".app-version-row strong")].map((s) =>
        Number(s.textContent!.slice(1)),
      );
      assert.deepEqual(
        numbers,
        Array.from({ length: Math.min(shown, count) }, (_, index) => count - index),
      );
      assert.equal(section.textContent!.includes("No version history available."), count === 0);
      assert.equal(Boolean(section.querySelector(".badge.ok")), count > 0 && shown >= count);
      assert.equal(
        [...section.querySelectorAll(".badge")].some((b) => b.textContent === "Latest"),
        count > 1,
      );
      assert.equal(Boolean(olderButton()), shown < count);
      if (shown >= count) break;
      olderButton()!.click();
      shown += 10;
    }
    assert.deepEqual(
      publishedApp.versions.map((version) => version.version),
      Array.from({ length: count }, (_, index) => index + 1),
    );
  });
}

test("detail redraws reuse the scroll container and retain focus", async () => {
  openAppById("app");
  const rendering = renderApps();
  await settle();
  request("/api/apps").resolve({ apps: [] });
  await settle();
  const host = detail() as HTMLElement;
  const button = host.querySelector<HTMLButtonElement>("button")!;
  host.scrollTop = 450;
  button.focus();
  request("/api/apps/app").resolve({ app: { id: "app", displayName: "App" } });
  await rendering;
  assert.equal(loadingDetail(), false);
  assert.equal(main.firstElementChild, host);
  assert.equal(host.scrollTop, 450);
  assert.equal(document.activeElement, button);
});

test("the list/grid toggle keeps accessible names without hover tooltips", async () => {
  const rendering = renderApps();
  await settle();
  request("/api/apps").resolve({ apps: [{ id: "app", ownerScopeId: "personal:tester" }] });
  await rendering;
  const buttons = [...main.querySelectorAll<HTMLButtonElement>(".list-layout-toggle button")];
  assert.deepEqual(
    buttons.map((b) => b.getAttribute("aria-label")),
    ["List view", "Grid view"],
  );
  for (const button of buttons) {
    button.dispatchEvent(new Event("mouseenter"));
    button.dispatchEvent(new Event("focus"));
  }
  assert.equal(document.querySelector(".qm-tooltip.visible"), null);
});
