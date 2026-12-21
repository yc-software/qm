import "./support/auto-fake-sprites.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import pg from "pg";
import { createServer } from "../src/api/server.ts";
import type { ServerDeps } from "../src/api/deps.ts";
import { fileArtifactId } from "../src/files/file-artifact-store.ts";
import { scopeId } from "../src/types.ts";
import { buildApp, stopAtEnd } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";
import type { Tenant } from "../src/tenants/context.ts";
import type { ByteRange } from "../src/files/durable-byte-store.ts";

const SIGNING = "file-content-browser-signing-secret-0123";
const config = testConfig({ signingSecret: SIGNING });
const built = stopAtEnd(buildApp(config));
const ids: Record<string, string> = {};

async function put(
  key: string,
  owner: string,
  name: string,
  mimetype: string,
  data: string | Buffer,
  createdAt?: number,
) {
  const id = fileArtifactId(`${key}-${Date.now()}`, "out", 0);
  ids[key] = id;
  await built.files.put({
    id,
    ownerScopeId: scopeId("personal", owner),
    createdBy: owner,
    name,
    path: `artifacts/${id}/${name}`,
    mimetype,
    data: typeof data === "string" ? Buffer.from(data) : data,
    direction: "out",
    ...(createdAt ? { createdAt } : {}),
  });
}

await put("html", "alice", "x.html", "text/html", "<script>fetch('/api/keychain')</script>");
await put("pdf", "alice", "x.pdf", "application/pdf", "%PDF-1.4 fake");
await put("png", "alice", "pic.png", "image/png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
await put("clip", "alice", "clip.mp4", "video/mp4", "0123456789");
await put("bobs", "bob", "bob.png", "image/png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
await put("olderCsv", "alice", "interview-list.csv", "text/csv", "old", Date.now() - 60_000);
await put("csv", "alice", "interview-list.csv", "text/csv", "new");
await put("bobCsv", "bob", "interview-list.csv", "text/csv", "bob");

await put("smuggled", "alice", "x.txt", "text/plain, text/html", "<script>fetch('/api/keychain')</script>");

const PLAYGROUND_HTML = "<!doctype html><button>Go</button><script>void 0</script>";
await put("playground", "alice", "pg.html", "text/html", PLAYGROUND_HTML);

const app = {
  ...built.app,
  openFileForViewer: async (
    tenant: Tenant,
    id: string,
    viewer: string,
    _ownScopeBotWork: boolean,
    range?: (sizeBytes: number, etag: string) => ByteRange | undefined,
    _capability?: null,
    withEditing?: boolean,
  ) =>
    id === "cut-off"
      ? {
          name: "cut.pdf",
          mimetype: "application/pdf",
          etag: '"cut"',
          sizeBytes: 1_000_000,
          stream: Readable.from(
            (async function* () {
              yield Buffer.alloc(64 * 1024, 120);
              await new Promise((resolve) => setTimeout(resolve, 20));
              throw new Error("storage reset");
            })(),
          ),
        }
      : built.app.openFileForViewer(tenant, id, viewer, false, range, undefined, withEditing),
};

async function frontDoor(t: TestContext, deps: Partial<ServerDeps> = {}): Promise<string> {
  const core = createServer(app, { ...built, ...browserSessionDeps, ...deps });
  const portal = createHttpServer((req, res) => {
    res.setHeader("x-frame-options", "DENY");
    if (req.headers.origin) res.setHeader("vary", "Origin");
    core.emit("request", req, res);
  });
  await new Promise<void>((resolve) => portal.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    portal.close();
    portal.closeAllConnections();
  });
  return `http://127.0.0.1:${(portal.address() as AddressInfo).port}`;
}

const asAlice = { headers: { cookie: browserSessionCookie("alice") } };

test("inline file artifacts are sandboxed to an opaque origin (no same-origin XSS)", async (t) => {
  const base = await frontDoor(t);
  const r = await fetch(`${base}/api/files/${ids.html}/content`, asAlice);
  assert.equal(r.status, 200);
  const csp = r.headers.get("content-security-policy") ?? "";
  assert.match(csp, /^sandbox\b/, "served under a CSP sandbox");
  assert.ok(!/allow-same-origin/.test(csp), "the sandbox never grants same-origin");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.match(csp, /frame-ancestors 'self'/, "our own surfaces may unfurl it inline");
  assert.equal(r.headers.get("x-frame-options"), null, "a blanket DENY would defeat frame-ancestors");
});

test("inert types (PDF) are served without a CSP sandbox so the browser viewer renders them", async (t) => {
  const base = await frontDoor(t);
  const r = await fetch(`${base}/api/files/${ids.pdf}/content`, asAlice);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "application/pdf");
  assert.equal(r.headers.get("content-security-policy"), "frame-ancestors 'self'");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
});

