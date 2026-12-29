import { z } from "zod";
import type { DeliveryStore } from "../delivery/delivery-store.ts";
import { fileArtifactId, type FileArtifactStore } from "../files/file-artifact-store.ts";
import type { Destination, ScopeId } from "../types.ts";
import { fileWebUrl } from "../util/conversation-links.ts";

export const SESSION_ARCHIVE_PATH = "/v1/session-archives";
export const HARNESS_ARCHIVE_PATH = "/v1/harness-sessions/archive";
const MAX_LOGS_BYTES = 20 * 1024 * 1024;
const MAX_REPORT_CHARS = 256 * 1024;
export const SESSION_ARCHIVE_MAX_BODY_BYTES = Math.ceil((MAX_LOGS_BYTES * 4) / 3) + MAX_REPORT_CHARS * 4 + 4096;

export const sessionArchiveBody = z.strictObject({
  archiveId: z.uuid(),
  label: z.string().trim().min(1).max(300).optional(),
  report: z.string().min(1).max(MAX_REPORT_CHARS),
  logs: z
    .base64()
    .max(Math.ceil((MAX_LOGS_BYTES * 4) / 3))
    .optional(),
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

export async function saveSessionArchive(
  deps: { files: FileArtifactStore; deliveries: Pick<DeliveryStore, "enqueue">; webUrl?: string },
  archive: SessionArchive,
): Promise<{ report: SavedArchiveFile; logs?: SavedArchiveFile }> {
  const { archiveId, report, logs } = archive.body;
  const stamp = archiveId.slice(0, 8);
  const save = async (index: number, name: string, mimetype: string, data: Uint8Array): Promise<SavedArchiveFile> => {
    const id = fileArtifactId(`session-archive:${archive.ownerScopeId}:${archiveId}`, "out", index);
    await deps.files.put({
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
    const url = fileWebUrl(deps.webUrl, id);
    return url ? { id, url } : { id };
  };
  const saved = {
    report: await save(0, `session-report-${stamp}.md`, "text/markdown", Buffer.from(report)),
    ...(logs
      ? { logs: await save(1, `session-logs-${stamp}.tar.gz`, "application/gzip", Buffer.from(logs, "base64")) }
      : {}),
  };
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
