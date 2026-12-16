import { createHash } from "node:crypto";
import { reportFailure } from "../../util/errors.ts";
import type { ApiCtx, Route } from "./route.ts";

const DESKTOP_RELEASES = "https://github.com/yc-software/qm/releases";
const DESKTOP_FEED = `${DESKTOP_RELEASES}/download/desktop-updates/RELEASES.json`;
const INSTALLER_RETRY_SECONDS = 60;
const installerDeadline = () => AbortSignal.timeout(INSTALLER_RETRY_SECONDS * 1000);

type InstallerEntry = { url?: string; sha256?: string; size?: number };
type DesktopFeed = {
  currentRelease?: string;
  releases?: Array<{ version?: string; updateTo?: { url?: string } }>;
  installer?: InstallerEntry;
};
type Installer = { url: string; sha256: string; size: number };

let cachedInstaller: { sha256: string; bytes: Promise<Buffer> } | undefined;

export async function currentDesktopDownload(
  fetchFeed: typeof fetch = fetch,
): Promise<{ download: string; installer?: InstallerEntry }> {
  const response = await fetchFeed(DESKTOP_FEED, { signal: installerDeadline() });
  if (!response.ok) throw new Error(`desktop release feed returned HTTP ${response.status}`);
  const feed = (await response.json()) as DesktopFeed;
  const download = feed.releases?.find((release) => release.version === feed.currentRelease)?.updateTo?.url;
  if (!download?.startsWith(`${DESKTOP_RELEASES}/download/desktop-v`))
    throw new Error(`desktop release feed names no download for ${feed.currentRelease}`);
  return feed.installer ? { download, installer: feed.installer } : { download };
}

export function verifiedInstaller(entry: InstallerEntry | undefined): Installer {
  if (!entry) throw new Error("desktop release feed names no installer");
  const { url, sha256, size } = entry;
  if (!url?.startsWith(`${DESKTOP_RELEASES}/download/desktop-v`) || !url.endsWith(".dmg"))
    throw new Error(`desktop release feed names an invalid installer url ${String(url)}`);
  if (!/^[0-9a-f]{64}$/.test(sha256 ?? "")) throw new Error("desktop release feed's installer has no sha256");
  if (!Number.isSafeInteger(size) || size! <= 0)
    throw new Error(`desktop release feed's installer has an invalid size ${String(size)}`);
  return { url, sha256: sha256!, size: size! };
}

async function fetchInstaller({ url, sha256, size: limit }: Installer, fetchBytes: typeof fetch): Promise<Buffer> {
  const response = await fetchBytes(url, { signal: installerDeadline() });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`desktop installer download returned HTTP ${response.status}`);
  }
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body.cancel();
    throw new Error("desktop installer is larger than expected");
  }
  const chunks: Buffer[] = [];
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw new Error("desktop installer is larger than expected");
    hash.update(chunk);
    chunks.push(Buffer.from(chunk));
  }
  if (size !== limit || hash.digest("hex") !== sha256)
    throw new Error("desktop installer does not match the release feed's checksum");
  return Buffer.concat(chunks, size);
}

export function installerBytes(installer: Installer, fetchBytes: typeof fetch = fetch): Promise<Buffer> {
  if (cachedInstaller?.sha256 === installer.sha256) return cachedInstaller.bytes;
  const entry = { sha256: installer.sha256, bytes: fetchInstaller(installer, fetchBytes) };
  cachedInstaller = entry;
  entry.bytes.catch(() => {
    if (cachedInstaller === entry) cachedInstaller = undefined;
  });
  return entry.bytes;
}

function installerUnavailable(ctx: ApiCtx): void {
  ctx.res
    .writeHead(503, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": String(INSTALLER_RETRY_SECONDS),
    })
    .end("The QM installer couldn't be downloaded right now. Try again in a minute.\n");
}

async function download(ctx: ApiCtx): Promise<void> {
  const named = ctx.url.searchParams.has("company");
  let release: Awaited<ReturnType<typeof currentDesktopDownload>>;
  try {
    release = await currentDesktopDownload();
  } catch (error) {
    reportFailure("desktop download", error);
    if (named) return installerUnavailable(ctx);
    return void ctx.res.writeHead(302, { location: DESKTOP_RELEASES, "cache-control": "no-store" }).end();
  }
  let bytes: Buffer | undefined;
  if (release.installer || named) {
    try {
      bytes = await installerBytes(verifiedInstaller(release.installer));
    } catch (error) {
      reportFailure("desktop installer download", error, named ? "company download" : "falling back to the update zip");
    }
  }
  if (!bytes) {
    if (named) return installerUnavailable(ctx);
    return void ctx.res.writeHead(302, { location: release.download, "cache-control": "no-store" }).end();
  }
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