test("every non-PDF type is sandboxed, including a stored mimetype that names several types", async (t) => {
  const base = await frontDoor(t);
  const image = await fetch(`${base}/api/files/${ids.png}/content`, asAlice);
  assert.match(image.headers.get("content-security-policy") ?? "", /^sandbox\b/);
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  await pool.query("UPDATE file_artifacts SET mimetype = 'application/pdf, text/html' WHERE id = $1", [ids.smuggled]);
  await pool.end();
  const smuggled = await fetch(`${base}/api/files/${ids.smuggled}/content`, asAlice);
  assert.match(smuggled.headers.get("content-security-policy") ?? "", /^sandbox\b/);
});

test("quoted commas in file parameters preserve the declared charset", async (t) => {
  const base = await frontDoor(t);
  const mime = 'text/plain;note="one,two";charset=iso-8859-1';
  await put("quoted", "alice", "notes.txt", mime, "42");
  const response = await fetch(`${base}/api/files/${ids.quoted}/content`, asAlice);
  assert.equal(response.headers.get("content-type"), mime);
});

test("script files open as plain text by name and by id", async (t) => {
  const base = await frontDoor(t);
  for (const mime of [
    "Application/JavaScript; charset=utf-8",
    "text/javascript",
    "text/jscript",
    "application/x-ecmascript",
  ]) {
    await put("source", "alice", "source.js", mime, "42");
    for (const path of [`${ids.source}/content`, "by-name/content?name=source.js"]) {
      const response = await fetch(`${base}/api/files/${path}`, asAlice);
      assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      assert.equal(await response.text(), "42");
    }
  }
});

test("media content answers byte ranges so players can seek", async (t) => {
  const base = await frontDoor(t);
  const url = `${base}/api/files/${ids.clip}/content`;
  const range = (value: string) => fetch(url, { headers: { ...asAlice.headers, range: value } });
  const full = await fetch(url, asAlice);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  assert.equal(await full.text(), "0123456789");
  const middle = await range("bytes=2-5");
  assert.equal(middle.status, 206);
  assert.equal(middle.headers.get("content-range"), "bytes 2-5/10");
  assert.equal(middle.headers.get("content-length"), "4");
  assert.equal(await middle.text(), "2345");
  const tail = await range("bytes=7-");
  assert.equal(tail.headers.get("content-range"), "bytes 7-9/10");
  assert.equal(await tail.text(), "789");
  const unsatisfiable = await range("bytes=50-60");
  assert.equal(unsatisfiable.status, 200);
  assert.equal(await unsatisfiable.text(), "0123456789");
});

test("a cosmetic trailing filename on the content URL serves the same file", async (t) => {
  const base = await frontDoor(t);
  const r = await fetch(`${base}/api/files/${ids.pdf}/content/Upstream%20Batch%20Review.pdf`, asAlice);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "application/pdf");
  assert.equal(r.headers.get("content-security-policy"), "frame-ancestors 'self'");
});

test("with a deploy apps domain, file frames also name it: the app shell's chat panel is an ancestor", async (t) => {
  const base = await frontDoor(t, { deployAppsDomain: "apps.test" });
  const r = await fetch(`${base}/api/files/${ids.html}/content`, asAlice);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-security-policy") ?? "", /frame-ancestors 'self' \*\.apps\.test/);
  assert.equal(r.headers.get("x-frame-options"), null);
});

