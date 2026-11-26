import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { App } from "../src/api/app-types.ts";
import type { ServerDeps } from "../src/api/deps.ts";
import { createServer } from "../src/api/server.ts";
import { bindBootTenant } from "../src/tenants/boot.ts";
import type { ScreenEvent, ScreenEventInput, ScreenEventStore } from "../src/screen/store.ts";
import { scopeId, type ScopeId } from "../src/types.ts";
import { browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";

function memoryScreenStore(): ScreenEventStore {
  const rows: ScreenEvent[] = [];
  return {
    async ingest(_tenant, scopeId, events: readonly ScreenEventInput[]) {
      let inserted = 0;
      for (const e of events) {
        if (rows.some((r) => r.scopeId === scopeId && r.contentHash === e.contentHash && r.capturedAt === e.capturedAt))
          continue;
        rows.push({
          id: e.id ?? `evt-${rows.length + 1}`,
          scopeId,
          capturedAt: e.capturedAt,
          appName: e.appName,
          bundleId: e.bundleId ?? null,
          windowTitle: e.windowTitle ?? null,
          browserUrl: e.browserUrl ?? null,
          textContent: e.textContent,
          source: e.source ?? "a11y",
          contentHash: e.contentHash,
          createdAt: Date.now(),
        });
        inserted++;
      }
      return inserted;
    },
    async search(_tenant, scopeId, q) {
      return rows
        .filter((r) => r.scopeId === scopeId)
        .filter((r) => !q.app || r.appName.toLowerCase().includes(q.app.toLowerCase()))
        .filter((r) => q.since === undefined || r.capturedAt >= q.since)
        .filter((r) => q.until === undefined || r.capturedAt <= q.until)
        .filter(
          (r) =>
            !q.query ||
            `${r.appName} ${r.windowTitle ?? ""} ${r.browserUrl ?? ""} ${r.textContent}`
              .toLowerCase()
              .includes(q.query.toLowerCase()),
        )
        .sort((a, b) => b.capturedAt - a.capturedAt)
        .slice(0, q.limit ?? 25);
    },
    async timeline(tenant, scopeId, q) {
      return this.search(tenant, scopeId, q);
    },
    async clear(_tenant, scopeId, since) {
      let removed = 0;
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        if (row && row.scopeId === scopeId && (since === undefined || row.capturedAt >= since)) {
          rows.splice(i, 1);
          removed++;
        }
      }
      return removed;
    },
  };
}

await bindBootTenant(async () => "00000000-0000-0000-0000-000000000001");

test("screen routes enforce feature flag, isolate scopes, ingest, search, and clear", async (t) => {
  const store = memoryScreenStore();
  const enabledScopes = new Set<ScopeId>([scopeId("personal", "alice")]);
  const server = createServer(
    {} as App,
    {
      signingSecret: "screen-route-signing-secret-0123456789",
      replayDedupe: { claim: async () => true },
      ...browserSessionDeps,
      featureFlags: {
        enabled: async (name: string, scope: ScopeId) => name === "screen_recorder" && enabledScopes.has(scope),
      },
      screenEvents: store,
    } as unknown as ServerDeps,
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const origin = browserSessionDeps.portalUrl;
  const as = (user: string) => ({
    cookie: browserSessionCookie(user, { tenant: "00000000-0000-0000-0000-000000000001" }),
    origin,
    "content-type": "application/json",
  });

  assert.deepEqual(await (await fetch(`${base}/api/screen`, { headers: as("alice") })).json(), {
    enabled: true,
    user: "alice",
  });
  assert.deepEqual(await (await fetch(`${base}/api/screen`, { headers: as("bob") })).json(), {
    enabled: false,
    user: null,
  });

  const denied = await fetch(`${base}/api/screen/events`, {
    method: "POST",
    headers: as("bob"),
    body: JSON.stringify({ events: [] }),
  });
  assert.equal(denied.status, 403);

  const ingested = await fetch(`${base}/api/screen/events`, {
    method: "POST",
    headers: as("alice"),
    body: JSON.stringify({
      events: [
        {
          capturedAt: 1000,
          appName: "Safari",
          windowTitle: "Screenpipe",
          browserUrl: "https://screenpi.pe",
          textContent: "event driven capture",
          contentHash: "hash-1",
        },
      ],
    }),
  });
  assert.deepEqual([ingested.status, await ingested.json()], [200, { ok: true, inserted: 1 }]);

  const found = await fetch(`${base}/api/screen/events?q=event`, { headers: as("alice") });
  assert.equal(found.status, 200);
  const body = (await found.json()) as { events: ScreenEvent[] };
  assert.equal(body.events.length, 1);
  assert.equal(body.events[0]?.appName, "Safari");

  const cleared = await fetch(`${base}/api/screen/events`, { method: "DELETE", headers: as("alice") });
  assert.deepEqual([cleared.status, await cleared.json()], [200, { ok: true, deleted: 1 }]);
});
