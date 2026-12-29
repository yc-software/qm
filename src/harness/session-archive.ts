import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { DeliveryStore } from "../delivery/delivery-store.ts";
import { fileArtifactId, type FileArtifactStore } from "../files/file-artifact-store.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";
import type { SandboxResource, SandboxResources } from "../sandbox/sandbox-resources.ts";
import type { Destination, ScopeId } from "../types.ts";
import { fileWebUrl } from "../util/conversation-links.ts";
import { reportFailure } from "../util/errors.ts";
import { shq } from "../util/shell.ts";
import type { HarnessSession } from "./harness-sessions.ts";

export const SESSION_ARCHIVE_PATH = "/v1/session-archives";
export const HARNESS_ARCHIVE_PATH = "/v1/harness-sessions/archive";
export const SANDBOX_RELEASE_NOTICE_PATH = "/v1/sandboxes/:id/release-notice";
// An upload is held whole in memory while it is saved, and the request body limit below is
// sized from it; 20 MiB fits a capped Claude Code transcript plus app logs once compressed.
const MAX_LOGS_BYTES = 20 * 1024 * 1024;
const MAX_REPORT_CHARS = 256 * 1024;
const DAY_MS = 86_400_000;
const SWEEP_BATCH = 100;
// The devbox manager waits 150 s for a release notice before destroying the box; collecting
// must finish inside that with time left to read the bundle back and save it.
const COLLECT_TIMEOUT_MS = 90_000;
export const SESSION_ARCHIVE_MAX_BODY_BYTES = Math.ceil((MAX_LOGS_BYTES * 4) / 3) + MAX_REPORT_CHARS * 4 + 4096;

export const sessionArchiveBody = z.strictObject({
  archiveId: z.uuid(),
  // Only names the archive in its thread post; a long one is cut, not refused, so the logs still save.
  label: z
    .string()
    .trim()
    .min(1)
    .transform((label) => label.slice(0, 300))
    .optional(),
  report: z.string().min(1).max(MAX_REPORT_CHARS),
  logs: z
    .base64()
    .max(Math.ceil((MAX_LOGS_BYTES * 4) / 3))
    .optional(),
});

export const releaseNoticeBody = z.strictObject({
  // The reason only labels the archive's thread post, so a long one is cut rather than refused:
  // refusing it would lose the archive of a box that is about to go.
  reason: z
    .string()
    .trim()
    .min(1)
    .transform((reason) => reason.slice(0, 300))
    .refine((reason) => !reason.includes("<") && !reason.includes(">"), "reason may not contain < or >"),
});

export interface SessionArchive {
  ownerScopeId: ScopeId;
  createdBy: string;
  destination?: Destination;
  label: string;
  body: z.infer<typeof sessionArchiveBody>;
}

export interface SavedArchiveFile {
  id: string;
  url?: string;
}

export interface SavedArchive {
  report: SavedArchiveFile;
  logs?: SavedArchiveFile;
}

export interface ArchiveExpiry {
  fileIds: string[];
  expiresAt: number;
}

export interface SessionArchivesDeps {
  files: FileArtifactStore;
  deliveries: Pick<DeliveryStore, "enqueue">;
  expiries: DurableMap<ArchiveExpiry>;
  retentionDays: number;
  webUrl?: string;
  sandbox: Pick<Sandbox, "provision" | "run" | "writeFile" | "readFileBytes" | "teardown">;
  computers: Pick<SandboxResources, "getMany">;
  backends: Readonly<Record<string, Pick<Sandbox, "releaseNotices">>>;
  liveHarnessSessions: (ownerScopeId: ScopeId) => Promise<HarnessSession[]>;
  collectorSource: () => Promise<string>;
  now?: () => number;
}

export type SessionArchives = ReturnType<typeof createSessionArchives>;