test("file content is served only to a signed-in viewer who can see the file", async (t) => {
  const base = await frontDoor(t);
  const r = await fetch(`${base}/api/files/${ids.png}/content`, asAlice);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type") ?? "", /image\/png/);
  assert.equal((await r.arrayBuffer()).byteLength, 4);
  assert.equal((await fetch(`${base}/api/files/${ids.png}/content`)).status, 401);
  const other = await fetch(`${base}/api/files/${ids.bobs}/content`, asAlice);
  assert.equal(other.status, 404);
  assert.equal(((await other.json()) as { error?: string }).error, "not_found");
  assert.equal((await fetch(`${base}/api/files/${ids.bobs}/content?viewer=bob`, asAlice)).status, 403);
  const missing = await fetch(`${base}/api/files/missing/content`, asAlice);
  assert.equal(missing.status, 404);
  assert.equal(((await missing.json()) as { error?: string }).error, "not_found");
});

test("a text file is saved in place only from the version that was opened", async (t) => {
  const base = await frontDoor(t);
  await put("notes", "alice", "notes.csv", "text/csv", "old");
  const url = `${base}/api/files/${ids.notes}/content`;
  const save = (who: string, text: string, etag?: string) =>
    fetch(`${url}?sha=${createHash("sha256").update(text).digest("hex")}`, {
      method: "PUT",
      headers: {
        cookie: browserSessionCookie(who),
        origin: browserSessionDeps.portalUrl,
        ...(etag !== undefined ? { "if-match": etag } : {}),
      },
      body: text,
    });
  const first = await fetch(url, { headers: { ...asAlice.headers, origin: browserSessionDeps.portalUrl } });
  const opened = first.headers.get("etag")!;
  assert.deepEqual(
    [first.headers.get("vary"), first.headers.get("cache-control")],
    ["Origin, x-file-editable", "private, no-cache"],
  );
  assert.equal((await save("bob", "bob's", opened)).status, 404);
  assert.equal((await save("alice", "no-header")).status, 428);
  assert.equal((await save("alice", "empty", "")).status, 412);
  assert.equal((await save("alice", "bad", "bare")).status, 400);
  const weak = await save("alice", "weak", `W/${opened}`);
  assert.deepEqual([weak.status, ((await weak.json()) as { error?: string }).error], [412, "weak_validator"]);
  const saved = await save("alice", "\ufeffa,b\r\n", opened);
  assert.equal(saved.status, 200);
  assert.equal(saved.headers.get("cache-control"), "private, no-store, no-transform");
  assert.equal(((await saved.json()) as { file: { sizeBytes: number } }).file.sizeBytes, 8);
  assert.equal((await save("alice", "late", opened)).status, 412);
  const saved2 = await save("alice", "second", saved.headers.get("etag")!);
  assert.equal(saved2.status, 200);
  const item = (await (await fetch(`${base}/api/files/${ids.notes}`, asAlice)).json()) as { etag?: string };
  const now = await fetch(url, {
    headers: { ...asAlice.headers, origin: browserSessionDeps.portalUrl, "x-file-editable": "?" },
  });
  assert.deepEqual(
    [now.headers.get("x-file-editable"), now.headers.get("vary"), now.headers.get("cache-control"), item.etag],
    ["1", "Origin, x-file-editable", "private, no-cache, no-transform", saved2.headers.get("etag")],
  );
  assert.deepEqual(
    [(await fetch(url, asAlice)).headers.get("x-file-editable"), now.headers.get("etag")],
    [null, item.etag],
  );
  assert.equal(await now.text(), "second");
  const ifRangeMatch = await fetch(url, {
    headers: { ...asAlice.headers, range: "bytes=0-2", "if-range": item.etag! },
  });
  assert.deepEqual([ifRangeMatch.status, await ifRangeMatch.text()], [206, "sec"]);
  const ifRangeStale = await fetch(url, {
    headers: { ...asAlice.headers, range: "bytes=0-2", "if-range": opened },
  });
  assert.deepEqual([ifRangeStale.status, await ifRangeStale.text()], [200, "second"]);
  const imgPut = await fetch(
    `${base}/api/files/${ids.png}/content?sha=${createHash("sha256").update("x").digest("hex")}`,
    {
      method: "PUT",
      headers: { ...asAlice.headers, origin: browserSessionDeps.portalUrl, "if-match": "*" },
      body: "x",
    },
  );
  assert.equal(imgPut.status, 415);
  let active = true;
  let forcedRefreshes = 0;
  const authBase = await frontDoor(t, {
    identity: {
      refresh: async (force?: boolean) => {
        if (force) forcedRefreshes++;
      },
      classify: (id: string) => ({ id, type: active ? "internal" : "external" }),
      isInternal: (p: { type: string }) => p.type === "internal",
    } as unknown as ServerDeps["identity"],
  });
  const okAuth = await fetch(
    `${authBase}/api/files/${ids.notes}/content?sha=${createHash("sha256").update("third").digest("hex")}`,
    {
      method: "PUT",
      headers: { ...asAlice.headers, origin: browserSessionDeps.portalUrl, "if-match": item.etag! },
      body: "third",
    },
  );
  assert.deepEqual([okAuth.status, forcedRefreshes], [200, 2]);
  const body = "mid-deactivation";
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(body.slice(0, 4)));
      await new Promise((r) => setTimeout(r, 20));
      active = false;
      controller.enqueue(new TextEncoder().encode(body.slice(4)));
      controller.close();
    },
  });
  const deactivated = await fetch(
    `${authBase}/api/files/${ids.notes}/content?sha=${createHash("sha256").update(body).digest("hex")}`,
    {
      method: "PUT",
      headers: { ...asAlice.headers, origin: browserSessionDeps.portalUrl, "if-match": okAuth.headers.get("etag")! },
      body: stream,
      duplex: "half",
    } as RequestInit,
  );
  assert.equal(deactivated.status, 401);
  assert.equal(await (await fetch(url, asAlice)).text(), "third");
});

