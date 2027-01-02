import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  fileArtifactId,
  loadAuthorizedArtifacts,
  type FileArtifact,
  type FileArtifactStore,
} from "../files/file-artifact-store.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";
import type { ComputerToolCall } from "../sessions/session-store.ts";
import type { SandboxResource, SandboxResources } from "../sandbox/sandbox-resources.ts";
import type { ScopeId } from "../types.ts";
import { conversationWebUrl, fileWebUrl } from "../util/conversation-links.ts";
import { errMessage, reportFailure } from "../util/errors.ts";
import { shq } from "../util/shell.ts";
import type { HarnessSession } from "./harness-sessions.ts";

export const SESSION_ARCHIVE_PATH = "/v1/session-archives";
export const HARNESS_ARCHIVE_PATH = "/v1/harness-sessions/archive";
export const SANDBOX_RELEASE_NOTICE_PATH = "/v1/sandboxes/:id/release-notice";
const MAX_LOGS_BYTES = 20 * 1024 * 1024;
const MAX_REPORT_CHARS = 256 * 1024;
const DAY_MS = 86_400_000;
const SWEEP_BATCH = 100;
const COLLECT_TIMEOUT_MS = 90_000;
export const SESSION_ARCHIVE_MAX_BODY_BYTES = Math.ceil((MAX_LOGS_BYTES * 4) / 3) + MAX_REPORT_CHARS * 4 + 4096;

export const sessionArchiveBody = z.strictObject({
  archiveId: z.uuid(),
  label: z
    .string()
    .trim()
    .min(1)
    .transform((label) => label.slice(0, 300))
    .optional(),
  report: z
    .string()
    .min(1)
    .transform((report) =>
      report.length > MAX_REPORT_CHARS
        ? `${report.slice(0, MAX_REPORT_CHARS)}\n\n…report cut at ${MAX_REPORT_CHARS / 1024} KiB; the logs have the rest.`
        : report,
    ),
  logs: z
    .base64()
    .max(Math.ceil((MAX_LOGS_BYTES * 4) / 3))
    .optional(),
});

export const releaseNoticeBody = z.strictObject({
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

interface ListedArchiveFile extends SavedArchiveFile {
  name: string;
  size: number;
}

interface ListedArchive {
  ownerScopeId: ScopeId;
  createdBy: string;
  createdAt: number;
  report: ListedArchiveFile;
  logs?: ListedArchiveFile;
}

interface ArchivePage {
  archives: ListedArchive[];
  nextCursor?: string;
}

export interface SessionArchivesDeps {
  files: FileArtifactStore;
  expiries: DurableMap<ArchiveExpiry>;
  retentionDays: number;
  webUrl?: string;
  sandbox: Pick<Sandbox, "provision" | "run" | "writeFile" | "readFileBytes" | "teardown">;
  computers: Pick<SandboxResources, "getMany">;
  backends: Readonly<Record<string, Pick<Sandbox, "releaseNotices">>>;
  liveHarnessSessions: (ownerScopeId: ScopeId) => Promise<HarnessSession[]>;
  toolCallsOnComputer: (ownerScopeId: ScopeId, sandboxId: string, since: number) => Promise<ComputerToolCall[]>;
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
    let readFailed: string | undefined;
    const calls = await deps
      .toolCallsOnComputer(computer.ownerScopeId, computer.id, Date.parse(computer.createdAt))
      .catch((error) => {
        reportFailure("session archive: read the agent's commands", error, computer.id);
        readFailed = errMessage(error);
        return [];
      });
    const tasks = [...new Set(calls.flatMap((call) => call.title ?? []))];
    const transcript = [
      ...calls.map((call) => JSON.stringify({ ...call, url: conversationWebUrl(deps.webUrl, call.sessionId) })),
      ...(readFailed ? [JSON.stringify({ readFailed })] : []),
    ];
    const handle = await deps.sandbox.provision(computer.ownerScopeId, { sandboxId: computer.id });
    try {
      const work = `.qm-session-archive-${randomUUID()}`;
      const dir = `${handle.rootDir}/${work}`;
      await deps.sandbox.writeFile(handle, `${work}/collect-logs.mjs`, await deps.collectorSource());
      if (transcript.length)
        await deps.sandbox.writeFile(handle, `${work}/agent-commands.jsonl`, transcript.join("\n"));
      const command = [
        "node",
        shq(`${dir}/collect-logs.mjs`),
        "--no-upload",
        `--label ${shq(`${tasks.length ? `${tasks.join("; ")} (${computer.name})` : computer.name}: ${reason}`)}`,
        `--since ${shq(new Date(computer.createdAt).toISOString())}`,
        `--out ${shq(`${dir}/out`)}`,
        ...(transcript.length ? [`--qm-transcript ${shq(`${dir}/agent-commands.jsonl`)}`] : []),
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
      return await save({
        ownerScopeId: computer.ownerScopeId,
        createdBy: computer.createdBy,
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

  async function beforeRetire(computer: SandboxResource): Promise<SavedArchive | undefined> {
    const logPaths = deps.backends[computer.backend]?.releaseNotices?.logPaths;
    return logPaths ? archiveComputer(computer, "retired by QM", logPaths) : undefined;
  }

  async function listSince(since: number, page: { cursor?: string; limit: number }): Promise<ArchivePage> {
    const entries = await deps.expiries.selectEntries({
      afterId: page.cursor ?? String(Math.max(0, since)).padStart(15, "0"),
      limit: page.limit,
    });
    const { artifacts, failed } = await loadAuthorizedArtifacts(
      deps.files,
      entries.flatMap(([, entry]) => entry.fileIds),
      () => true,
    );
    if (failed.size)
      throw new Error(`session archives: could not load ${failed.size} archive files: ${[...failed].join(", ")}`);
    const listed = (artifact: FileArtifact | undefined): ListedArchiveFile | undefined => {
      if (!artifact) return undefined;
      const url = fileWebUrl(deps.webUrl, artifact.id);
      return { id: artifact.id, name: artifact.name, size: artifact.sizeBytes, ...(url ? { url } : {}) };
    };
    const archives = entries.flatMap(([, entry]): ListedArchive[] => {
      const [reportFile, logsFile] = entry.fileIds.map((id) => artifacts.get(id));
      const report = listed(reportFile);
      if (!reportFile || !report || reportFile.createdAt < since) return [];
      const logs = listed(logsFile);
      return [
        {
          ownerScopeId: reportFile.ownerScopeId,
          createdBy: reportFile.createdBy,
          createdAt: reportFile.createdAt,
          report,
          ...(logs ? { logs } : {}),
        },
      ];
    });
    const last = entries.at(-1);
    return { archives, ...(entries.length === page.limit && last ? { nextCursor: last[0] } : {}) };
  }

  return { save, releaseNotice, beforeRetire, listSince, collectorSource: deps.collectorSource };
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
