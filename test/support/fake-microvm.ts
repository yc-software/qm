import type { S3Client } from "@aws-sdk/client-s3";
import { snapshotClient } from "./snapshot-stores.ts";
import { randomUUID } from "node:crypto";
import type {
  AwsMicrovmApi,
  MicrovmDescription,
  MicrovmImageSummary,
  MicrovmLifecycleState,
} from "../../src/sandbox/aws-microvm-api.ts";
import { AwsApiError } from "../../src/sandbox/aws-microvm-api.ts";

interface FakeBody {
  id: string;
  endpoint: string;
  state: MicrovmLifecycleState;
  fs: Map<string, Uint8Array>;
}

const enc = (s: string) => Buffer.from(s, "utf8");

export interface FakeMicrovm {
  api: AwsMicrovmApi;
  s3: S3Client;
  fetchImpl: typeof fetch;
  bodies: Map<string, FakeBody>;
  s3store: Set<string>;
  bucket: string;
  commands: string[];
  runCount: number;
  failS3Reads: boolean;
  killBody(id: string): void;
}

export function installFakeMicrovm(): FakeMicrovm {
  const bodies = new Map<string, FakeBody>();
  const s3store = new Set<string>();
  let n = 0;

  const byEndpoint = (endpoint: string): FakeBody | undefined =>
    [...bodies.values()].find((b) => b.endpoint === endpoint);

  const api: AwsMicrovmApi = {
    async listImages(): Promise<MicrovmImageSummary[]> {
      return [];
    },
    async findImage(name) {
      return {
        name,
        imageArn: `arn:aws:lambda:us-west-2:0:microvm-image:${name}`,
        state: "CREATED",
        latestActiveImageVersion: "1.0",
      };
    },
    async createImage({ name }): Promise<MicrovmImageSummary> {
      return { name, imageArn: `arn:fake:${name}`, state: "CREATED", latestActiveImageVersion: "1.0" };
    },
    async updateImage({ imageIdentifier }): Promise<MicrovmImageSummary> {
      return { name: imageIdentifier, imageArn: imageIdentifier, state: "UPDATED", latestActiveImageVersion: "1.0" };
    },
    async runMicrovm(): Promise<MicrovmDescription> {
      const id = `mvm-${++n}`;
      bodies.set(id, { id, endpoint: `${id}.fake.on.aws`, state: "RUNNING", fs: new Map() });
      self.runCount++;
      return { microvmId: id, endpoint: `${id}.fake.on.aws`, state: "RUNNING" };
    },
    async getMicrovm(id): Promise<MicrovmDescription> {
      const b = bodies.get(id);
      if (!b) throw new AwsApiError(`not found: ${id}`, 404);
      return { microvmId: id, endpoint: b.endpoint, state: b.state };
    },
    async tryGetMicrovm(id) {
      const b = bodies.get(id);
      return b ? { microvmId: id, endpoint: b.endpoint, state: b.state } : null;
    },
    async createAuthToken(id) {
      return `tok-${id}`;
    },
    async suspend(id) {
      const b = bodies.get(id);
      if (b && b.state === "RUNNING") b.state = "SUSPENDED";
    },
    async resume(id) {
      const b = bodies.get(id);
      if (b && b.state === "SUSPENDED") b.state = "RUNNING";
    },
    async terminate(id) {
      const b = bodies.get(id);
      if (b) b.state = "TERMINATED";
    },
    async waitForState(id, target) {
      const b = bodies.get(id);
      if (!b) throw new AwsApiError(`not found: ${id}`, 404);
      if (target === "RUNNING" && b.state === "SUSPENDED") b.state = "RUNNING";
      return { microvmId: id, endpoint: b.endpoint, state: b.state };
    },
  };

  async function exec(body: FakeBody, cmd: string) {
    self.commands.push(cmd);
    const ok = { stdout: "", stderr: "", code: 0, timedOut: false };
    const dir = cmd.split("\nd='")[1]?.split("'")[0];
    if (dir) {
      if (cmd.includes("--totals")) return { ...ok, stdout: "10240" };
      if (cmd.includes("--filter=")) {
        const url = new URL(
          Buffer.from(body.fs.get(`${dir}/urls`)!)
            .toString()
            .trim(),
        );
        const dump: Record<string, string> = {};
        for (const [path, data] of body.fs)
          if (path.startsWith("/root/")) dump[path] = Buffer.from(data).toString("base64");
        const response = await fetch(url, { method: "PUT", body: JSON.stringify(dump) });
        if (!response.ok) throw new Error(`upload failed: ${response.status}`);
        body.fs.set(`${dir}/tags`, enc(response.headers.get("etag")!));
        return { ...ok, stdout: "1" };
      }
      if (cmd.includes("size_download")) {
        const config = Buffer.from(body.fs.get(`${dir}/config`)!).toString();
        const url = new URL(JSON.parse(config.split("url = ")[1]!.split("\n")[0]!));
        const response = await fetch(url, { headers: { "If-Match": '"home"' } });
        if (!response.ok) throw new Error(`download failed: ${response.status}`);
        const blob = await response.bytes();
        const dump = JSON.parse(Buffer.from(blob).toString()) as Record<string, string>;
        for (const [path, data] of Object.entries(dump)) body.fs.set(path, Buffer.from(data, "base64"));
        return { ...ok, stdout: String(blob.length) };
      }
      if (cmd.includes("rm -rf"))
        for (const path of body.fs.keys()) if (path.startsWith(`${dir}/`)) body.fs.delete(path);
      return ok;
    }
    if (cmd.startsWith("mkdir -p") || cmd.startsWith("rm -f") || cmd.startsWith("rm -rf")) {
      if (cmd.startsWith("rm -f ")) for (const [, path] of cmd.matchAll(/'([^']+)'/g)) body.fs.delete(path!);
      return ok;
    }
    if (cmd.includes("find ") && cmd.includes("-type f")) {
      const files = [...body.fs.keys()]
        .filter((p) => p.startsWith("/root/workspace/"))
        .map((p) => p.slice("/root/workspace/".length));
      return { ...ok, stdout: files.join("\n") };
    }
    const echo = cmd.match(/echo ([^\n;|&]+)\s*(?:\nQM_CMD_\w+\n\).*)?$/);
    if (echo) return { ...ok, stdout: `${echo[1]!.trim()}\n` };
    return ok;
  }

  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const body = byEndpoint(u.hostname);
    const json = (status: number, obj?: unknown) =>
      new Response(obj === undefined ? "" : JSON.stringify(obj), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (!body || body.state !== "RUNNING") return json(502, { error: "not running" });
    if (u.pathname === "/health") return json(200, { ok: true, pid: 1 });
    const payload = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (u.pathname === "/exec") return json(200, await exec(body, String(payload.cmd).split("; ").slice(1).join("; ")));
    if (u.pathname === "/write") {
      body.fs.set(String(payload.path), Buffer.from(String(payload.b64), "base64"));
      return json(200, { ok: true });
    }
    if (u.pathname === "/read") {
      const v = body.fs.get(String(payload.path));
      return v ? json(200, { b64: Buffer.from(v).toString("base64") }) : json(404, { error: "not found" });
    }
    return json(404, { error: "no route" });
  }) as unknown as typeof fetch;

  const s3 = snapshotClient();
  s3.middlewareStack.add(
    (next, ctx) => async (args) => {
      if (ctx.commandName === "HeadObjectCommand" && self.failS3Reads) throw new Error("simulated S3 outage");
      const result = await next(args);
      const key = (args.input as { Key: string }).Key;
      if (ctx.commandName === "CompleteMultipartUploadCommand") s3store.add(key);
      if (ctx.commandName === "DeleteObjectCommand") s3store.delete(key);
      return result;
    },
    { step: "initialize" },
  );

  const self: FakeMicrovm = {
    api,
    s3,
    fetchImpl,
    bodies,
    s3store,
    bucket: randomUUID(),
    commands: [],
    runCount: 0,
    failS3Reads: false,
    killBody: (id) => {
      const b = bodies.get(id);
      if (b) b.state = "TERMINATED";
    },
  };
  return self;
}
