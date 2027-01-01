import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  chmodSync,
  symlinkSync,
  readlinkSync,
  statSync,
  truncateSync,
  rmdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createHomeSnapshotOps,
  HOME_SNAPSHOT_PRUNE,
  snapshotDue,
  type HomeSnapshotSessionIo,
  type HomeSnapshotStore,
} from "../src/sandbox/home-snapshot.ts";
import { createExecProcessSessions } from "../src/sandbox/exec-process-session.ts";
import { testSnapshotStore } from "./support/snapshot-stores.ts";
import { EGRESS_PROXY_AUD, verifyCapabilityToken } from "../src/auth/capability-token.ts";
import { randomUUID } from "node:crypto";

function box() {
  const root = mkdtempSync(join(tmpdir(), "home-snap-"));
  const home = join(root, "home");
  mkdirSync(home);
  return { root, home };
}

type Box = ReturnType<typeof box>;
const io: HomeSnapshotSessionIo<Box> = {
  async runCommand(b, script, timeout) {
    const r = spawnSync("sh", ["-c", script], { cwd: b.root, encoding: "utf8", timeout });
    return { exitCode: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  },
  async readFileBytes(_box, absPath) {
    assert.equal(absPath.endsWith("/tags"), true);
    return readFileSync(absPath);
  },
  async writeFileBytes(_box, absPath, data) {
    assert.ok(absPath.endsWith("/urls") || absPath.endsWith("/config") || absPath.endsWith("/next"));
    assert.equal(statSync(dirname(absPath)).mode & 0o777, 0o700);
    writeFileSync(absPath, data);
  },
};

function ops(b: Box, store: HomeSnapshotStore, extra: Partial<Parameters<typeof createHomeSnapshotOps<Box>>[0]> = {}) {
  return createHomeSnapshotOps<Box>({
    label: "test",
    homeDir: b.home,
    homeTarPath: join(b.home, ".qm-home.tar"),
    prunePaths: [...HOME_SNAPSHOT_PRUNE, "./.creds"],
    store,
    io,
    partBytes: 5 * 1024 ** 2,
    ...extra,
  });
}

test("only signed requests and receipts cross core; the fresh home has the files and no scratch or pruned paths", async () => {
  const a = box();
  const name = "-quoted ' name\n" + "x".repeat(120);
  const big = Buffer.alloc(5 * 1024 ** 2 + 123, 73);
  writeFileSync(join(a.home, name), big, { mode: 0o751 });
  for (const dir of [".", "app", ".local/lib", ".npm/_npx/1"])
    mkdirSync(join(a.home, dir, "node_modules/dep"), { recursive: true });
  writeFileSync(join(a.home, ".creds"), "ignored");
  mkdirSync(join(a.home, "empty"));
  symlinkSync(name, join(a.home, "link"));
  symlinkSync("missing", join(a.home, "dangling"));
  const store = testSnapshotStore();
  const receipts: string[] = [];
  await ops(a, store, {
    io: {
      ...io,
      async readFileBytes(target, path) {
        const data = await io.readFileBytes(target, path);
        receipts.push(...Buffer.from(data!).toString().trim().split("\n"));
        return data;
      },
    },
  }).snapshotHome("scope", a);
  assert.equal(receipts.length, 2);
  assert.ok(!readdirSync(a.home).some((p) => p.startsWith(".qm-home")));
  const b = box();
  rmdirSync(b.home);
  assert.equal(await ops(b, store).hydrateHome("scope", b), true);
  assert.deepEqual(readFileSync(join(b.home, name)), big);
  assert.equal(statSync(join(b.home, name)).mode, statSync(join(a.home, name)).mode);
  assert.deepEqual(readdirSync(b.home).sort(), [name, ".local", ".npm", "app", "dangling", "empty", "link"].sort());
  assert.ok(existsSync(join(b.home, ".local/lib/node_modules/dep")));
  assert.deepEqual([readdirSync(join(b.home, "app")), readdirSync(join(b.home, ".npm"))], [[], []]);
  assert.equal(readlinkSync(join(b.home, "link")), name);
  assert.equal(readlinkSync(join(b.home, "dangling")), "missing");
  assert.ok(statSync(join(b.home, "empty")).isDirectory());
});

test("a job cut off when its machine was replaced reads as exited after the restore", async () => {
  const a = box();
  const jobs = (b: Box) =>
    createExecProcessSessions({
      run: async (_handle, script) => {
        const r = spawnSync("sh", ["-c", script], { env: { ...process.env, HOME: b.home }, encoding: "utf8" });
        return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr, timedOut: false };
      },
    });
  const handle = { id: "t", rootDir: a.root };
  const { processId } = await jobs(a).startProcess(handle, "sleep 30");
  const store = testSnapshotStore();
  await ops(a, store).snapshotHome("scope", a);
  await jobs(a).signalProcess(handle, processId, "KILL");
  const b = box();
  await ops(b, store).hydrateHome("scope", b);
  assert.deepEqual((await jobs(b).readProcess(handle, processId)).status, { state: "exited", code: 137 });
});

