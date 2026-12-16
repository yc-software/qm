import { createHash } from "node:crypto";
import { reportFailure } from "../../util/errors.ts";
import type { ApiCtx, Route } from "./route.ts";

const DESKTOP_RELEASES = "https://github.com/yc-software/qm/releases";
const DESKTOP_FEED = `${DESKTOP_RELEASES}/download/desktop-updates/RELEASES.json`;

type DesktopFeed = {
  currentRelease?: string;
  releases?: Array<{ version?: string; updateTo?: { url?: string } }>;
  installer?: { url?: string; sha256?: string; size?: number };
};
type Installer = { url: string; sha256: string; size: number };

class InstallerUnavailable extends Error {}

let cachedInstaller: { sha256: string; bytes: Promise<Buffer> } | undefined;

export async function currentDesktopDownload(
  fetchFeed: typeof fetch = fetch,
): Promise<{ download: string; installer?: Installer }> {
  const response = await fetchFeed(DESKTOP_FEED);
  if (!response.ok) throw new Error(`desktop release feed returned HTTP ${response.status}`);
  const feed = (await response.json()) as DesktopFeed;
  const download = feed.releases?.find((release) => release.version === feed.currentRelease)?.updateTo?.url;
  if (!download?.startsWith(`${DESKTOP_RELEASES}/download/desktop-v`))
    throw new Error(`desktop release feed names no download for ${feed.currentRelease}`);
  if (!feed.installer) return { download };
  const { url, sha256, size } = feed.installer;
  if (!url?.startsWith(`${DESKTOP_RELEASES}/download/desktop-v`) || !url.endsWith(".dmg"))
    throw new InstallerUnavailable(`desktop release feed names an invalid installer url ${String(url)}`);
  if (!/^[0-9a-f]{64}$/.test(sha256 ?? ""))
    throw new InstallerUnavailable("desktop release feed's installer has no sha256");
  if (!Number.isSafeInteger(size) || size! <= 0)
    throw new InstallerUnavailable(`desktop release feed's installer has an invalid size ${String(size)}`);
  return { download, installer: { url, sha256: sha256!, size: size! } };
}

async function fetchInstaller({ url, sha256, size: limit }: Installer, fetchBytes: typeof fetch): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetchBytes(url, { signal: controller.signal });
    if (!response.ok || !response.body) throw new Error(`desktop installer download returned HTTP ${response.status}`);
    if (Number(response.headers.get("content-length")) > limit)
      throw new Error("desktop installer is larger than expected");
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
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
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
    .writeHead(503, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "retry-after": "60" })
    .end("The QM installer couldn't be downloaded right now. Try again in a minute.\n");
}

async function download(ctx: ApiCtx): Promise<void> {
  const redirect = (location: string) => void ctx.res.writeHead(302, { location, "cache-control": "no-store" }).end();
  let release: Awaited<ReturnType<typeof currentDesktopDownload>>;
  try {
    release = await currentDesktopDownload();
  } catch (error) {
    reportFailure("desktop download", error);
    return error instanceof InstallerUnavailable ? installerUnavailable(ctx) : redirect(DESKTOP_RELEASES);
  }
  if (!release.installer) return redirect(release.download);
  const bytes = await installerBytes(release.installer).catch((error: unknown) => {
    reportFailure("desktop installer download", error);
    return undefined;
  });
  if (!bytes) return installerUnavailable(ctx);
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