test("playground content is same-origin frameable but isolated from network and parent origin", async (t) => {
  const base = await frontDoor(t);
  const response = await fetch(`${base}/api/playgrounds/${ids.playground}`, asAlice);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), PLAYGROUND_HTML);
  const csp = response.headers.get("content-security-policy") ?? "";
  assert.match(csp, /^sandbox allow-scripts/);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'none'/);
  assert.doesNotMatch(csp, /allow-same-origin/);
  assert.equal(response.headers.get("x-frame-options"), "SAMEORIGIN");
});

test("playground source is plain text and non-HTML artifacts are refused", async (t) => {
  const base = await frontDoor(t);
  const source = await fetch(`${base}/api/playgrounds/${ids.playground}?source=1`, asAlice);
  assert.match(source.headers.get("content-type") ?? "", /^text\/plain/);
  assert.equal(await source.text(), PLAYGROUND_HTML);
  assert.equal((await fetch(`${base}/api/playgrounds/${ids.png}`, asAlice)).status, 415);
});

test("sandbox markdown download resolves the newest authorized file-library item by name", async (t) => {
  const base = await frontDoor(t);
  const response = await fetch(`${base}/api/files/by-name/content?name=interview-list.csv`, {
    ...asAlice,
    redirect: "manual",
  });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), `/api/files/${ids.csv}/content`);
});

test("sandbox markdown download stays unavailable when no visible file matches", async (t) => {
  const base = await frontDoor(t);
  const response = await fetch(`${base}/api/files/by-name/content?name=bob.png`, { ...asAlice, redirect: "manual" });
  assert.equal(response.status, 404);
});

test("a file body cut off mid-stream fails only that response and leaves the server serving", async (t) => {
  const base = await frontDoor(t);
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => uncaught.push(error);
  process.on("uncaughtException", onUncaught);
  t.after(() => process.off("uncaughtException", onUncaught));
  const r = await fetch(`${base}/api/files/cut-off/content`, asAlice);
  assert.equal(r.status, 200);
  await assert.rejects(r.arrayBuffer(), "the truncated body surfaces to the client as a failed download");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(uncaught, [], "no uncaught exception escapes the content route");
  const ok = await fetch(`${base}/api/files/${ids.pdf}/content`, asAlice);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "%PDF-1.4 fake");
});
