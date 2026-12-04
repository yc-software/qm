import { html, nothing, render, type TemplateResult } from "lit";
import { api, ApiError, webFetch, withBase } from "./core-bridge";
import { openFilePreview } from "./file-open";
import { listRowsTpl } from "./list-page";
import { formatBytes, relTime } from "./ui";
import { errMessage } from "../../chassis/src/errors";

export interface DriveFile {
  seq: number;
  path: string;
  etag: string;
  size: number;
  deleted: boolean;
  actorName: string;
  createdAt: number;
}

interface DriveChange {
  path: string;
  baseEtag?: string | null;
  text?: string;
  delete?: true;
  restoreSeq?: number;
}

const driveUrl = (chatId: string, rest = ""): string => `/api/sessions/${encodeURIComponent(chatId)}/drive${rest}`;
const contentUrl = (chatId: string, path: string, seq?: number): string =>
  withBase(driveUrl(chatId, `/content?path=${encodeURIComponent(path)}${seq ? `&seq=${seq}` : ""}`));

export async function fetchDrive(chatId: string, after?: string): Promise<{ files: DriveFile[]; next?: string }> {
  return api(driveUrl(chatId, after ? `?after=${encodeURIComponent(after)}` : ""));
}

async function save(chatId: string, change: DriveChange): Promise<void> {
  await api(driveUrl(chatId), {
    method: "POST",
    body: JSON.stringify({ changes: [{ opId: crypto.randomUUID(), ...change }] }),
  });
}

function saveError(e: unknown): string {
  if (e instanceof ApiError && e.status === 409)
    return "Someone saved a newer version while you were editing. Close this, open the file again, and redo your change.";
  return errMessage(e, "Couldn't save. Try again.");
}

function openDriveFile(chatId: string, file: DriveFile | null, done: () => void): void {
  const dialog = document.createElement("dialog");
  dialog.className = "project-dialog bot-drive-dialog";
  dialog.setAttribute("aria-label", file?.path ?? "New file");
  let path = file?.path ?? "";
  let text: string | null = file ? null : "";
  let versions: DriveFile[] = [];
  let error = "";
  let busy = false;
  const close = () => dialog.close();
  dialog.addEventListener("close", () => {
    render(nothing, dialog);
    dialog.remove();
  });
  const run = async (change: DriveChange) => {
    busy = true;
    error = "";
    draw();
    try {
      await save(chatId, change);
      done();
      close();
    } catch (e) {
      error = saveError(e);
      busy = false;
      draw();
    }
  };
  const versionTpl = (version: DriveFile, latest: boolean): TemplateResult =>
    html`<div class="list-row bot-drive-version">
      <span class="list-row-title"
        >${version.deleted ? "Deleted" : `Version ${version.seq}`}${latest ? " · current" : ""}</span
      >
      <span class="list-row-meta">${version.actorName} · ${relTime(version.createdAt)}</span>
      ${
        version.deleted
          ? nothing
          : html`<button
              class="btn"
              type="button"
              @click=${() => openFilePreview(version.path, contentUrl(chatId, version.path, version.seq))}
            >
              View
            </button>`
      }
      ${
        version.deleted || latest
          ? nothing
          : html`<button
              class="btn"
              type="button"
              ?disabled=${busy}
              @click=${() => run({ path: version.path, restoreSeq: version.seq })}
            >
              Restore
            </button>`
      }
    </div>`;
  const draw = () =>
    render(
      html`<div class="project-dialog-head"><strong dir="auto">${file?.path ?? "New file"}</strong></div>
        ${
          file
            ? nothing
            : html`<label class="field"
                ><span>Name</span
                ><input
                  class="input"
                  placeholder="reports/brief.md"
                  .value=${path}
                  @input=${(e: Event) => (path = (e.target as HTMLInputElement).value.trim())}
              /></label>`
        }
        ${
          text === null
            ? html`<p class="hint" role="status">Loading…</p>`
            : html`<textarea
                class="input bot-drive-text"
                aria-label="File contents"
                .value=${text}
                @input=${(e: Event) => (text = (e.target as HTMLTextAreaElement).value)}
              ></textarea>`
        }
        ${error ? html`<p class="form-error" role="alert">${error}</p>` : nothing}
        <div class="project-dialog-actions actions">
          ${
            file
              ? html`<button
                  class="btn"
                  type="button"
                  ?disabled=${busy}
                  @click=${() => run({ path, baseEtag: file.etag, delete: true })}
                >
                  Delete
                </button>`
              : nothing
          }
          <button class="btn" type="button" @click=${close}>Cancel</button>
          <button
            class="btn primary"
            type="button"
            ?disabled=${busy || text === null || !path}
            @click=${() => run({ path, baseEtag: file ? file.etag : null, text: text ?? "" })}
          >
            Save
          </button>
        </div>
        ${
          versions.length
            ? html`<section class="list-group" aria-label="Versions">
                <h2>Versions</h2>
                ${listRowsTpl(versions.map((version, i) => versionTpl(version, i === 0)))}
              </section>`
            : nothing
        }`,
      dialog,
    );
  document.body.append(dialog);
  draw();
  dialog.showModal();
  if (!file) return;
  void Promise.all([
    webFetch(contentUrl(chatId, file.path)).then((response) => response.text()),
    api<{ revisions: DriveFile[] }>(driveUrl(chatId, `/history?path=${encodeURIComponent(file.path)}`)),
  ]).then(
    ([body, history]) => {
      text = body;
      versions = history.revisions;
      if (dialog.isConnected) draw();
    },
    (e: unknown) => {
      error = errMessage(e, "Couldn't open this file.");
      if (dialog.isConnected) draw();
    },
  );
}

export function botDriveTpl(
  botName: string,
  chatId: string | null,
  drive: { files: DriveFile[]; next?: string } | null,
  actions: { reload: () => void; more: () => void },
): TemplateResult {
  if (!chatId)
    return html`<div class="bot-chat-empty">
      ${botName} has no Drive yet. Its Drive opens with its first chat: send a message in Chat to start.
    </div>`;
  if (!drive) return html`<p class="hint" role="status">Loading…</p>`;
  const fileRow = (file: DriveFile): TemplateResult =>
    html`<div class="list-row bot-drive-row">
      <button
        class="bot-drive-open"
        type="button"
        @click=${(e: Event) =>
          openFilePreview(file.path, contentUrl(chatId, file.path), undefined, e.currentTarget as Element) ||
          window.open(contentUrl(chatId, file.path), "_blank", "noopener")}
      >
        <span class="list-row-title" dir="auto">${file.path}</span>
        <span class="list-row-meta">${formatBytes(file.size)} · ${file.actorName} · ${relTime(file.createdAt)}</span>
      </button>
      <button class="btn" type="button" @click=${() => openDriveFile(chatId, file, actions.reload)}>Edit</button>
    </div>`;
  return html`<div class="bot-drive">
    <div class="bot-drive-head">
      <p class="hint">Files ${botName} and its Workers share. Every save is kept as a version you can bring back.</p>
      <button class="btn" type="button" @click=${() => openDriveFile(chatId, null, actions.reload)}>New file</button>
    </div>
    ${
      drive.files.length
        ? listRowsTpl(drive.files.map(fileRow))
        : html`<div class="bot-chat-empty">
            Nothing saved yet. Reports and briefs from ${botName}'s Workers land here.
          </div>`
    }
    ${drive.next ? html`<button class="btn" type="button" @click=${actions.more}>Show more</button>` : nothing}
  </div>`;
}
