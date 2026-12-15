import { createHash } from "node:crypto";
import { reportFailure } from "../../util/errors.ts";
import type { ApiCtx, Route } from "./route.ts";

const DESKTOP_RELEASES = "https://github.com/yc-software/qm/releases";
const DESKTOP_FEED = `${DESKTOP_RELEASES}/download/desktop-updates/RELEASES.json`;
const INSTALLER_MAX_BYTES = 64 * 1024 * 1024;

type DesktopFeed = {
  currentRelease?: string;
  releases?: Array<{ version?: string; updateTo?: { url?: string } }>;
  installer?: { url?: string; sha256?: string };
};
type Installer = { url: string; sha256: string };

let cachedInstaller: { sha256: string; bytes: Buffer } | undefined;

export async function currentDesktopDownload(
  fetchFeed: typeof fetch = fetch,
): Promise<{ download: string; installer?: Installer }> {
  const response = await fetchFeed(DESKTOP_FEED);
  if (!response.ok) throw new Error(`desktop release feed returned HTTP ${response.status}`);
  const feed = (await response.json()) as DesktopFeed;
  const download = feed.releases?.find((release) => release.version === feed.currentRelease)?.updateTo?.url;
  if (!download?.startsWith(`${DESKTOP_RELEASES}/download/desktop-v`))
    throw new Error(`desktop release feed names no download for ${feed.currentRelease}`);
  const { url, sha256 } = feed.installer ?? {};
  return url?.startsWith(`${DESKTOP_RELEASES}/download/desktop-v`) &&
    url.endsWith(".dmg") &&
    /^[0-9a-f]{64}$/.test(sha256 ?? "")
    ? { download, installer: { url, sha256: sha256! } }
    : { download };
}

async function installerBytes({ url, sha256 }: Installer): Promise<Buffer> {
  if (cachedInstaller?.sha256 === sha256) return cachedInstaller.bytes;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  const response = await fetch(url, { signal: controller.signal }).finally(() => clearTimeout(timer));
  if (!response.ok) throw new Error(`desktop installer download returned HTTP ${response.status}`);
  if (Number(response.headers.get("content-length")) > INSTALLER_MAX_BYTES)
    throw new Error("desktop installer is larger than expected");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== sha256)
    throw new Error("desktop installer does not match the release feed's checksum");
  cachedInstaller = { sha256, bytes };
  return bytes;
}

async function download(ctx: ApiCtx): Promise<void> {
  const release = await currentDesktopDownload().catch((error: unknown) => {
    reportFailure("desktop download", error);
    return { download: DESKTOP_RELEASES, installer: undefined };
  });
  const bytes =
    release.installer &&
    (await installerBytes(release.installer).catch((error: unknown) => {
      reportFailure("desktop installer download", error);
      return undefined;
    }));
  if (!bytes) return void ctx.res.writeHead(302, { location: release.download, "cache-control": "no-store" }).end();
  ctx.res
    .writeHead(200, {
      "content-type": "application/x-apple-diskimage",
      "content-length": String(bytes.length),
      "content-disposition": 'attachment; filename="Install QM.dmg"',
      "cache-control": "no-store",
    })
    .end(bytes);
}

export const desktopDownloadRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: "/v1/web/desktop/download", auth: "public", tenant: "none", handle: download },
];
