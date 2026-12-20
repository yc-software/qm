import assert from "node:assert/strict";
import { createAgentTools, type ToolContextRef } from "../../src/agent/agent-tools.ts";
import { waitForClientResult } from "../../src/runs/run-signal-store.ts";
import type { ToolContext } from "../../src/tools/primitives.ts";
import { storedItem, type Item, type NewItem } from "../../src/sessions/items.ts";
import { testDatabaseUrl } from "./test-database.ts";
import { type ClientToolDeclaration, personalScope } from "../../src/types.ts";
import type { McpToolDescriptor } from "../../src/mcp/mcp-tool-service.ts";
import { createPostgresRunSignalStore } from "../../src/runs/postgres-run-signal-store.ts";

export const cronRecord = <T extends object>(over: T) => ({
  id: "cron-1",
  ownerScopeId: personalScope("U1"),
  owner: "U1",
  createdBy: "U1",
  enabled: true,
  createdAt: 0,
  schedule: { everyMs: 3_600_000 },
  ...over,
});

export function fakeToolContext(sink?: { lastExecOpts?: Parameters<ToolContext["execute"]>[1] }): ToolContext {
  return {
    scratchAvailable: true,
    async execute(command, opts) {
      if (sink) sink.lastExecOpts = opts;
      return { stdout: `ran ${command}`, stderr: "", code: 0, timedOut: false };
    },
    async attach(files) {
      return {
        ok: true,
        files: files.map((name) => ({
          name: typeof name === "string" ? name : name.file_id,
          mimetype: "text/plain",
          sizeBytes: 1,
        })),
        staged: files.length,
      };
    },
    async restartComputer() {},
    async computerStatus() {
      return { machine: "healthy", guestResponsive: true };
    },
    async listSkills() {
      return { sourceScopeId: null, skills: [] };
    },
    async skill() {
      return { content: null, sourceScopeId: null };
    },
    async read(path) {
      return path === "a.txt"
        ? { content: "data", sourceScopeId: personalScope("U1") }
        : { content: null, sourceScopeId: null };
    },
    async readFile(id) {
      return id === "F1"
        ? { content: "data", sourceScopeId: personalScope("U1") }
        : { content: null, sourceScopeId: null };
    },
    async listFiles() {
      return { files: [] };
    },
    async saveFile(input) {
      const name = input.name ?? input.path ?? "file";
      return { id: "F1", name, mimetype: "text/plain", sizeBytes: (input.data ?? "").length };
    },
    async publish(input) {
      return {
        id: "dep-1",
        ...(input.name ? { name: input.name } : {}),
        version: 1,
        url: `/d/${input.name ?? "dep-1"}/`,
      };
    },
    async setAppPublic(id, isPublic) {
      return { id, name: id, public: isPublic };
    },
    async createPlayground(input) {
      return { kind: "playground", artifactId: "playground-1", title: input.title };
    },
    async memorySearch(q) {
      return { hits: q.includes("billing") ? ["(2026-05-31) Owns the billing service"] : [], problems: [] };
    },
    async memoryRead() {
      return "# Memory\n- (2026-05-31) Owns the billing service\n";
    },
    async memoryAdd(facts) {
      return { added: facts.length, outcomes: [], problems: [] };
    },
    async memoryEdit() {
      return true;
    },
    async memoryDelete(ids) {
      return { forgotten: ids.length, notebook: ids.length, kept: false, outcomes: [], problems: [] };
    },
    async history(q) {
      return q.includes("budget") ? ["user#3 (2026-06-01T00:00:00.000Z): the budget doc is in shared/q2.md"] : [];
    },
    async historyOpen(seq) {
      return seq === 3 ? "user#3 (2026-06-01T00:00:00.000Z): the budget doc is in shared/q2.md — full text" : null;
    },
    async backgroundStart(command) {
      return {
        processId: "bg-1",
        output: `started ${command}`,
        cursor: 7,
        status: { state: "running" },
        reattached: false,
      };
    },
    async backgroundPoll(processId) {
      return {
        processId,
        chunks: "more output",
        cursor: 18,
        status: { state: "exited", code: 0 },
      };
    },
    async backgroundStop(processId) {
      return { processId, status: { state: "exited", code: 0 }, stopped: true };
    },
    async backgroundWrite(processId, data) {
      return { processId, bytes: data.length, status: { state: "running" } };
    },
    async backgroundList() {
      return [
        {
          processId: "bg-1",
          command: "bg: npm test",
          registryStatus: "running",
          startedAt: 0,
        },
      ];
    },
    async backgroundWatch(processId) {
      return { monitorId: "mon-1", processId, reattached: false, expiresAt: 0 };
    },
    async backgroundUnwatch(monitorId) {
      return { monitorId, removed: true };
    },
    async cronCreate(req) {
      return {
        ok: true,
        cron: cronRecord({
          schedule: req.schedule,
          ...(req.title ? { title: req.title } : {}),
          ...(req.action ? { action: req.action } : {}),
          ...(req.text ? { message: req.text } : {}),
        }),
        ...(req.recipient ? { recipient: { principalId: "U2", displayName: req.recipient } } : {}),
        ...(req.channel ? { channel: { channelId: "C2", name: req.channel } } : {}),
      };
    },
    async cronList() {
      return {
        crons: [cronRecord({ title: "Gmail digest", action: "check gmail" })],
        visible: [],
      };
    },
    async cronGet(id) {
      return { ok: true, cron: cronRecord({ id, title: "Gmail digest", botActor: true }) };
    },
    async cronRuns(id) {
      return {
        ok: true,
        cron: cronRecord({ id, title: "Gmail digest" }),
        total: 1,
        runs: [
          {
            fireKey: "cron-1:fire",
            threadRef: "cron:cron-1:fire:abc",
            firedAt: 1,
            status: "ok",
            reply: "checked inbox",
          },
        ],
      };
    },
    async cronPatch(id) {
      return { ok: true, cron: cronRecord({ id, title: "renamed" }) };
    },
    async cronNote() {
      return { ok: true, applied: true };
    },
    async cronDelete() {
      return { ok: true };
    },
    async cronSetEnabled(id, enabled) {
      return { ok: true, cron: cronRecord({ id, enabled }) };
    },
    async cronRun() {
      return { ok: true, fireKey: "cron:c1:manual:test" };
    },
    async cronRetarget(id) {
      return {
        ok: true,
        cron: cronRecord({ id, destination: { type: "slack", target: "C9", audienceScopeId: "channel:C9" } }),
      };
    },
    async webhookCreate(req) {
      return {
        ok: true,
        webhook: {
          id: "wh-1",
          ownerScopeId: personalScope("U1"),
          owner: "U1",
          createdBy: "U1",
          enabled: true,
          createdAt: 0,
          action: req.action,
          verification: req.verification,
        },
        url: "https://portal.example/v1/webhooks/incoming/wh-1",
        ...(req.verification.secret ? { secret: req.verification.secret } : {}),
      };
    },
    async webhookList() {
      return [
        {
          id: "wh-1",
          ownerScopeId: personalScope("U1"),
          owner: "U1",
          createdBy: "U1",
          enabled: true,
          createdAt: 0,
          action: "do a thing",
          verification: { scheme: "github", secret: "***" },
        },
      ];
    },
    async webhookUpdate() {
      return { ok: false as const, code: "not_found" as const, message: "x" };
    },
    async webhookDisable() {
      return { ok: true };
    },
    soulRead() {
      return { effectiveSoul: "Org policy.\n\nBe terse.", soul: "Be terse.", soulVersion: 3 };
    },
    async soulWrite() {
      return { ok: true, version: 4 };
    },
    async shareArtifact() {
      return {
        ok: true,
        verb: "share",
        type: "file",
        id: "F1",
        target: { scope: "channel:C1", label: "#avery-jordan" },
        permission: "read",
      };
    },
    async post() {
      return { ok: true, deliveryId: "d1" };
    },
    async reach() {
      return { ok: true, deliveryId: "rc1", matched: "#somewhere" };
    },
    async react() {
      return { ok: true, deliveryId: "r1" };
    },
    async edit() {
      return { ok: true, deliveryId: "e1" };
    },
    async delete() {
      return { ok: true, deliveryId: "x1" };
    },
    async readThread() {
      return { ok: true, messages: [] };
    },
    async whatsNew() {
      return { ok: true, hereNew: 3, activeSubConversations: 2, latest: "1712345678.9" };
    },
    async search(query) {
      return query.includes("budget")
        ? {
            ok: true,
            source: "live",
            hits: [
              {
                ref: "1712.5",
                author: "Bob",
                when: "2026-06-01T00:00:00.000Z",
                snippet: "the budget doc is in shared/q2.md",
              },
            ],
          }
        : { ok: true, source: "cache", hits: [] };
    },
    async getStandingOrder() {
      return { ok: true, orders: "" };
    },
    async setStandingOrder(orders) {
      return { ok: true, orders: orders ?? "" };
    },
    async callMcpTool() {
      return "";
    },
    async mcpTools() {
      return undefined;
    },
    async lookupBrain() {
      return "";
    },
    async mcpToolNeedsApproval() {
      return false;
    },
    async awaitClientResult() {
      return "timeout" as const;
    },
  };
}

