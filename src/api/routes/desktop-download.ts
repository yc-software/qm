import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { reportFailure } from "../../util/errors.ts";
import type { ApiCtx, Route } from "./route.ts";

const DESKTOP_RELEASES = "https://github.com/yc-software/qm/releases";
const DESKTOP_FEED = `${DESKTOP_RELEASES}/download/desktop-updates/RELEASES.json`;
const INSTALLER_MAX_BYTES = 64 * 1024 * 1024;

type DesktopFeed = {
  currentRelease?: string;
  releases?: Array<{ version?: string; updateTo?: { url?: string } }>;
  installer?: { url?: string };
};

export async function currentDesktopDownload(
  fetchFeed: typeof fetch = fetch,
): Promise<{ download: string; installer?: string }> {
  const response = await fetchFeed(DESKTOP_FEED);
  if (!response.ok) throw new Error(`desktop release feed returned HTTP ${response.status}`);
  const feed = (await response.json()) as DesktopFeed;
  const download = feed.releases?.find((release) => release.version === feed.currentRelease)?.updateTo?.url;
  if (!download?.startsWith(`${DESKTOP_RELEASES}/download/desktop-v`))
    throw new Error(`desktop release feed names no download for ${feed.currentRelease}`);
  const installer = feed.installer?.url;
  return installer?.startsWith(`${DESKTOP_RELEASES}/download/desktop-v`) && installer.endsWith(".dmg")
    ? { download, installer }
    : { download };
}

async function download(ctx: ApiCtx): Promise<void> {
  const release = await currentDesktopDownload().catch((error: unknown) => {
    reportFailure("desktop download", error);
    return { download: DESKTOP_RELEASES, installer: undefined };
  });
  const fallback = () => void ctx.res.writeHead(302, { location: release.download, "cache-control": "no-store" }).end();
  if (!release.installer) return fallback();
  const upstream = await fetch(release.installer, { signal: AbortSignal.timeout(60_000) }).catch((error: unknown) => {
    reportFailure("desktop installer download", error);
    return null;
  });
  const length = Number(upstream?.headers.get("content-length"));
  if (!upstream?.ok || !upstream.body || !(length > 0 && length <= INSTALLER_MAX_BYTES)) {
    await upstream?.body?.cancel();
    return fallback();
  }
  ctx.res.writeHead(200, {
    "content-type": "application/x-apple-diskimage",
    "content-length": String(length),
    "content-disposition": 'attachment; filename="Install QM.dmg"',
    "cache-control": "no-store",
  });
  await pipeline(Readable.fromWeb(upstream.body), ctx.res).catch((error: unknown) =>
    reportFailure("desktop installer download", error),
  );
}

export const desktopDownloadRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: "/v1/web/desktop/download", auth: "public", tenant: "none", handle: download },
];
