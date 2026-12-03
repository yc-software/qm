import assert from "node:assert/strict";
import { createHash, createPublicKey, verify as nodeVerify } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { generateKeys, loadPinnedKeys, signUpdate, updateStatement, verifyUpdate } from "../update-signature.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function waitFor(condition) {
  for (let i = 0; i < 100 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(condition(), "timed out waiting for the updater");
}
const pinned = (...pairs) =>
  pairs.map(({ public: key }) => ({
    id: key.id,
    ed25519: new Uint8Array(Buffer.from(key.ed25519, "base64")),
    mlDsa65: new Uint8Array(Buffer.from(key.mlDsa65, "base64")),
  }));
const zip = Buffer.from("verified QM.zip bytes");
const entry = {
  version: "0.2.0",
  url: "https://github.com/yc-software/qm/releases/download/desktop-v0.2.0/QM-mac-arm64.zip",
  sha256: createHash("sha256").update(zip).digest("hex"),
  size: zip.length,
};
const release = generateKeys("release");
const other = generateKeys("other");

test("the shipped key file parses", () => {
  assert.ok(Array.isArray(loadPinnedKeys()));
});

test("an update needs both signatures from one pinned key", () => {
  const keys = pinned(release);
  const signature = signUpdate(entry, release.secret);
  verifyUpdate(entry, signature, keys);
  assert.throws(() => verifyUpdate({ ...entry, sha256: "0".repeat(64) }, signature, keys), /rejected/);
  assert.throws(() => verifyUpdate({ ...entry, version: "0.2.1" }, signature, keys), /rejected/);
  const forgedPq = { ...signature, mlDsa65: signUpdate(entry, { ...other.secret, id: "release" }).mlDsa65 };
  assert.throws(() => verifyUpdate(entry, forgedPq, keys), /ed25519 true, ML-DSA-65 false/);
  const forgedEd = { ...signature, ed25519: signUpdate(entry, { ...other.secret, id: "release" }).ed25519 };
  assert.throws(() => verifyUpdate(entry, forgedEd, keys), /ed25519 false, ML-DSA-65 true/);
  assert.throws(() => verifyUpdate(entry, signUpdate(entry, other.secret), keys), /unpinned key other/);
  assert.throws(() => verifyUpdate(entry, undefined, keys), /unsigned/);
  assert.throws(() => verifyUpdate(entry, signature, []), /pins no update keys/);
  assert.throws(() => updateStatement({ ...entry, url: "http://example.com/QM.zip" }), /bad update url/);
});

test("ML-DSA-65 signatures interoperate with OpenSSL's FIPS 204 implementation", (t) => {
  const signature = signUpdate(entry, release.secret);
  let key;
  try {
    key = createPublicKey({
      key: { kty: "AKP", alg: "ML-DSA-65", pub: Buffer.from(release.public.mlDsa65, "base64").toString("base64url") },
      format: "jwk",
    });
  } catch {
    return t.skip("this Node build has no ML-DSA");
  }
  assert.equal(nodeVerify(null, updateStatement(entry), key, Buffer.from(signature.mlDsa65, "base64")), true);
});

function feedFetch(feed, body = zip, requests = []) {
  return async (url) => {
    requests.push(url);
    if (url.endsWith("/RELEASES.json")) return Response.json(feed);
    if (url === entry.url) return new Response(body);
    return new Response("missing", { status: 404 });
  };
}
const feedFor = (updateTo) => ({
  currentRelease: updateTo.version,
  releases: [{ version: updateTo.version, updateTo }],
});

