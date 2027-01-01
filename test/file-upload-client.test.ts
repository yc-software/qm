import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";
import { mintSignedPayload } from "../src/auth/signed-token.ts";
import { personalScope } from "../src/types.ts";

type Route = (request: IncomingMessage, response: ServerResponse, origin: string) => void;

const claims = (actor: string) => JSON.stringify({ actorId: actor, scopeId: personalScope(actor) });

const plainToken = (actor: string) => Buffer.from(claims(actor)).toString("base64url") + ".signature";

const deflatedToken = (claims: string) =>
  mintSignedPayload(
    { encoding: "deflate-raw", claims: deflateRawSync(claims).toString("base64url") },
    "upload-test-secret",
  );

async function uploadServer(route: Route) {
  const requests: string[] = [];
  let origin = "";
  const server = createServer(async (request, response) => {
    for await (const _ of request) void _;
    requests.push(`${request.method} ${request.url}`);
    response.setHeader("content-type", "application/json");
    route(request, response, origin);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  origin = `http://127.0.0.1:${address.port}`;
  return { origin, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const uploadFlow: Route = (request, response, origin) => {
  const url = request.url!;
  if (request.method === "DELETE") response.end(JSON.stringify({ ok: true }));
  else if (request.method === "PUT") response.end();
  else if (url === "/v1/files/uploads")
    response.end(JSON.stringify({ upload: { state: "pending", expiresAt: Date.now() + 60_000 } }));
  else if (url.endsWith("/parts/1")) response.end(JSON.stringify({ url: origin + "/part", headers: {} }));
  else if (url.endsWith("/complete")) response.end(JSON.stringify({ file: { id: "published" } }));
  else response.writeHead(404).end("{}");
};

function runPublisher(origin: string, token: string, ...args: string[]) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    let out = "";
    let err = "";
    const child = spawn(
      "python3",
      [fileURLToPath(new URL("../src/files/upload-client.py", import.meta.url)), ...args],
      {
        env: { ...process.env, AGENT_API_URL: origin, AGENT_API_TOKEN: token },
      },
    );
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, out, err }));
  });
}

async function saveUploadState(directory: string, name: string, state: object) {
  await writeFile(
    join(directory, `.qm-upload-${createHash("sha256").update(name).digest("hex")}.json`),
    JSON.stringify(state),
  );
}

