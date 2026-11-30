import "./auto-fake-sprites.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { buildApp, testCore } from "./build-app.ts";
import { testConfig } from "./test-config.ts";
import { createServer } from "../../src/api/server.ts";
import { createPostgresReplayDedupe } from "../../src/auth/replay-dedupe.ts";
import { testDatabaseUrl, testMap } from "./test-database.ts";
import { liveRunBinding, liveRunStore } from "./live-run.ts";
import { mintCapabilityToken, CAPABILITY_TTL_MS, type CapabilityClaims } from "../../src/auth/capability-token.ts";
import { scopeId, type PendingApprovalRecord } from "../../src/types.ts";

export const SECRET = "inv-access-2-secret".repeat(3);
export const CHANNEL = scopeId("channel", "C");
export const ROOT = { key: "k-root", type: "slack", target: "C", audienceScopeId: CHANNEL, label: "#eng" } as const;

export async function startServer(channelMembers: string[]) {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "inv-access-2-")), signingSecret: SECRET }));
  await built.directory.replaceChannels(
    [{ channelId: "C", name: "eng", isPrivate: true }],
    channelMembers.map((principalId) => ({ channelId: "C", principalId })),
  );
  const server = createServer(built.app, {
    ...testCore(built),
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    signingSecret: SECRET,
    runs: liveRunStore(),
    approvals: testMap<PendingApprovalRecord>(),
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (method: string, path: string, token: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json", "x-agent-capability": token },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const close = () => new Promise<void>((r) => server.close(() => r()));
  return { built, base, call, close };
}

export function dmToken(actorId: string, extra: Partial<CapabilityClaims> = {}): Promise<string> {
  const home = scopeId("personal", actorId);
  return mintCapabilityToken(
    {
      actorId,
      scopeId: home,
      destination: { type: "slack", target: `D-${actorId}`, audienceScopeId: home },
      destinations: [{ key: "k-dm", type: "slack", target: `D-${actorId}`, audienceScopeId: home, label: "DM" }],
      defaultDestinationKey: "k-dm",
      exp: Date.now() + CAPABILITY_TTL_MS,
      internalAudience: true,
      personAuthority: true,
      ...liveRunBinding(actorId),
      ...extra,
    },
    SECRET,
  );
}

export function channelToken(actorId: string, members: string[], extra: Partial<CapabilityClaims> = {}) {
  return mintCapabilityToken(
    {
      actorId,
      scopeId: CHANNEL,
      destination: { type: ROOT.type, target: ROOT.target, audienceScopeId: CHANNEL },
      destinations: [ROOT],
      defaultDestinationKey: ROOT.key,
      members: members.map((id) => ({ id, type: "internal" as const })),
      exp: Date.now() + CAPABILITY_TTL_MS,
      internalAudience: true,
      personAuthority: true,
      ...liveRunBinding(actorId),
      ...extra,
    },
    SECRET,
  );
}
