import { spawnSync } from "node:child_process";

export function githubRepoUrl(value: string): string | undefined {
  const url = URL.parse(value.trim());
  if (!url || url.protocol !== "https:" || url.host !== "github.com") return undefined;
  if (url.username || url.password || url.search || url.hash) return undefined;
  const segments = url.pathname
    .replace(/\/$/, "")
    .replace(/\.git$/, "")
    .split("/")
    .slice(1);
  if (segments.length !== 2 || !segments.every((segment) => /^[A-Za-z0-9_.-]+$/.test(segment))) return undefined;
  return `https://github.com/${segments.join("/")}`;
}

export function isGitBranchName(branch: string): boolean {
  return spawnSync("git", ["check-ref-format", "--branch", branch], { stdio: "ignore" }).status === 0;
}

export const QM_SANDBOX_GROUP = "qm";

export function isRenderWorkspaceId(id: string): boolean {
  if (!id.startsWith("tea-") && !id.startsWith("usr-")) return false;
  const body = id.slice(4);
  return body.length > 0 && [...body].every((ch) => (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9"));
}

export function renderRegionError(region: string | undefined, label = "Render region"): string | undefined {
  const resolved = region ?? "oregon";
  if (resolved === "oregon") return undefined;
  return `${label} must be "oregon"; QM is currently supported only in the Oregon region on Render (Render will expand QM hosting to other regions soon)`;
}

export function assertRenderRegion(region: string | undefined, label = "Render region"): "oregon" {
  const error = renderRegionError(region, label);
  if (error) throw new Error(error);
  return "oregon";
}
