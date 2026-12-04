import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, jwtVerify, type JWK } from "jose";
import { createDelegatedSandbox, delegatedSigningKey } from "../src/sandbox/delegated-sandbox.ts";
import { sandboxScopeName } from "../src/sandbox/exec-sandbox-base.ts";

const URL_ = "https://computers.example.test/";
const SCOPE = "sandbox-11111111-2222-3333-4444-555555555555";

interface FakeComputer {
  owner: string;
  ready: boolean;
}

async function fakeService() {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const jwk: JWK = await exportJWK(privateKey);
  const { publicJwk } = await delegatedSigningKey(jwk);
  const home = mkdtempSync(join(tmpdir(), "qm-delegated-"));
  const computers = new Map<string, FakeComputer>();
  const jobs = new Map<string, { name: string; polls: number }>();
  const calls: Array<{ sub: string; action: string }> = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    assert.equal(String(input), URL_);
    const raw = String(init?.body);
    const token = String((init?.headers as Record<string, string>).authorization).replace("Bearer ", "");
    const { payload } = await jwtVerify(token, publicJwk, { audience: URL_, algorithms: ["ES256"] });
    assert.equal(payload.bh, createHash("sha256").update(raw).digest("base64url"));
    assert.ok(typeof payload.jti === "string" && payload.jti.length > 0);
    assert.ok(payload.exp! - payload.iat! <= 120);
    const sub = String(payload.sub);
    const body = JSON.parse(raw) as Record<string, unknown>;
    calls.push({ sub, action: String(body.action) });
    const reply = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
    const mine = (name: unknown) => {
      const computer = computers.get(String(name));
      return computer?.owner === sub ? computer : undefined;
    };
    switch (body.action) {
      case "list":
        return reply(200, {
          stacks: [...computers.entries()]
            .filter(([, computer]) => computer.owner === sub)
            .map(([name, computer]) => ({ name, ready: computer.ready, lastStatus: "RUNNING" })),
        });
      case "create": {
        const jobId = `job-${jobs.size + 1}`;
        computers.set(String(body.name), { owner: sub, ready: false });
        jobs.set(jobId, { name: String(body.name), polls: 0 });
        return reply(200, { jobId, name: body.name, attached: false });
      }
      case "get_job": {
        const job = jobs.get(String(body.jobId))!;
        job.polls++;
        const done = job.polls > 1;
        if (done) computers.get(job.name)!.ready = true;
        return reply(200, {
          status: done ? "succeeded" : "running",
          events: [{ type: "step", detail: `poll ${job.polls}` }],
          nextCursor: job.polls,
        });
      }
      case "exec": {
        if (!mine(body.name)?.ready) return reply(404, { error: { code: "devbox_not_found", message: "none" } });
        const r = spawnSync("bash", ["-c", String(body.script)], {
          env: { ...process.env, HOME: home },
          timeout: Number(body.timeoutSec) * 1000,
        });
        return reply(200, {
          code: r.status ?? 124,
          timedOut: r.status === null,
          stdoutBase64: r.stdout.toString("base64"),
          stderrBase64: r.stderr.toString("base64"),
        });
      }
      case "destroy":
        if (!mine(body.name)) return reply(404, { error: { code: "devbox_not_found", message: "none" } });
        computers.delete(String(body.name));
        return reply(200, { jobId: "destroy-1", kind: "destroy" });
      default:
        return reply(403, { error: { code: "action_not_allowed", message: String(body.action) } });
    }
  };

  return { jwk, home, computers, calls, fetchImpl, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

async function setup(owner: string | undefined = "alice@example.com") {
  const service = await fakeService();
  const sandbox = createDelegatedSandbox({
    url: URL_,
    signingJwk: service.jwk,
    homeDir: service.home,
    ownerOf: async (scope) => (scope === SCOPE ? owner : undefined),
    fetchImpl: service.fetchImpl,
  });
  return { service, sandbox };
}

test("provisioning asks the service for the creator's computer and waits for its job", async () => {
  const { service, sandbox } = await setup();
  try {
    const statuses: string[] = [];
    const handle = await sandbox.provision(SCOPE, { onStatus: (text) => statuses.push(text) });
    assert.equal(handle.coldStart, true);
    assert.ok(service.computers.get(sandboxScopeName("qm", SCOPE))?.ready);
    assert.ok(statuses.includes("poll 2"));
    assert.ok(service.calls.every((call) => call.sub === "alice@example.com"));
    const r = await sandbox.run(handle, "echo hi; echo oops >&2; exit 4");
    assert.deepEqual([r.stdout, r.stderr, r.code], ["hi\n", "oops\n", 4]);
    assert.equal((await sandbox.provision(SCOPE)).coldStart, false);
  } finally {
    service.cleanup();
  }
});

test("files round-trip through exec, including empty and missing files", async () => {
  const { service, sandbox } = await setup();
  try {
    const handle = await sandbox.provision(SCOPE);
    const bytes = Uint8Array.from({ length: 70_000 }, (_, i) => i % 251);
    await sandbox.writeFileBytes(handle, "nested/blob.bin", bytes);
    assert.deepEqual(Buffer.from((await sandbox.readFileBytes(handle, "nested/blob.bin"))!), Buffer.from(bytes));
    await sandbox.writeFile(handle, "empty.txt", "");
    assert.equal(await sandbox.readFile(handle, "empty.txt"), "");
    assert.equal(await sandbox.readFile(handle, "missing.txt"), null);
  } finally {
    service.cleanup();
  }
});

test("a computer whose creator has no email identity is refused before any call", async () => {
  const { service, sandbox } = await setup("U12345");
  try {
    await assert.rejects(sandbox.provision(SCOPE), /email identity/);
    assert.equal(service.calls.length, 0);
  } finally {
    service.cleanup();
  }
});

test("retiring destroys the computer and tolerates one already gone", async () => {
  const { service, sandbox } = await setup();
  try {
    await sandbox.provision(SCOPE);
    await sandbox.destroyScope!(SCOPE);
    assert.equal(service.computers.size, 0);
    await sandbox.destroyScope!(SCOPE);
  } finally {
    service.cleanup();
  }
});

test("scratch computers are refused", async () => {
  const { service, sandbox } = await setup();
  try {
    await assert.rejects(sandbox.provision(SCOPE, { scratch: { key: "k" } }), /does not support disposable scratch/);
  } finally {
    service.cleanup();
  }
});

test("the signing key must be a private P-256 key", async () => {
  const { publicKey } = await generateKeyPair("ES256", { extractable: true });
  await assert.rejects(delegatedSigningKey(await exportJWK(publicKey)), /private P-256/);
});
