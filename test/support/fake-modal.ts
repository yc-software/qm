import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ModalNameConflictError,
  ModalSandboxGoneError,
  type ModalClient,
  type ModalCommandResult,
  type ModalSession,
} from "../../src/sandbox/modal-client.ts";
import { hostScript, runOnHost } from "./host-shell.ts";

const GUEST_HOME = /\/root(?![A-Za-z0-9_-])/g;
const hostPath = (home: string, absPath: string) => absPath.replace(/^\/root(?![A-Za-z0-9_-])/, home);

interface FakeRecord {
  sandboxId: string;
  name?: string;
  tags: Record<string, string>;
  state: "running" | "terminated";
  home: string;
  createdAt: number;
}

export interface FakeModal {
  client: ModalClient;
  current(name: string): { sandboxId: string; state: string } | null;
  createdCount(name: string): number;
  totalCreated(): number;
  runningCount(): number;
  homeDir(name: string): string;
  terminate(name: string): void;
  terminateAllRunning(): void;
  failTerminateOnce(): void;
  execScripts(): string[];
  tagsOf(sandboxId: string): Record<string, string>;
  createUntracked(tags: Record<string, string>): string;
  cleanup(): void;
}

export function installFakeModal(): FakeModal {
  const root = mkdtempSync(join(tmpdir(), "fake-modal-"));
  const records = new Map<string, FakeRecord>();
  const execScripts: string[] = [];
  let nextId = 1;
  let clock = 0;
  let terminateFailures = 0;

  const byName = (name: string): FakeRecord | undefined => {
    const all = [...records.values()].filter((r) => r.name === name).sort((a, b) => b.createdAt - a.createdAt);
    return all.find((r) => r.state === "running") ?? all[0];
  };

  const alive = (r: FakeRecord): void => {
    if (r.state === "terminated") throw new ModalSandboxGoneError(r.sandboxId, "sandbox has been terminated");
  };

  const kill = (r: FakeRecord): void => {
    r.state = "terminated";
    rmSync(r.home, { recursive: true, force: true });
  };

  const session = (r: FakeRecord): ModalSession => ({
    sandboxId: r.sandboxId,
    async snapshotHome(): Promise<{ imageId: string; expiresAtMs: number }> {
      alive(r);
      const imageId = `im-${nextId++}`;
      cpSync(r.home, join(root, imageId), { recursive: true });
      return { imageId, expiresAtMs: Date.now() + 30 * 24 * 3600_000 };
    },
    async restoreHome(imageId: string): Promise<void> {
      alive(r);
      cpSync(join(root, imageId), r.home, { recursive: true });
    },
    async runCommand(command, runOpts): Promise<ModalCommandResult> {
      alive(r);
      execScripts.push(command);
      const run = runOnHost(r.home, hostScript(command, r.home, GUEST_HOME), { env: runOpts?.env });
      return { stdout: run.stdout.toString("utf8"), stderr: run.stderr.toString("utf8"), exitCode: run.exitCode };
    },
    async readFileBytes(absPath): Promise<Uint8Array | null> {
      alive(r);
      const path = hostPath(r.home, absPath);
      if (!existsSync(path)) return null;
      return new Uint8Array(readFileSync(path));
    },
    async writeFileBytes(absPath, data): Promise<void> {
      alive(r);
      const path = hostPath(r.home, absPath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(data));
    },
    async terminate(): Promise<void> {
      if (terminateFailures > 0) {
        terminateFailures--;
        throw new Error("simulated terminate outage");
      }
      kill(r);
    },
  });

  const spawn = (name: string | undefined, tags: Record<string, string>): FakeRecord => {
    const id = `sb-${nextId++}`;
    const r: FakeRecord = {
      sandboxId: id,
      ...(name ? { name } : {}),
      tags,
      state: "running",
      home: join(root, id),
      createdAt: ++clock,
    };
    mkdirSync(r.home, { recursive: true });
    records.set(id, r);
    return r;
  };

  const client: ModalClient = {
    async create(opts): Promise<ModalSession> {
      if (opts.name) {
        const existing = byName(opts.name);
        if (existing && existing.state === "running") {
          throw new ModalNameConflictError(opts.name, "sandbox with this name already exists");
        }
      }
      return session(spawn(opts.name, opts.tags ?? {}));
    },
    async fromId(sandboxId): Promise<ModalSession> {
      const r = records.get(sandboxId);
      if (!r || r.state === "terminated") throw new ModalSandboxGoneError(sandboxId, "sandbox not found");
      return session(r);
    },
    async fromName(name): Promise<ModalSession | null> {
      const r = byName(name);
      if (!r || r.state === "terminated") return null;
      return session(r);
    },
    async terminate(sandboxId): Promise<void> {
      const r = records.get(sandboxId);
      if (!r) return;
      kill(r);
    },
    async *listRunning(tags): AsyncIterable<string> {
      for (const r of records.values()) {
        if (r.state !== "running") continue;
        if (Object.entries(tags).every(([k, v]) => r.tags[k] === v)) yield r.sandboxId;
      }
    },
  };

  return {
    client,
    current: (name) => {
      const r = byName(name);
      return r && r.state === "running" ? { sandboxId: r.sandboxId, state: r.state } : null;
    },
    createdCount: (name) => [...records.values()].filter((r) => r.name === name).length,
    totalCreated: () => records.size,
    runningCount: () => [...records.values()].filter((r) => r.state === "running").length,
    homeDir: (name) => {
      const r = byName(name);
      if (!r) throw new Error(`fake-modal: no sandbox named ${name}`);
      return r.home;
    },
    terminate: (name) => {
      const r = byName(name);
      if (r) kill(r);
    },
    terminateAllRunning: () => {
      for (const r of records.values()) if (r.state === "running") kill(r);
    },
    failTerminateOnce: () => {
      terminateFailures++;
    },
    execScripts: () => [...execScripts],
    tagsOf: (sandboxId) => {
      const r = records.get(sandboxId);
      if (!r) throw new Error(`fake-modal: no sandbox ${sandboxId}`);
      return { ...r.tags };
    },
    createUntracked: (tags) => spawn(undefined, tags).sandboxId,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