export type Emitted = Item;
export const sink = (emitted: Item[]) => async (item: NewItem) => {
  const stored = storedItem(item, { sessionId: "s", seq: emitted.length + 1, createdAt: 0 });
  emitted.push(stored);
  return stored;
};
export const call = (tool: ReturnType<typeof createAgentTools>[number] | undefined, params: unknown) =>
  callWith(tool, "t", params);

export const assertReleaseRequested = (ref: ToolContextRef, result: { terminate?: boolean }, command: string) => {
  assert.equal(result.terminate, true, "the turn pauses so a human can decide the disposition");
  assert.equal(ref.pausedOnApproval, true);
  assert.deepEqual(ref.pendingApprovals, [
    {
      command,
      reason: "Security screen quarantined this tool's output — release it to the agent?",
      kind: "approval",
      approvalKey: `security-screen-release:${command}`,
      grantModes: { session: false, always: false },
    },
  ]);
};

export const callWith = (
  tool: ReturnType<typeof createAgentTools>[number] | undefined,
  id: string,
  params: unknown,
) => {
  assert.ok(tool);
  return (tool.execute as unknown as (i: string, p: unknown) => Promise<unknown>)(id, params);
};

export const textOut = (r: unknown): string => (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";
export const unusedSessionSyscalls = () => ({
  open: async () => ({ ok: false as const, message: "unused" }),
  write: async () => ({ ok: false as const, message: "unused" }),
  read: async () => ({ ok: false as const, message: "unused" }),
});
export const childMail = (text: string, extra: { id?: string; peerDepth?: number } = {}) => ({
  id: "mail",
  senderId: "child",
  recipientId: "parent",
  actor: { id: "U1", type: "internal" as const },
  audience: [],
  text,
  createdAt: 1,
  ...extra,
});

export const clientTool = (name: string, timeoutMs?: number): ClientToolDeclaration => ({
  name,
  description: `Page tool ${name}`,
  inputSchema: { type: "object", properties: { note: { type: "string" } } },
  ...(timeoutMs !== undefined ? { timeoutMs } : {}),
});

export function clientToolRef(store = createPostgresRunSignalStore(testDatabaseUrl())) {
  const emitted: Emitted[] = [];
  const cancel = new AbortController();
  const ref: ToolContextRef = {
    current: {
      ...fakeToolContext(),
      awaitClientResult: (callId, timeoutMs, signal) =>
        waitForClientResult(store, "run-1", callId, { timeoutMs, ...(signal ? { signal } : {}) }),
    },
    abortSignal: cancel.signal,
    emit: sink(emitted),
    scopeLabel: personalScope("U1"),
  };
  return { store, emitted, cancel, ref };
}

export function connectorTool(
  name: string,
  description: string,
  extra: Partial<McpToolDescriptor> = {},
): McpToolDescriptor {
  return {
    name: `shop_${name}`,
    serverId: "shop",
    serverName: "Shop",
    remoteName: name,
    description,
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
    readOnly: false,
    needsApproval: false,
    ...extra,
  };
}

export function recordingRef(scopeLabel: ToolContextRef["scopeLabel"] = personalScope("U1")) {
  const emitted: Emitted[] = [];
  const ref: ToolContextRef = { current: fakeToolContext(), emit: sink(emitted), scopeLabel };
  return { emitted, ref };
}
