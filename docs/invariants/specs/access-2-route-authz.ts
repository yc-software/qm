import { apiRoutes, rawRoutes } from "../../../src/api/routes/index.ts";
const helpers =
  /administers\w*|asOrgAdmin|isOrgAdmin|manages\w*|canManage\w*|canAdminister\w*|resolveSelfRead|selfReadAudience|authoriz\w*|canRead\w*|canWrite\w*|requireAdmin\w*|owns\w*|mayShare|personOrOwningBot|samePerson|isMember\w*|visibleTo\w*|ForViewer|canSee\w*|readableBy\w*|gate\w*|deps\.control\.\w+|capability\.scopeId|capability\.actorId|actor\??\.p\b|checkAccess\w*|access\w*|permission\w*/g;
const rows: string[] = [];
for (const [kind, list] of [
  ["raw", rawRoutes],
  ["api", apiRoutes],
] as const)
  for (const r of list as any[]) {
    const where = "path" in r ? `${r.method} ${r.path}` : `MATCH`;
    const auth = typeof r.auth === "object" ? `aud:${r.auth.aud}` : r.auth;
    const src = r.handle.toString();
    const hits = [...new Set(src.match(helpers) ?? [])];
    rows.push(
      [kind, where, auth, r.actor ?? "", r.admin ? "admin" : "", hits.join(",") || "<<NONE>>", r.handle.name].join(
        "\t",
      ),
    );
  }
console.log(rows.join("\n"));
