import { test } from "node:test";
import assert from "node:assert/strict";
import { renderAgentApis } from "../src/api/agent-api-catalog.ts";
import { findRoute } from "../src/api/routes/route.ts";
import { apiRoutes, rawRoutes } from "../src/api/routes/index.ts";
import type { CapabilityClaims } from "../src/auth/capability-token.ts";
import { personalScope } from "../src/types.ts";
import { adminOperations } from "../src/tools/admin.ts";

const base: CapabilityClaims = { actorId: "U1", scopeId: personalScope("U1"), exp: Date.now() + 60_000 };

function expand(method: string, path: string): Array<{ method: string; path: string }> {
  const [route = ""] = path.split("?");
  const paths = route
    .split("/")
    .slice(1)
    .map((segment) => (segment.startsWith(":") ? ["x1"] : segment.split("|")))
    .reduce<string[]>((acc, options) => acc.flatMap((prefix) => options.map((o) => `${prefix}/${o}`)), [""]);
  return method.split("|").flatMap((m) => paths.map((p) => ({ method: m, path: p })));
}

function advertised(): Array<{ method: string; path: string }> {
  const listings = [
    renderAgentApis(
      {
        ...base,
        internalAudience: true,
        personAuthority: true,
        memory: { read: [personalScope("U1")], write: personalScope("U1") },
      },
      { isAdmin: true },
      { swarmsEnabled: true, personasEnabled: true },
    ),
    renderAgentApis({ ...base }, { isAdmin: false }, { swarmsEnabled: false, personasEnabled: false }),
  ];
  return listings.flatMap((listing) => listing.endpoints.flatMap(({ method, path }) => expand(method, path)));
}

test("every endpoint the agent API catalog advertises is served by a route an agent token can call", () => {
  const endpoints = advertised();
  assert.ok(endpoints.length > 100, `expected a full listing, got ${endpoints.length}`);
  const unreachable = endpoints.flatMap(({ method, path }) => {
    const found = findRoute(rawRoutes, method, path) ?? findRoute(apiRoutes, method, path);
    return found && (found.route.auth === "either" || typeof found.route.auth === "object")
      ? []
      : [`${method} ${path} (${found ? String(found.route.auth) : "no route"})`];
  });
  assert.deepEqual(unreachable, []);
});

test("a q filter narrows the catalog to matching families with their usage notes", () => {
  const args = [{ ...base }, { isAdmin: false }, { swarmsEnabled: false, personasEnabled: false }] as const;
  const all = renderAgentApis(...args);
  const files = renderAgentApis(...args, "Files upload");
  assert.ok(files.endpoints.length > 0 && files.endpoints.length < all.endpoints.length);
  assert.ok(files.endpoints.some((e) => e.path === "/v1/files/upload-client"));
  assert.ok(files.guidance.some((g) => g.includes("upload-client")));
});

test("an admin's agent reaches every admin-portal route through the catalog or the admin tool, except impersonation", () => {
  const owner = renderAgentApis(
    { ...base, internalAudience: true, personAuthority: true },
    { isAdmin: true, role: "owner", developer: true },
    { swarmsEnabled: true, personasEnabled: true },
  );
  const reachable = [
    ...advertised(),
    ...owner.endpoints.flatMap(({ method, path }) => expand(method, path)),
    ...Object.values(adminOperations).flatMap(({ method, path }) => expand(method, `/v1/admin${path}`)),
  ];
  const reached = new Set(reachable.map(({ method, path }) => findRoute(apiRoutes, method, path)?.route));
  const missed = apiRoutes.flatMap((route) =>
    "path" in route &&
    route.path.startsWith("/v1/admin/") &&
    !reached.has(route) &&
    typeof route.admin?.agent !== "object"
      ? [`${route.method} ${route.path}`]
      : [],
  );
  assert.deepEqual(missed, []);
  const portalOnly = apiRoutes.flatMap((route) =>
    "path" in route && typeof route.admin?.agent === "object" ? [route.path] : [],
  );
  assert.deepEqual(portalOnly, ["/v1/admin/impersonate/stop", "/v1/admin/impersonate"]);
});
