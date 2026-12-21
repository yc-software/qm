import type { S3Client } from "@aws-sdk/client-s3";
import { snapshotClient } from "./snapshot-stores.ts";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after } from "node:test";
import { hostScript, runOnHost } from "./host-shell.ts";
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
  root: string;
}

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
  const root = mkdtempSync(join(tmpdir(), "fake-microvm-"));
  after(() => rmSync(root, { recursive: true, force: true }));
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
      mkdirSync(join(root, id, "root"), { recursive: true });
      bodies.set(id, { id, endpoint: `${id}.fake.on.aws`, state: "RUNNING", root: join(root, id) });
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

  function exec(body: FakeBody, cmd: string) {
    self.commands.push(cmd);
    const home = join(body.root, "root");
    const guest = hostScript(cmd.replaceAll("/root", "/guest/root"), home, /\/guest/g, body.root);
    const { stdout, stderr, exitCode } = runOnHost(body.root, guest);
    return { stdout: stdout.toString(), stderr: stderr.toString(), code: exitCode, timedOut: false };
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
    if (u.pathname === "/exec") return json(200, exec(body, String(payload.cmd).split("; ").slice(1).join("; ")));
    const path = join(body.root, resolve("/", String(payload.path)));
    if (u.pathname === "/write") {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(String(payload.b64), "base64"));
      return json(200, { ok: true });
    }
    if (u.pathname === "/read") {
      return existsSync(path)
        ? json(200, { b64: readFileSync(path).toString("base64") })
        : json(404, { error: "not found" });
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
