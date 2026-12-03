import { app, autoUpdater, net } from "electron";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { loadPinnedKeys, verifyUpdate } from "./update-signature.mjs";

export const FEED_URL = "https://github.com/yc-software/qm/releases/download/desktop-updates/RELEASES.json";
const CHECK_INTERVAL_MS = 5 * 60_000;
const MAX_UPDATE_BYTES = 1024 * 1024 * 1024;

export function isNewer(candidate, current) {
  const a = candidate.split(".").map(Number);
  const b = current.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
}

export async function fetchVerifiedUpdate({ fetch, currentVersion, keys, dir }) {
  const feedResponse = await fetch(FEED_URL, { cache: "no-store" });
  if (!feedResponse.ok) throw new Error(`update feed answered HTTP ${feedResponse.status}`);
  const feed = await feedResponse.json();
  const release = feed?.releases?.find?.((r) => r?.version === feed.currentRelease)?.updateTo;
  if (!release || typeof release.version !== "string") throw new Error("update feed has no current release");
  if (!isNewer(release.version, currentVersion)) return null;
  const entry = { version: release.version, url: release.url, sha256: release.sha256, size: release.size };
  verifyUpdate(entry, release.qmSignature, keys);
  if (entry.size > MAX_UPDATE_BYTES) throw new Error("update is larger than allowed");
  const response = await fetch(entry.url, { cache: "no-store" });
  if (!response.ok || !response.body) throw new Error(`update download answered HTTP ${response.status}`);
  const file = path.join(dir, "QM.zip");
  const hash = createHash("sha256");
  let received = 0;
  await pipeline(
    Readable.fromWeb(response.body),
    new Transform({
      transform(chunk, _encoding, done) {
        received += chunk.length;
        if (received > entry.size) return done(new Error("update download exceeds its signed size"));
        hash.update(chunk);
        done(null, chunk);
      },
    }),
    createWriteStream(file, { mode: 0o600 }),
  );
  if (received !== entry.size) throw new Error("update download is shorter than its signed size");
  if (hash.digest("hex") !== entry.sha256) throw new Error("update download does not match its signed SHA-256");
  return { ...entry, file };
}

export async function serveVerifiedUpdate(update) {
  const token = randomBytes(24).toString("hex");
  const { size } = await stat(update.file);
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === `/${token}/RELEASES.json`) {
      const { port } = server.address();
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          currentRelease: update.version,
          releases: [
            {
              version: update.version,
              updateTo: {
                version: update.version,
                name: `QM ${update.version}`,
                pub_date: new Date().toISOString(),
                url: `http://127.0.0.1:${port}/${token}/QM.zip`,
              },
            },
          ],
        }),
      );
    } else if (req.method === "GET" && req.url === `/${token}/QM.zip`) {
      res.setHeader("content-type", "application/zip");
      res.setHeader("content-length", String(size));
      createReadStream(update.file).pipe(res);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  return { feedUrl: `http://127.0.0.1:${server.address().port}/${token}/RELEASES.json`, close: () => server.close() };
}

export function startUpdates(prepareRestart, resume = () => {}) {
  if (!app.isPackaged || process.platform !== "darwin" || process.arch !== "arm64") return undefined;
  let keys;
  try {
    keys = loadPinnedKeys();
    if (!keys.length) throw new Error("this build pins no update keys");
  } catch (error) {
    console.error("QM updates are disabled", error);
    return undefined;
  }
  let restarting = false;
  let downloaded = false;
  let checking = false;
  let staged;
  const finishStaged = async () => {
    const current = staged;
    staged = undefined;
    current?.server.close();
    if (current) await rm(current.dir, { recursive: true, force: true }).catch(() => {});
  };
  autoUpdater.on("error", (error) => {
    restarting = false;
    console.error("QM could not install its update", error);
    void finishStaged();
    resume();
  });
  autoUpdater.on("update-not-available", () => void finishStaged());
  autoUpdater.on("update-downloaded", () => {
    downloaded = true;
    void finishStaged();
    void install();
  });
  const install = async () => {
    if (!downloaded || restarting) return;
    restarting = true;
    try {
      if (!(await prepareRestart())) {
        restarting = false;
        resume();
        return;
      }
      autoUpdater.quitAndInstall();
    } catch (error) {
      restarting = false;
      resume();
      console.error("QM could not prepare to install its update", error);
    }
  };
  const check = async () => {
    if (downloaded || checking || staged) return;
    checking = true;
    const dir = await mkdtemp(path.join(app.getPath("temp"), "qm-update-"));
    try {
      const update = await fetchVerifiedUpdate({
        fetch: (url, init) => net.fetch(url, init),
        currentVersion: app.getVersion(),
        keys,
        dir,
      });
      if (!update) return void (await rm(dir, { recursive: true, force: true }));
      const server = await serveVerifiedUpdate(update);
      staged = { dir, server };
      autoUpdater.setFeedURL({ url: server.feedUrl, serverType: "json" });
      autoUpdater.checkForUpdates();
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      console.error("QM rejected or could not fetch an update", error);
    } finally {
      checking = false;
    }
  };
  const retry = setInterval(() => void install(), 5000);
  retry.unref();
  const poll = setInterval(() => void check(), CHECK_INTERVAL_MS);
  poll.unref();
  app.on("will-quit", () => {
    clearInterval(retry);
    clearInterval(poll);
    void finishStaged();
  });
  void check();
  return () => (downloaded ? void install() : void check());
}
