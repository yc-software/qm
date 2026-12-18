import { test } from "node:test";
import assert from "node:assert/strict";
import { apiRoutes, rawRoutes } from "../../src/api/routes/index.ts";
import { mintCapabilityToken, SANDBOX_MODEL_AUD } from "../../src/auth/capability-token.ts";
import { scopeId } from "../../src/types.ts";
import { startServer, SECRET } from "../support/invariants-access-2.ts";

type AnyRoute = { method?: string; path?: string; auth: unknown; tenant?: unknown };
const all = [...rawRoutes, ...apiRoutes] as unknown as AnyRoute[];
const acceptsCapability = (r: AnyRoute) => r.auth === "either" || typeof r.auth === "object";
const concrete = all.filter((r) => acceptsCapability(r) && r.path && r.method);

function fill(path: string): string {
  return path.replace(/:[A-Za-z]+/g, "inv-x");
}

test("I6: every capability-accepting route takes its tenant from the token", () => {
  const offenders = all
    .filter(acceptsCapability)
    .filter((r) => r.tenant === "none" || (typeof r.tenant === "object" && r.tenant !== null))
    .map((r) => `${r.method ?? "MATCH"} ${r.path ?? ""}`);
  assert.deepEqual(offenders, []);
});

test("I1-I3: expired, foreign-signed and narrow non-expiring tokens are refused on every capability route", async () => {
  const { call, close } = await startServer(["U1"]);
  const base = {
    actorId: "U1",
    scopeId: scopeId("personal", "U1"),
    internalAudience: true,
    personAuthority: true,
  };
  const expired = await mintCapabilityToken({ ...base, exp: Date.now() - 1 }, SECRET);
  const foreign = await mintCapabilityToken({ ...base, exp: Date.now() + 60_000 }, "some-other-secret".repeat(3));
  const forever = await mintCapabilityToken({ ...base, exp: 0, aud: SANDBOX_MODEL_AUD }, SECRET);
  const bad: string[] = [];
  try {
    assert.ok(concrete.length > 150, `expected the full route table, saw ${concrete.length}`);
    for (const r of concrete) {
      const path = fill(r.path!);
      const body = r.method === "GET" || r.method === "HEAD" ? undefined : {};
      for (const [label, token, ok] of [
        ["expired", expired, (s: number) => s === 401 || s === 403],
        ["foreign", foreign, (s: number) => s === 401 || s === 403],
        ...(r.auth === "either"
          ? ([["exp0-sandbox-model", forever, (s: number) => s === 401 || s === 403]] as const)
          : []),
      ] as const) {
        const res = await call(r.method!, path, token, body);
        await res.arrayBuffer();
        if (!ok(res.status)) bad.push(`${label} ${r.method} ${r.path} -> ${res.status}`);
      }
    }
  } finally {
    await close();
  }
  assert.deepEqual(bad, []);
});