test("publisher resumes an existing transfer after new uploads are disabled", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qm-publisher-"));
  let initiated = false;
  let enabled = true;
  let complete = false;
  let begins = 0;
  let puts = 0;
  let partPath = "/part\n";
  const server = await uploadServer((request, response, origin) => {
    const url = request.url!;
    if (url === "/v1/files/uploads") {
      begins++;
      if (!enabled) {
        response.writeHead(503).end("{}");
        return;
      }
      initiated = true;
      response.end(JSON.stringify({ upload: { state: "pending", expiresAt: Date.now() + 60_000 } }));
    } else if (request.method === "PUT") {
      puts++;
      assert.equal(request.headers["x-agent-capability"], undefined);
      response.end();
    } else if (url.endsWith("/parts/1")) {
      response.end(JSON.stringify({ url: origin + partPath, headers: {} }));
    } else if (url.endsWith("/complete")) {
      complete = true;
      const file = { id: url.split("/").at(-2), name: "empty.txt" };
      response.end(JSON.stringify({ file, contentUrl: "/file" }));
    } else if (!initiated) {
      response.writeHead(404).end("{}");
    } else {
      response.end(
        JSON.stringify({ upload: { state: complete ? "complete" : "pending", expiresAt: Date.now() + 60_000 } }),
      );
    }
  });
  const source = join(directory, "empty.txt");
  await writeFile(source, "");
  const run = async (token: string) => {
    const { code, out, err } = await runPublisher(server.origin, token, source);
    if (code !== 0) throw new Error(err);
    return JSON.parse(out).file;
  };
  try {
    await assert.rejects(run(plainToken("user") + "\r\n"), /invalid curl argument/);
    assert.equal(begins, 0);
    await assert.rejects(run(plainToken("user")), /invalid curl argument/);
    assert.equal(puts, 0);
    partPath = "/part";
    const published = await run(plainToken("user"));
    assert.equal(published.name, "empty.txt");
    enabled = false;
    complete = false;
    assert.deepEqual(await run(await deflatedToken(claims("user"))), published);
    assert.equal(begins, 1);
    assert.equal(puts, 1);
    await assert.rejects(run(await deflatedToken(claims("other"))), /destination changed/);
    await assert.rejects(run(await deflatedToken("x".repeat(1024 * 1024 + 1))), /oversized capability/);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("publisher cancels an unfinished upload when the file changed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qm-publisher-"));
  const server = await uploadServer(uploadFlow);
  const name = `${"s".repeat(252)}.md`;
  const source = join(directory, name);
  await writeFile(source, "new contents");
  await saveUploadState(directory, name, {
    id: "a".repeat(32),
    manifest: {
      name,
      mimetype: "text/markdown",
      sizeBytes: 3,
      checksums: [createHash("sha256").update("old").digest("base64")],
    },
    destination: { origin: server.origin, actor: "user", scope: personalScope("user") },
    next: 1,
  });
  try {
    assert.equal((await runPublisher(server.origin, plainToken("user"), source)).code, 0);
    assert.equal(server.requests[0], `DELETE /v1/files/uploads/${"a".repeat(32)}`);
    assert.ok(server.requests.includes("POST /v1/files/uploads"));
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("publisher starts a fresh upload when the saved session was aborted or expired", async () => {
  for (const saved of [{ state: "aborted" }, { state: "pending", expiresAt: 1 }]) {
    const directory = await mkdtemp(join(tmpdir(), "qm-publisher-"));
    const stale = "b".repeat(32);
    const server = await uploadServer((request, response, origin) => {
      if (request.method === "GET" && request.url === `/v1/files/uploads/${stale}`)
        response.end(JSON.stringify({ upload: saved }));
      else uploadFlow(request, response, origin);
    });
    const source = join(directory, "note.txt");
    await writeFile(source, "abc");
    await saveUploadState(directory, "note.txt", {
      id: stale,
      manifest: {
        name: "note.txt",
        mimetype: "text/plain",
        sizeBytes: 3,
        checksums: [createHash("sha256").update("abc").digest("base64")],
      },
      destination: { origin: server.origin, actor: "user", scope: personalScope("user") },
      next: 1,
    });
    try {
      assert.equal((await runPublisher(server.origin, plainToken("user"), source)).code, 0);
      assert.ok(server.requests.includes("POST /v1/files/uploads"));
      assert.ok(!server.requests.includes(`POST /v1/files/uploads/${stale}/complete`));
      assert.ok(!server.requests.some((r) => r.startsWith("DELETE")));
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("publisher shows what holds a full quota and can list and abort those uploads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qm-publisher-"));
  const stuck = "c".repeat(32);
  const listing = {
    uploads: [{ id: stuck, name: "stuck.bin", sizeBytes: 9, state: "pending", createdAt: 0, lastActivityAt: 60_000 }],
    elsewhere: 2,
  };
  const server = await uploadServer((request, response) => {
    if (request.method === "DELETE") response.end(JSON.stringify({ ok: true }));
    else if (request.method === "GET" && request.url === "/v1/files/uploads") response.end(JSON.stringify(listing));
    else if (request.method === "POST" && request.url === "/v1/files/uploads")
      response.writeHead(429).end(JSON.stringify({ error: "upload_quota", message: "quota is full", ...listing }));
    else response.writeHead(404).end("{}");
  });
  const source = join(directory, "next.txt");
  await writeFile(source, "abc");
  const run = async (...args: string[]) => {
    const { code, out, err } = await runPublisher(server.origin, plainToken("user"), ...args);
    return { code, out: out + err };
  };
  try {
    const manifest = {
      name: "next.txt",
      mimetype: "text/plain",
      sizeBytes: 3,
      checksums: [createHash("sha256").update("abc").digest("base64")],
    };
    const destination = { origin: server.origin, actor: "user", scope: personalScope("user") };
    for (const patch of [
      { id: stuck.toUpperCase() },
      { id: `${stuck}/`, manifest: { ...manifest, name: "old.txt" } },
      { id: `${stuck}\n` },
      { next: true },
      { next: 3 },
      { manifest: { ...manifest, checksums: [null] } },
      { manifest: { ...manifest, checksums: ["bad"] } },
      { file: false },
      { file: { id: "d".repeat(32) } },
    ]) {
      await saveUploadState(directory, manifest.name, { id: stuck, manifest, destination, next: 1, ...patch });
      assert.match((await run(source)).out, /invalid upload state/);
    }
    assert.match((await run("--abort", stuck, "..")).out, /invalid upload id/);
    assert.equal(server.requests.length, 0);
    const refused = await run(source, "--state", join(directory, "fresh.json"));
    assert.equal(refused.code, 1);
    assert.match(refused.out, /quota is full/);
    assert.ok(refused.out.split("\n").some((line) => line.startsWith(stuck) && line.endsWith("stuck.bin")));
    assert.match(refused.out, /1970-01-01 00:01/);
    assert.match(refused.out, /2 more unfinished upload/);
    assert.match(refused.out, /--abort ID/);
    assert.equal(server.requests.filter((r) => r === "POST /v1/files/uploads").length, 1);

    const listed = await run("--list");
    assert.equal(listed.code, 0);
    assert.match(listed.out, /stuck\.bin/);

    assert.equal((await run("--abort", stuck)).code, 0);
    assert.ok(server.requests.includes(`DELETE /v1/files/uploads/${stuck}`));
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
