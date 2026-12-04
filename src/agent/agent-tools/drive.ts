import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { BotDrive } from "../../api/app-bot-rooms.ts";
import type { DriveChange, DriveRevision } from "../../drive/drive-store.ts";
import { collectBytes } from "../../util/bytes.ts";
import { errMessage } from "../../util/errors.ts";
import { tryDecodeUtf8 } from "../../util/text.ts";
import { text, type ToolKit } from "./kit.ts";

const PAGE = 50;
const PATH = Type.String({ description: "File path inside the Drive, like reports/brief.md." });

const sizeOf = (revision: DriveRevision): string => (revision.deleted ? "deleted" : `${revision.size} bytes`);

const versionLine = (revision: DriveRevision): string =>
  `${revision.path} version ${revision.seq} (${sizeOf(revision)}, etag ${revision.etag})`;

export function driveTools(kit: ToolKit) {
  const { ref, recordCall, recordResult } = kit;

  async function run(callId: string, call: Record<string, unknown>, work: (drive: BotDrive) => Promise<string>) {
    const summary = { tool: "drive", ...call };
    await recordCall(callId, summary);
    try {
      const drive = await ref.current?.drive?.();
      if (!drive) throw new Error("this chat has no Drive, or access to its Bot has ended");
      return await recordResult(callId, summary, text(await work(drive)));
    } catch (e) {
      const msg = errMessage(e);
      return recordResult(callId, { ...summary, error: msg }, text(`[drive failed] ${msg}`), true);
    }
  }

  async function commit(drive: BotDrive, change: DriveChange): Promise<string> {
    const result = await drive.commit(change);
    if (result.ok) return `Saved ${versionLine(result.revision)}`;
    const head = result.head ? ` Current: ${versionLine(result.head)}.` : "";
    throw new Error(`${result.reason.replace("_", " ")} on ${change.path}.${head}`);
  }

  const list = defineTool({
    name: "list",
    label: "list",
    description:
      "List the files in this Bot's Drive, the folder the Bot and its Workers share. Every action reads and writes saved versions held by QM, not the sandbox disk.",
    parameters: Type.Object({
      after: Type.Optional(Type.String({ description: "Continue after this path when a listing was cut off." })),
    }),
    execute: (callId, params) =>
      run(callId, { action: "list" }, async (drive) => {
        const found = await drive.list({ ...(params.after ? { after: params.after } : {}), limit: PAGE + 1 });
        const files = found.slice(0, PAGE);
        const more = found.length > PAGE ? `\n[more files: list again with after "${files.at(-1)!.path}"]` : "";
        return files.length
          ? files.map((file) => `${file.path} (${sizeOf(file)}, version ${file.seq})`).join("\n") + more
          : "The Drive has no files yet.";
      }),
  });

  const read = defineTool({
    name: "read",
    label: "read",
    description: "Read one Drive file as text: its latest saved version, or an older one by version number.",
    parameters: Type.Object({ path: PATH, version: Type.Optional(Type.Integer({ minimum: 1 })) }),
    execute: (callId, params) =>
      run(callId, { action: "read", path: params.path }, async (drive) => {
        const opened = await drive.open(params.path, params.version);
        if (!opened) throw new Error(`no such file: ${params.path}; list shows the Drive's files`);
        const body = tryDecodeUtf8((await collectBytes(opened.stream)).data);
        if (body === null) throw new Error(`${params.path} is not UTF-8 text, so it cannot be read here`);
        return `[${versionLine(opened.revision)}]\n${body}`;
      }),
  });

  const write = defineTool({
    name: "write",
    label: "write",
    description:
      "Save a text file to the Drive as a new version. Pass the etag you last read to refuse the save if someone changed the file since.",
    parameters: Type.Object({
      path: PATH,
      content: Type.String(),
      etag: Type.Optional(Type.String({ description: "Etag of the version this edit is based on." })),
    }),
    execute: (callId, params) =>
      run(callId, { action: "write", path: params.path }, (drive) =>
        commit(drive, {
          opId: callId,
          path: params.path,
          content: Buffer.from(params.content, "utf8"),
          ...(params.etag ? { baseEtag: params.etag } : {}),
        }),
      ),
  });

  const history = defineTool({
    name: "history",
    label: "history",
    description: "List the saved versions of one Drive file, newest first.",
    parameters: Type.Object({
      path: PATH,
      before: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: "Continue with versions older than this one when a listing was cut off.",
        }),
      ),
    }),
    execute: (callId, params) =>
      run(callId, { action: "history", path: params.path }, async (drive) => {
        const found = await drive.history(params.path, {
          ...(params.before ? { before: params.before } : {}),
          limit: PAGE + 1,
        });
        const revisions = found.slice(0, PAGE);
        if (!revisions.length) return `no such file: ${params.path}`;
        const more =
          found.length > PAGE ? `\n[older versions: history again with before ${revisions.at(-1)!.seq}]` : "";
        const lines = revisions.map(
          (revision) => `version ${revision.seq} (${sizeOf(revision)}, by ${revision.actor})`,
        );
        return `${params.path}\n${lines.join("\n")}${more}`;
      }),
  });

  const restore = defineTool({
    name: "restore",
    label: "restore",
    description: "Bring back an older version of a Drive file by saving it again as the newest version.",
    parameters: Type.Object({ path: PATH, version: Type.Integer({ minimum: 1 }) }),
    execute: (callId, params) =>
      run(callId, { action: "restore", path: params.path, version: params.version }, (drive) =>
        commit(drive, { opId: callId, path: params.path, restoreSeq: params.version }),
      ),
  });

  return { list, read, write, history, restore };
}