test("a home over 2 GiB reaches multipart signing with a size-scaled deadline without staging a tar", async () => {
  const a = box();
  const path = join(a.home, "large");
  writeFileSync(path, "");
  truncateSync(path, 3 * 1024 ** 3);
  const store = testSnapshotStore();
  let urls = 0;
  let budget = 0;
  const inspect = {
    ...io,
    async writeFileBytes(_box: Box, _path: string, data: Uint8Array) {
      const lines = Buffer.from(data).toString().trim().split("\n");
      urls = lines.length;
      assert.ok(lines.every((url) => new URL(url).searchParams.get("X-Amz-SignedHeaders")?.includes("content-length")));
      budget = Number(new URL(lines[0]!).searchParams.get("X-Amz-Expires"));
      throw new Error("stop after signing");
    },
  };
  await assert.rejects(
    ops(a, store, { io: inspect, partBytes: 64 * 1024 ** 2 }).snapshotHome("scope", a),
    /stop after signing/,
  );
  assert.equal(urls, 49);
  assert.ok(budget > 600);
  assert.deepEqual(readdirSync(a.home), ["large"]);
});

for (const failure of ["part", "interrupted", "receipts", "complete", "deadline"] as const) {
  test(`snapshot failure (${failure}) aborts the upload, cleans up and preserves the last good snapshot`, async () => {
    const a = box();
    const store = testSnapshotStore();
    writeFileSync(join(a.home, "file"), "previous");
    await ops(a, store).snapshotHome("scope", a);
    writeFileSync(join(a.home, "file"), failure === "part" ? Buffer.alloc(5 * 1024 ** 2) : "replacement");
    let aborted = false;
    const failing: HomeSnapshotStore = {
      ...store,
      async createUpload(scope, signal) {
        const upload = await store.createUpload(scope, signal);
        return {
          ...upload,
          async sign(n, ttl, bytes) {
            const url = await upload.sign(n, ttl, bytes);
            return failure === "part" && n === 2 ? url.replace("X-Amz-Signature", "invalid") : url;
          },
          async complete(tags, abortSignal) {
            if (failure === "complete") throw new Error("completion failed");
            await upload.complete(tags, abortSignal);
          },
          async abort() {
            await upload.abort();
            aborted = true;
          },
        };
      },
    };
    const broken = {
      ...io,
      async readFileBytes(b: Box, path: string) {
        if (failure === "deadline") await new Promise((res) => setTimeout(res, 1100));
        if (failure === "receipts") return Buffer.from('"first"\n"unexpected"\n');
        return io.readFileBytes(b, path);
      },
    };
    if (failure === "interrupted") writeFileSync(join(a.root, "curl"), "#!/bin/sh\nkill -KILL $$\n", { mode: 0o700 });
    const expected = {
      part: /S3 part 00002 failed \(curl exit 22, HTTP 403/,
      interrupted: /S3 part 00001 failed \(curl exit 137\)/,
      receipts: /ETags/,
      complete: /completion failed/,
      deadline: /timed out|exceeded/,
    };
    await assert.rejects(
      ops(a, failing, { io: broken, timeoutMs: 1000, prepareNetwork: 'export PATH="$PWD:$PATH"' }).snapshotHome(
        "scope",
        a,
      ),
      expected[failure],
    );
    assert.ok(aborted);
    assert.deepEqual(readdirSync(a.home), ["file"]);
    const b = box();
    assert.equal(await ops(b, store).hydrateHome("scope", b), true);
    assert.equal(readFileSync(join(b.home, "file"), "utf8"), "previous");
  });
}

test("a lost restore reply retains the caller error and the guest failure before cleanup", async () => {
  const a = box();
  const store = testSnapshotStore();
  await ops(a, store).snapshotHome("scope", a);
  const stored = await store.open("scope", AbortSignal.timeout(5000));
  assert.ok(stored);
  for (const lost of ["timeout", "disconnect", "long line"]) {
    const b = box();
    const restore = ops(
      b,
      { ...store, open: async () => ({ ...stored, etag: '"changed"' }) },
      {
        timeoutMs: 500,
        prepareNetwork:
          lost === "long line"
            ? `printf '%4096s\\n' boundary-value >&2; exit 1`
            : `printf 'password=%5000sboundary-value\\npassword=private-value\\n' x >&2`,
        io: {
          ...io,
          async runCommand(target, script, ms) {
            const result = await io.runCommand(target, script, ms);
            if (!result.exitCode) return result;
            if (lost === "timeout") return new Promise<never>(() => {});
            throw new Error("poll disconnected");
          },
        },
      },
    );
    await assert.rejects(restore.hydrateHome("scope", b), (error: Error) => {
      assert.match(error.message, lost === "timeout" ? /hydrate timed out/ : /poll disconnected/);
      assert.ok(error.message.includes("[stderr truncated to complete lines in last 4096 bytes]"));
      if (lost !== "long line") {
        assert.match(error.message, /curl: .*412/);
        assert.match(error.message, /password=\[redacted\]/);
      }
      assert.doesNotMatch(error.message, /private-value|boundary-value/);
      return true;
    });
    assert.deepEqual(readdirSync(b.home), []);
  }
});

test("snapshot and hydrate authorize only the signed storage host through the configured proxy", async () => {
  const store = testSnapshotStore();
  const initial = await store.createUpload("scope", AbortSignal.timeout(5000));
  const endpoint = new URL(await initial.sign(1, 60, 1));
  await initial.abort();
  const network = {
    egressProxyUrl: endpoint.origin,
    capabilitySecret: randomUUID(),
    snapshotEgress: async () => ({ owner: "personal:owner", policy: { allowedHosts: [] } }),
  };
  let grants = 0;
  let delayUpload = false;
  let configPath = "";
  const checked = {
    ...io,
    async runCommand(b: Box, script: string, ms: number) {
      if (delayUpload) {
        delayUpload = false;
        const first = readFileSync(configPath, "utf8");
        await new Promise((resolve) => setTimeout(resolve, 1100));
        assert.notEqual(readFileSync(configPath, "utf8"), first);
      }
      return io.runCommand(b, script, ms);
    },
    async writeFileBytes(b: Box, path: string, data: Uint8Array) {
      if (path.endsWith("/urls")) {
        delayUpload = true;
        return io.writeFileBytes(b, path, data);
      }
      if (path.endsWith("/config")) configPath = path;
      const proxy = new URL(JSON.parse(Buffer.from(data).toString().split("\n")[0]!.slice("proxy = ".length)));
      const claims = await verifyCapabilityToken(proxy.password, network.capabilitySecret);
      assert.equal(claims?.aud, EGRESS_PROXY_AUD);
      assert.equal(claims?.scopeId, "personal:owner");
      assert.equal(claims?.actorId, "system:personal:owner");
      assert.deepEqual(claims?.egress, {
        allowedHosts: [endpoint.hostname],
        deniedHosts: [],
        denyPrivateNetworks: true,
      });
      assert.ok(claims.exp <= Date.now() + 10 * 60_000);
      await io.writeFileBytes(b, path, data);
      grants++;
    },
  };
  const a = box(),
    b = box();
  writeFileSync(join(a.home, "file"), "proxy");
  writeFileSync(join(a.home, "large"), Buffer.alloc(6 * 1024 ** 2));
  await ops(a, store, { network, io: checked, timeoutMs: 1000 }).snapshotHome("scope", a);
  await ops(b, store, { network, io: checked }).hydrateHome("scope", b);
  assert.equal(readFileSync(join(b.home, "file"), "utf8"), "proxy");
  assert.ok(grants >= 3, "long uploads renew the proxy grant before it expires");
  const blocked = {
    ...network,
    snapshotEgress: async () => ({
      owner: "personal:owner",
      policy: { allowedHosts: [], deniedHosts: [endpoint.hostname] },
    }),
  };
  await assert.rejects(ops(b, store, { network: blocked }).hydrateHome("scope", b), /egress policy denies/);
});

test("a guest cannot request more than S3 multipart capacity", async () => {
  const b = box();
  const oversized = {
    ...io,
    async runCommand() {
      return { exitCode: 0, stdout: String(Number.MAX_SAFE_INTEGER), stderr: "" };
    },
  };
  await assert.rejects(
    ops(b, testSnapshotStore(), { io: oversized }).snapshotHome("scope", b),
    /S3 multipart capacity/,
  );
});

test("a missing snapshot hydrates nothing", async () => {
  const b = box();
  assert.equal(await ops(b, testSnapshotStore()).hydrateHome("scope", b), false);
});

test("an unreadable directory does not fail the snapshot", async () => {
  const a = box();
  writeFileSync(join(a.home, "kept"), "saved");
  const locked = join(a.home, "locked");
  mkdirSync(locked);
  writeFileSync(join(locked, "secret"), "x");
  chmodSync(locked, 0);
  const store = testSnapshotStore();
  try {
    await ops(a, store).snapshotHome("scope", a);
  } finally {
    chmodSync(locked, 0o755);
  }
  const b = box();
  await ops(b, store).hydrateHome("scope", b);
  assert.ok(existsSync(join(b.home, "kept")));
});

test("snapshotDue skips an unused turn only when the stored home is known clean", () => {
  assert.equal(snapshotDue(undefined, undefined, 0), true);
  assert.equal(snapshotDue({ lastSnapshotMs: 100 }, undefined, 0, 101), true);
  assert.equal(snapshotDue({ lastSnapshotMs: 100 }, undefined, 60_000, 101), false, "throttled by the interval");
  assert.equal(snapshotDue({ lastSnapshotMs: 100, homeDirty: false }, { homeUnchanged: true }, 0, 101), false);
  assert.equal(snapshotDue({ lastSnapshotMs: 100, homeDirty: true }, { homeUnchanged: true }, 0, 101), true);
  assert.equal(snapshotDue({ lastSnapshotMs: 100 }, { homeUnchanged: true }, 0, 101), true, "unknown counts as dirty");
  assert.equal(snapshotDue(null, { homeUnchanged: true }, 0), true, "never snapshotted counts as dirty");
});

test("fresh hydration rejects changed objects, size mismatches and invalid archives", async () => {
  const a = box();
  const store = testSnapshotStore();
  await ops(a, store).snapshotHome("scope", a);
  const stored = await store.open("scope", AbortSignal.timeout(5000));
  assert.ok(stored);
  for (const size of [0, -1, NaN, Infinity, 1.5, stored.size - 1, stored.size + 1]) {
    const b = box();
    await assert.rejects(
      ops(b, { ...store, open: async () => ({ ...stored, size }) }).hydrateHome("scope", b),
      /invalid snapshot size|received .* bytes, expected/,
    );
  }
  const target = box();
  await assert.rejects(
    ops(target, { ...store, open: async () => ({ ...stored, etag: '"different"' }) }).hydrateHome("scope", target),
    /412/,
  );
  const upload = await store.createUpload("scope", AbortSignal.timeout(5000));
  const response = await fetch(await upload.sign(1, 60, 14), { method: "PUT", body: "not an archive" });
  await upload.complete([response.headers.get("etag")!], AbortSignal.timeout(5000));
  await assert.rejects(ops(target, store).hydrateHome("scope", target), /tar:/);
  assert.deepEqual(readdirSync(target.home), []);
});
