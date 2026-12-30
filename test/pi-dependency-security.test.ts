import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

function lockedVersions(packages: Record<string, { version?: unknown }>, dependency: string): unknown[] {
  return [
    ...new Set(
      Object.entries(packages)
        .filter(([path]) => path === `node_modules/${dependency}` || path.endsWith(`/node_modules/${dependency}`))
        .map(([, manifest]) => manifest.version),
    ),
  ];
}

function versionAtLeast(version: unknown, floor: string): boolean {
  if (typeof version !== "string") return false;
  const parts = version.split(".").map(Number);
  const minimum = floor.split(".").map(Number);
  for (const [index, required] of minimum.entries()) {
    const actual = parts[index] ?? 0;
    if (actual !== required) return actual > required;
  }
  return true;
}

const advisoryFixes = {
  "@hono/node-server": "2.1.6",
  "@modelcontextprotocol/sdk": "1.31.0",
  "brace-expansion": "5.0.12",
  "fast-uri": "3.1.9",
  "follow-redirects": "1.16.2",
  glob: "14.0.9",
  hono: "4.13.18",
  minimatch: "11.0.1",
  "proxy-addr": "2.0.8",
  protobufjs: "7.6.6",
  semver: "7.8.6",
  "smol-toml": "1.9.0",
  undici: "8.12.4",
  ws: "8.23.2",
};

test("the root lockfile carries the releases that fix production dependency advisories", () => {
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")) as {
    packages?: Record<string, { version?: unknown }>;
  };
  for (const [dependency, floor] of Object.entries(advisoryFixes)) {
    const versions = lockedVersions(lock.packages ?? {}, dependency);
    assert.ok(versions.length > 0, `${dependency} is missing from the lockfile`);
    for (const version of versions) {
      assert.ok(versionAtLeast(version, floor), `${dependency}@${String(version)} is below the advisory fix ${floor}`);
    }
  }
});

test("MCP Streamable HTTP works through the patched Hono major", async (t) => {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await transport.start();
  const server = createServer((request, response) => {
    void transport.handleRequest(request, response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    await transport.close();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  const address = server.address();
  assert(address && typeof address !== "string");
  const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: "{}",
  });
  const body = (await response.json()) as { error?: { code?: number } };
  assert.equal(response.status, 400);
  assert.equal(body.error?.code, -32700);
});
