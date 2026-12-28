import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createMcpClient, McpCallError, McpSkillLimitError, type McpSkill } from "../src/mcp/mcp-client.ts";
import type { McpServer } from "../src/mcp/mcp-server-store.ts";
import { createMcpPackFetcher } from "../src/skills/mcp-pack-fetcher.ts";
import type { SkillPack } from "../src/skills/skill-pack-store.ts";

const body = (name: string) => `---\nname: ${name}\ndescription: Does ${name}\n---\n\nSteps for ${name}.\n`;
const digest = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const skill = (name: string, text = body(name)): McpSkill => ({
  uri: `skill://${name}/SKILL.md`,
  name,
  digest: digest(text),
  size: Buffer.byteLength(text),
  text,
});
const server = (over: Partial<McpServer> = {}): McpServer => ({
  id: "skills",
  name: "Skills",
  url: "https://skills.example/mcp",
  auth: "bearer",
  readOnly: true,
  enabled: true,
  updatedAt: 0,
  updatedBy: "admin",
  ...over,
});
const pack = { id: "p1", kind: "mcp", url: "https://skills.example/mcp" } as SkillPack;

function fetcherOver(servers: McpServer[], skills: McpSkill[]) {
  return createMcpPackFetcher({
    servers: { list: async () => servers },
    clientFor: () => ({ listSkills: async () => skills, readSkills: async () => skills }),
  });
}

test("the MCP client lists skills and reads each SKILL.md over the skills extension", async () => {
  const listed = [skill("alpha"), skill("beta")];
  let reads = 0;
  let emptyPages = 0;
  const http = createServer(async (req, res) => {
    if (req.method === "DELETE") return;
    if (req.method !== "POST") return void res.writeHead(405).end();
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const message = JSON.parse(raw) as { id?: number; method: string; params?: { cursor?: string; uri?: string } };
    if (message.id === undefined) return void res.writeHead(202).end();
    if (message.method === "resources/read") reads++;
    const page = message.params?.cursor ? listed.slice(1) : listed.slice(0, 1);
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: "2025-06-18",
        capabilities: { resources: {} },
        serverInfo: { name: "t", version: "1" },
      },
      "skills/list": {
        skills: page.map((s) => ({
          uri: s.uri,
          frontmatter: { name: s.name },
          resources: [
            { uri: s.uri, digest: s.digest, size: s.size },
            { uri: `${s.uri}.aux`, digest: "unused", size: -1 },
          ],
        })),
        ...(message.params?.cursor ? {} : { nextCursor: "2" }),
      },
      "resources/read": {
        contents: [{ uri: message.params?.uri, text: listed.find((s) => s.uri === message.params?.uri)?.text }],
      },
    };
    if (message.method === "skills/list" && emptyPages > 0)
      results[message.method] = { skills: [], nextCursor: String(emptyPages--) };
    if (message.method === "initialize" && listed[1]!.size < 0) res.setHeader("mcp-session-id", "stalled-close");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: results[message.method] }));
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  try {
    const { port } = http.address() as AddressInfo;
    const clientWithCap = (maxResponseBytes: number) =>
      createMcpClient({
        url: `http://127.0.0.1:${port}/mcp`,
        auth: { mode: "none" },
        maxResponseBytes,
        fetch: (url, init) => fetch(url, init),
      });
    const client = clientWithCap(1 << 20);
    const limits = { maxFiles: 2, maxTotalBytes: listed[0]!.size + listed[1]!.size };
    assert.deepEqual(await client.readSkills(limits), listed);
    const limit = (message: string) => (e: unknown) => e instanceof McpSkillLimitError && e.message.includes(message);
    await assert.rejects(client.listSkills({ maxFiles: 1, maxTotalBytes: 1 << 20 }), limit("more than 1 skills"));
    for (const size of [-1, 0.5]) {
      listed[1]!.size = size;
      await assert.rejects(client.readSkills(limits), McpCallError);
    }
    assert.equal(reads, 2);
    listed[1]!.size = 0;
    await assert.rejects(client.readSkills({ ...limits, maxTotalBytes: limits.maxTotalBytes - 1 }), limit("exceeded"));
    listed[1]!.size = 1 << 26;
    const resolve = (cap: number) =>
      createMcpPackFetcher({
        servers: { list: async () => [server()] },
        clientFor: () => clientWithCap(cap),
      }).resolveRef(pack);
    await assert.rejects(resolve(1 << 20), limit("bytes of skills"));
    await assert.rejects(resolve(200), limit("response larger"));
    emptyPages = 6;
    await assert.rejects(client.listSkills(limits), limit("too many pages"));
    assert.equal(emptyPages, 3);
  } finally {
    http.closeAllConnections();
    http.close();
  }
});

test("a skill session deadline also bounds connection setup", async (t) => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const client = createMcpClient({
    url: pack.url,
    auth: { mode: "none" },
    fetch: async () => {
      deadline.abort(new Error("deadline reached"));
      throw new Error("connection stalled");
    },
  });
  await assert.rejects(
    client.readSkills({ maxFiles: 1, maxTotalBytes: 100 }),
    (e: Error) => e instanceof McpSkillLimitError && e.cause === deadline.signal.reason,
  );
});

test("an MCP pack's version follows the listed digests, and its files are each verified SKILL.md", async () => {
  const skills = [skill("beta"), skill("alpha")];
  const fetcher = fetcherOver([server(), server({ id: "off", enabled: false })], skills);
  const version = await fetcher.resolveRef(pack);
  assert.equal(await fetcherOver([server()], [...skills].reverse()).resolveRef(pack), version);
  assert.notEqual(await fetcherOver([server()], [skill("alpha", "changed")]).resolveRef(pack), version);
  assert.deepEqual(await fetcher.fetch(pack), {
    commit: version,
    files: ["alpha", "beta"].map((name) => ({ path: `${name}/SKILL.md`, text: body(name), binary: false })),
  });
  await assert.rejects(fetcherOver([server()], [{ ...skill("alpha"), text: "tampered" }]).fetch(pack), /listed digest/);
  await assert.rejects(fetcherOver([server()], [skill("../x")]).fetch(pack), /unusable name/);
  const failing = createMcpPackFetcher({
    servers: { list: async () => [server()] },
    clientFor: () => {
      const wrapped = new Error("mcp skills/list failed", { cause: new Error("lists more than 5000 skills") });
      return { listSkills: () => Promise.reject(wrapped), readSkills: () => Promise.reject(wrapped) };
    },
  });
  await assert.rejects(failing.fetch(pack), /lists more than 5000 skills/);
});

test("an MCP pack needs one enabled server with shared credentials at its URL", async () => {
  await assert.rejects(fetcherOver([], []).resolveRef(pack), /exactly one enabled MCP server/);
  await assert.rejects(fetcherOver([server(), server({ id: "twin" })], []).resolveRef(pack), /exactly one/);
  await assert.rejects(fetcherOver([server({ credentialScope: "per-user" })], []).resolveRef(pack), /per person/);
  await assert.rejects(fetcherOver([server({ auth: "oauth-user" })], []).resolveRef(pack), /per person/);
});
