import { html, nothing, render, type TemplateResult } from "lit";
import { X } from "lucide";
import { api, ApiError, webFetch, withBase } from "./core-bridge";
import { openFilePreview } from "./file-open";
import { icon } from "./icons";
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

interface DriveHistory {
  revisions: DriveFile[];
  next?: number;
}

const driveUrl = (chatId: string, rest = ""): string => `/api/sessions/${encodeURIComponent(chatId)}/drive${rest}`;
const contentUrl = (chatId: string, path: string, seq?: number): string =>
  withBase(driveUrl(chatId, `/content?path=${encodeURIComponent(path)}${seq ? `&seq=${seq}` : ""}`));

export async function fetchDrive(chatId: string, after?: string): Promise<{ files: DriveFile[]; next?: string }> {
  return api(driveUrl(chatId, after ? `?after=${encodeURIComponent(after)}` : ""));
}

const fetchHistory = (chatId: string, path: string, before?: number): Promise<DriveHistory> =>
  api(driveUrl(chatId, `/history?path=${encodeURIComponent(path)}${before ? `&before=${before}` : ""}`));

async function save(chatId: string, change: DriveChange): Promise<void> {
  await api(driveUrl(chatId), {
    method: "POST",
    body: JSON.stringify({ opId: crypto.randomUUID(), ...change }),
  });
}

const newerVersion = (e: unknown): DriveFile | undefined =>
  e instanceof ApiError && e.status === 409 ? (e.body as { head?: DriveFile } | undefined)?.head : undefined;

export function openDriveFile(chatId: string, file: DriveFile | null, done: () => void): void {
  const opener = document.activeElement as HTMLElement | null;
  const dialog = document.createElement("dialog");
  dialog.className = "project-dialog bot-drive-dialog";
  dialog.setAttribute("aria-labelledby", "bot-drive-heading");
  let path = file?.path ?? "";
  let base = file?.etag ?? null;
  let text: string | null = file ? null : "";
  let history: DriveHistory = { revisions: [] };
  let error = "";
  let busy = false;
  const close = () => dialog.close();
  dialog.addEventListener("close", () => {
    render(nothing, dialog);
    dialog.remove();
    if (opener?.isConnected) opener.focus();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog && !busy) close();
  });
  const failed = (e: unknown, fallback: string): void => {
    error = errMessage(e, fallback);
    if (dialog.isConnected) draw();
  };
  const showVersions = (before?: number): Promise<void> =>
    fetchHistory(chatId, path, before).then(
      (page) => {
        history = {
          revisions: [...(before ? history.revisions : []), ...page.revisions],
          ...(page.next ? { next: page.next } : {}),
        };
        if (dialog.isConnected) draw();
      },
      (e: unknown) => failed(e, "Couldn't load this file's versions."),
    );
  const run = async (change: DriveChange) => {
    busy = true;
    error = "";
    draw();
    try {
      await save(chatId, change);
      done();
      close();
    } catch (e) {
      busy = false;
      const newer = newerVersion(e);
      const deleted = file && !newer && e instanceof ApiError && e.status === 409;
      if (!newer && !deleted) return failed(e, "Couldn't save. Try again.");
      if (file) base = newer?.etag ?? null;
      if (!file) error = `${path} already exists. Give this file another name.`;
      else if (newer)
        error = `Version ${newer.seq} was saved while you had this file open. Your text is still here: save again to make it the newest version.`;
      else error = "This file was deleted while you had it open. Your text is still here: save again to bring it back.";
      draw();
      if (file) await showVersions();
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
  const rename = (e: Event): void => {
    path = (e.target as HTMLInputElement).value.trim();
    draw();
  };
  const draw = () =>
    render(
      html`<div class="project-dialog-head">
          <div><h2 id="bot-drive-heading" dir="auto">${file?.path ?? "New file"}</h2></div>
          <button class="chip-x" type="button" aria-label="Close" @click=${close}>${icon(X, 16)}</button>
        </div>
        <div class="resource-form">
          ${file ? nothing : html`<label>Name<input placeholder="reports/brief.md" @input=${rename} /></label>`}
          ${
            text === null
              ? html`<p class="hint" role="status">${error ? nothing : "Loading…"}</p>`
              : html`<textarea
                  class="bot-drive-text"
                  aria-label="File contents"
                  .value=${text}
                  @input=${(e: Event) => (text = (e.target as HTMLTextAreaElement).value)}
                ></textarea>`
          }
          ${error ? html`<p class="form-error" role="alert">${error}</p>` : nothing}
        </div>
        <div class="project-dialog-actions actions">
          ${
            file
              ? html`<button
                  class="btn danger"
                  type="button"
                  ?disabled=${busy}
                  @click=${() => run({ path, baseEtag: base, delete: true })}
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
            @click=${() => run({ path, baseEtag: base, text: text ?? "" })}
          >
            Save
          </button>
        </div>
        ${
          history.revisions.length
            ? html`<section class="list-group" aria-label="Versions">
                <h2>Versions</h2>
                ${listRowsTpl(history.revisions.map((version, i) => versionTpl(version, i === 0)))}
                ${
                  history.next
                    ? html`<div class="list-footer">
                        <button class="btn" type="button" @click=${() => void showVersions(history.next)}>
                          Show older versions
                        </button>
                      </div>`
                    : nothing
                }
              </section>`
            : nothing
        }`,
      dialog,
    );
  document.body.append(dialog);
  draw();
  dialog.showModal();
  if (!file) return;
  void showVersions();
  void webFetch(contentUrl(chatId, file.path, file.seq))
    .then(async (response) => {
      const body = await response.text();
      if (!response.ok) throw new ApiError(`Couldn't open this file (HTTP ${response.status}).`, response.status, body);
      text = body;
      if (dialog.isConnected) draw();
    })
    .catch((e: unknown) => failed(e, "Couldn't open this file."));
}

export function botDriveTpl(
  botName: string,
  chatId: string | null,
  drive: { files: DriveFile[]; next?: string } | null,
  actions: { open: (file: DriveFile | null) => void; more: () => void },
): TemplateResult {
  if (!drive) return html`<p class="hint" role="status">Loading…</p>`;
  const fileRow = (chat: string, file: DriveFile): TemplateResult =>
    html`<div class="list-row bot-drive-row">
      <button
        class="bot-drive-open"
        type="button"
        @click=${(e: Event) =>
          openFilePreview(file.path, contentUrl(chat, file.path), undefined, e.currentTarget as Element) ||
          window.open(contentUrl(chat, file.path), "_blank", "noopener")}
      >
        <span class="list-row-title" dir="auto">${file.path}</span>
        <span class="list-row-meta">${formatBytes(file.size)} · ${file.actorName} · ${relTime(file.createdAt)}</span>
      </button>
      <button class="btn" type="button" @click=${() => actions.open(file)}>Edit</button>
    </div>`;
  const rows = chatId ? drive.files.map((file) => fileRow(chatId, file)) : [];
  return html`<div class="bot-drive">
    <div class="bot-drive-head">
      <p class="hint">Files ${botName} and its Workers share. Every save is kept as a version you can bring back.</p>
      <button class="btn" type="button" @click=${() => actions.open(null)}>New file</button>
    </div>
    ${
      rows.length
        ? listRowsTpl(rows)
        : html`<div class="bot-chat-empty">
            Nothing saved yet. Reports and briefs from ${botName}'s Workers land here.
          </div>`
    }
    ${
      drive.next
        ? html`<div class="list-footer">
            <button class="btn" type="button" @click=${actions.more}>Show more</button>
          </div>`
        : nothing
    }
  </div>`;
}