test("downloads only signed, newer updates whose bytes match", async () => {
  mock.module("electron", { namedExports: { app: {}, autoUpdater: {}, net: {} } });
  const { fetchVerifiedUpdate, serveVerifiedUpdate } = await import("../updates.mjs?fetch");
  const dir = await mkdtemp(path.join(tmpdir(), "qm-update-test-"));
  const keys = pinned(release);
  const signed = { ...entry, qmSignature: signUpdate(entry, release.secret) };
  try {
    const requests = [];
    const update = await fetchVerifiedUpdate({
      fetch: feedFetch(feedFor(signed), zip, requests),
      currentVersion: "0.1.10",
      keys,
      dir,
    });
    assert.deepEqual(await readFile(update.file), zip);
    assert.equal(requests.length, 2);

    const served = await serveVerifiedUpdate(update);
    try {
      const feed = await (await fetch(served.feedUrl)).json();
      assert.equal(feed.currentRelease, "0.2.0");
      assert.match(feed.releases[0].updateTo.url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}\/QM\.zip$/);
      assert.deepEqual(Buffer.from(await (await fetch(feed.releases[0].updateTo.url)).arrayBuffer()), zip);
      assert.equal((await fetch(new URL("/RELEASES.json", served.feedUrl))).status, 404);
    } finally {
      served.close();
    }

    const sameVersion = [];
    assert.equal(
      await fetchVerifiedUpdate({
        fetch: feedFetch(feedFor(signed), zip, sameVersion),
        currentVersion: "0.2.0",
        keys,
        dir,
      }),
      null,
    );
    assert.equal(
      await fetchVerifiedUpdate({ fetch: feedFetch(feedFor(signed)), currentVersion: "0.10.0", keys, dir }),
      null,
    );
    assert.equal(sameVersion.length, 1, "no download for a version that is not newer");

    await assert.rejects(
      fetchVerifiedUpdate({ fetch: feedFetch(feedFor(entry)), currentVersion: "0.1.10", keys, dir }),
      /unsigned/,
    );
    await assert.rejects(
      fetchVerifiedUpdate({
        fetch: feedFetch(feedFor(signed), Buffer.from("tampered QM.zip bytes")),
        currentVersion: "0.1.10",
        keys,
        dir,
      }),
      /does not match its signed SHA-256/,
    );
    await assert.rejects(
      fetchVerifiedUpdate({
        fetch: feedFetch(feedFor(signed), Buffer.concat([zip, zip])),
        currentVersion: "0.1.10",
        keys,
        dir,
      }),
      /exceeds its signed size/,
    );
    await assert.rejects(
      fetchVerifiedUpdate({ fetch: feedFetch(feedFor(signed), zip.subarray(1)), currentVersion: "0.1.10", keys, dir }),
      /shorter than its signed size/,
    );
    const resigned = { ...signed, url: "https://evil.example/QM.zip" };
    await assert.rejects(
      fetchVerifiedUpdate({ fetch: feedFetch(feedFor(resigned)), currentVersion: "0.1.10", keys, dir }),
      /rejected/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
    mock.restoreAll();
  }
});

async function withUpdater(pinnedKeys, run, version = "0.2.0") {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const arch = Object.getOwnPropertyDescriptor(process, "arch");
  const handlers = {};
  const app = { isPackaged: false, on() {}, getVersion: () => version, getPath: () => tmpdir() };
  let restarts = 0;
  let fetches = 0;
  const errors = [];
  mock.method(console, "error", (...args) => errors.push(args));
  mock.module("electron", {
    namedExports: {
      app,
      autoUpdater: {
        on: (event, callback) => (handlers[event] = callback),
        setFeedURL: (options) => (handlers.fed = options),
        checkForUpdates() {},
        quitAndInstall: () => restarts++,
      },
      net: {
        fetch: async (...args) => {
          fetches++;
          return feedFetch(feedFor({ ...entry, qmSignature: signUpdate(entry, release.secret) }))(...args);
        },
      },
    },
  });
  mock.module(new URL("../update-signature.mjs", import.meta.url).href, {
    namedExports: { loadPinnedKeys: () => pinnedKeys, verifyUpdate },
  });
  try {
    const { startUpdates } = await import(`../updates.mjs?keys=${pinnedKeys.length}&v=${version}`);
    assert.equal(
      startUpdates(() => {}),
      undefined,
      "development builds never update",
    );
    Object.defineProperty(process, "platform", { value: "darwin" });
    Object.defineProperty(process, "arch", { value: "arm64" });
    app.isPackaged = true;
    await run({ startUpdates, handlers, errors, counts: () => ({ fetches, restarts }) });
  } finally {
    Object.defineProperty(process, "platform", platform);
    Object.defineProperty(process, "arch", arch);
    mock.restoreAll();
  }
}

test("a build without pinned keys refuses updates", () =>
  withUpdater([], async ({ startUpdates, errors, counts }) => {
    assert.equal(
      startUpdates(() => {}),
      undefined,
    );
    assert.match(errors.at(-1)[1].message, /pins no update keys/);
    assert.equal(counts().fetches, 0);
  }));

test("updates restart only after preparation succeeds, without prompting", () =>
  withUpdater(pinned(release), async ({ startUpdates, handlers, counts }) => {
    const prepared = Promise.withResolvers();
    const check = startUpdates(() => prepared.promise);
    await waitFor(() => counts().fetches === 1);
    await tick();
    handlers["update-downloaded"]();
    handlers["update-downloaded"]();
    await tick();
    assert.equal(counts().restarts, 0);
    check();
    assert.equal(counts().fetches, 1, "manual checks must retain an already downloaded update");
    prepared.resolve(true);
    await tick();
    assert.equal(counts().restarts, 1);
  }));

test("a verified update is handed to Squirrel through loopback", () =>
  withUpdater(
    pinned(release),
    async ({ startUpdates, handlers, counts }) => {
      startUpdates(async () => true);
      await waitFor(() => handlers.fed);
      assert.equal(counts().fetches, 2, "feed and ZIP");
      assert.match(handlers.fed.url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}\/RELEASES\.json$/);
      assert.equal(handlers.fed.serverType, "json");
      const feed = await (await fetch(handlers.fed.url)).json();
      assert.deepEqual(Buffer.from(await (await fetch(feed.releases[0].updateTo.url)).arrayBuffer()), zip);
      handlers["update-not-available"]();
    },
    "0.1.10",
  ));
