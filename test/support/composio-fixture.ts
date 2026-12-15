import type { ServerResponse } from "node:http";
import type { CapabilityClaims } from "../../src/auth/capability-token.ts";
import type { ApiCtx } from "../../src/api/routes/route.ts";
import type { ServerDeps } from "../../src/api/deps.ts";
import { createKeychain } from "../../src/credentials/keychain.ts";
import { deriveConnectorKey } from "../../src/connectors/connector-client-store.ts";
import { personalScope } from "../../src/types.ts";
import { testAdvisoryLock, testMap } from "./test-database.ts";
import { testTenant } from "./test-tenant.ts";
import { liveRunClaims, liveRunStore } from "./live-run.ts";
import { testCore } from "./build-app.ts";

export const composioCap: CapabilityClaims = {
  ...liveRunClaims("alice"),
  sessionId: "test-session",
  actorId: "alice",
  scopeId: personalScope("alice"),
  ownerConnections: true,
  exp: Date.now() + 60_000,
};

export type ComposioCallOptions = { capability?: CapabilityClaims; actor?: string };

export async function composioFixture() {
  const keychain = createKeychain({
    creds: testMap(),
    grants: testMap(),
    asks: testMap(),
    lock: testAdvisoryLock(),
    key: deriveConnectorKey("composio-test"),
  });
  await keychain.save({ ownerId: "alice", service: "composio", envKey: "COMPOSIO_API_KEY", secret: "private-key" });
  const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> | null }> = [];
  const replies: unknown[] = [];
  const audits: string[] = [];
  const deps: Partial<ServerDeps> = {
    ...testCore(),
    keychain,
    serviceCreds: keychain,
    auditLog: {
      record: (_t: unknown, e: { action: string }) => audits.push(e.action),
    } as unknown as ServerDeps["auditLog"],
    runs: liveRunStore(),
    composioFetch: (async (input, init) => {
      calls.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      if (reply instanceof Response) return reply;
      return Response.json(reply);
    }) as typeof fetch,
  };
  const ctx = (path: string, res: ServerResponse, body: unknown, options: ComposioCallOptions): ApiCtx =>
    ({
      deps,
      res,
      tenant: testTenant,
      url: new URL(path, "http://localhost"),
      body,
      capability: "capability" in options ? options.capability : composioCap,
      actor: options.actor ? { p: options.actor, exp: Date.now() + 60_000 } : null,
    }) as unknown as ApiCtx;
  return { ctx, calls, replies, audits, deps };
}