export function createSessionArchives(deps: SessionArchivesDeps) {
  const now = deps.now ?? Date.now;

  async function save(archive: SessionArchive): Promise<SavedArchive> {
    const { archiveId, report, logs } = archive.body;
    const stamp = archiveId.slice(0, 8);
    let createdAt = now();
    const put = async (index: number, name: string, mimetype: string, data: Uint8Array): Promise<SavedArchiveFile> => {
      const id = fileArtifactId(`session-archive:${archive.ownerScopeId}:${archiveId}`, "out", index);
      const { artifact } = await deps.files.put({
        id,
        ownerScopeId: archive.ownerScopeId,
        createdBy: archive.createdBy,
        name,
        path: `artifacts/${id}/${name}`,
        mimetype,
        data,
        direction: "out",
        maxBytes: MAX_LOGS_BYTES,
      });
      createdAt = Math.min(createdAt, artifact.createdAt);
      const url = fileWebUrl(deps.webUrl, id);
      return url ? { id, url } : { id };
    };
    const saved: SavedArchive = {
      report: await put(0, `session-report-${stamp}.md`, "text/markdown", Buffer.from(report)),
      ...(logs
        ? { logs: await put(1, `session-logs-${stamp}.tar.gz`, "application/gzip", Buffer.from(logs, "base64")) }
        : {}),
    };
    if (deps.retentionDays > 0) {
      const expiresAt = createdAt + deps.retentionDays * DAY_MS;
      await deps.expiries.put(`${String(expiresAt).padStart(15, "0")}:${archiveId}`, {
        fileIds: [saved.report.id, ...(saved.logs ? [saved.logs.id] : [])],
        expiresAt,
      });
    }
    if (archive.destination) {
      const link = (label: string, file: SavedArchiveFile) =>
        file.url ? `[${label}](${file.url})` : `${label} (file ${file.id})`;
      await deps.deliveries.enqueue({
        destination: archive.destination,
        idempotencyKey: `session-archive:${archiveId}`,
        text: [
          `Session logs saved for *${archive.label}*:`,
          `• ${link("report of problems hit", saved.report)}`,
          saved.logs
            ? `• ${link("logs, secrets scrubbed", saved.logs)}`
            : "• no logs uploaded (none found, or too large); the report says which",
        ].join("\n"),
      });
    }
    return saved;
  }

  async function releaseNotice(
    computerId: string,
    authorization: string | undefined,
    notice: z.infer<typeof releaseNoticeBody>,
  ): Promise<"not_found" | "unauthorized" | "retired" | SavedArchive> {
    const fromABackend = Object.values(deps.backends).some((b) => b.releaseNotices?.authorized(authorization));
    if (!fromABackend) return "unauthorized";
    const [computer] = await deps.computers.getMany([computerId]);
    if (!computer) return "not_found";
    const notices = deps.backends[computer.backend]?.releaseNotices;
    if (!notices?.authorized(authorization)) return "unauthorized";
    if (computer.state === "retired") return "retired";
    return archiveComputer(computer, notice.reason, notices.logPaths);
  }

  async function archiveComputer(
    computer: SandboxResource,
    reason: string,
    logPaths: readonly string[],
  ): Promise<SavedArchive> {
    const sessions = (await deps.liveHarnessSessions(computer.ownerScopeId)).filter((s) => s.sandboxId === computer.id);
    const handle = await deps.sandbox.provision(computer.ownerScopeId, { sandboxId: computer.id });
    try {
      const work = `.qm-session-archive-${randomUUID()}`;
      const dir = `${handle.rootDir}/${work}`;
      await deps.sandbox.writeFile(handle, `${work}/collect-logs.mjs`, await deps.collectorSource());
      const command = [
        "node",
        shq(`${dir}/collect-logs.mjs`),
        "--no-upload",
        `--label ${shq(`${computer.name}: ${reason}`)}`,
        `--since ${shq(new Date(computer.createdAt).toISOString())}`,
        `--out ${shq(`${dir}/out`)}`,
        ...logPaths.map((path) => `--path ${shq(path)}`),
        ...sessions.flatMap((s) => [
          `--harness-dir "$HOME"/${shq(`.qm-harness/${s.id}`)}`,
          ...(s.nativeSessionId ? [`--claude-session ${shq(s.nativeSessionId)}`] : []),
        ]),
      ].join(" ");
      const ran = await deps.sandbox.run(handle, command, { timeoutMs: COLLECT_TIMEOUT_MS });
      const report = ran.code === 0 ? await deps.sandbox.readFileBytes(handle, `${work}/out/report.md`) : null;
      if (!report)
        throw new Error(`collecting logs failed (exit ${ran.code}): ${(ran.stderr || ran.stdout).slice(-500)}`);
      const logs = await deps.sandbox.readFileBytes(handle, `${work}/out/logs.tar.gz`);
      const destination =
        sessions.toSorted((a, b) => b.createdAt - a.createdAt).find((s) => s.destination)?.destination ??
        computer.origin;
      return await save({
        ownerScopeId: computer.ownerScopeId,
        createdBy: computer.createdBy,
        ...(destination ? { destination } : {}),
        label: `${computer.name} before release (${reason})`,
        body: {
          archiveId: randomUUID(),
          report: Buffer.from(report).toString("utf8"),
          ...(logs && logs.byteLength <= MAX_LOGS_BYTES ? { logs: Buffer.from(logs).toString("base64") } : {}),
        },
      });
    } finally {
      await deps.sandbox
        .teardown(handle, { keepWarm: true })
        .catch((error) => reportFailure("session archive: teardown", error, computer.id));
    }
  }

  // QM retiring a computer itself saves the logs its provider names, as the provider's own
  // release notice would; a provider that names none has nothing to save beyond stopped sessions.
  async function beforeRetire(computer: SandboxResource): Promise<SavedArchive | undefined> {
    const logPaths = deps.backends[computer.backend]?.releaseNotices?.logPaths;
    return logPaths ? archiveComputer(computer, "retired by QM", logPaths) : undefined;
  }

  return { save, releaseNotice, beforeRetire, collectorSource: deps.collectorSource };
}

export async function sweepExpiredArchives(
  deps: { files: Pick<FileArtifactStore, "delete">; expiries: DurableMap<ArchiveExpiry> },
  now: number,
): Promise<number> {
  let swept = 0;
  for (;;) {
    const due = (await deps.expiries.selectEntries({ limit: SWEEP_BATCH })).filter(
      ([, entry]) => entry.expiresAt <= now,
    );
    let deleted = 0;
    for (const [key, entry] of due) {
      try {
        for (const id of entry.fileIds) await deps.files.delete(id);
        await deps.expiries.delete(key);
        deleted++;
      } catch (e) {
        reportFailure("session archives: delete expired archive", e, key);
      }
    }
    swept += deleted;
    if (due.length < SWEEP_BATCH || deleted === 0) return swept;
  }
}
