import "./media.css";
import "./file-viewer.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { Check, Copy, Pencil } from "lucide";
import { errMessage, swallow } from "../../chassis/src/errors";
import { reportHandledError } from "./browser-errors";
import { ApiError, webFetch } from "./core-fetch";
import { fileKind, type FileKind, type PreviewFile } from "./file-open";
import { parseTable, readPrefix } from "./file-peek";
import { baseMime } from "./media-layout";
import { icon } from "./icons";
import { installMarkdownSanitizer } from "./markdown-sanitize";
import { audioPlayer } from "./media";
import { markdown } from "./message-markdown";
import { tip } from "./tooltip";
import { formatBytes } from "./ui";
import { leaveViewer, mountViewer, reducedMotion, VIEWER_EASE, viewerBar, viewerNav } from "./viewer-shell";

const PREVIEW_LIMIT = 2 * 1024 * 1024;
const READ_KINDS: ReadonlySet<ViewerKind> = new Set(["markdown", "csv", "tsv", "text"]);

interface ViewerOptions {
  originOf?: (index: number) => Element | null;
  onShow?: (index: number | null) => void;
}

type ViewerKind = Exclude<FileKind, "image" | "video">;

interface Reading {
  text: string | null;
  source: { etag: string; bom: string; save: (text: string, etag: string) => Promise<string> } | null;
  draft: (() => string) | null;
  saved: () => boolean;
  changed: boolean;
  saving: boolean;
  stale: boolean;
  partial: boolean;
  notice: string;
  error: string;
  copied: boolean;
  body: TemplateResult | null;
}

const unsaved = (): boolean => false;

const unread = (): Reading => ({
  text: null,
  source: null,
  draft: null,
  saved: unsaved,
  changed: false,
  saving: false,
  stale: false,
  partial: false,
  notice: "",
  error: "",
  copied: false,
  body: null,
});

function viewerKind(file: PreviewFile): ViewerKind {
  return fileKind(file.name, file.mimetype) as ViewerKind;
}

function stillBody(file: PreviewFile, kind: ViewerKind): TemplateResult | null {
  if (kind === "html")
    return html`<iframe
      class="file-viewer-frame"
      src=${file.href}
      title=${file.name}
      sandbox="allow-scripts"
      referrerpolicy="no-referrer"
    ></iframe>`;
  if (kind === "pdf")
    return html`<iframe
      class="file-viewer-frame"
      src=${`${file.href}#toolbar=0&navpanes=0&view=FitH`}
      title=${file.name}
    ></iframe>`;
  if (kind === "picture") return html`<img class="file-viewer-picture" src=${file.href} alt=${file.name} />`;
  if (kind === "audio") return audioPlayer({ kind, name: file.name, src: file.href });
  return null;
}

async function tableBody(text: string, kind: "csv" | "tsv"): Promise<Pick<Reading, "notice" | "body">> {
  const result = await parseTable(text, kind, 1001);
  const notices: string[] = [];
  if (result.meta.truncated || result.data.length > 1000 || result.data.some((row) => row.length > 100))
    notices.push("Preview limited to 1,000 rows and 100 columns. Download for the full file.");
  if (result.errors.length)
    notices.push("This file contains CSV formatting errors. Some cells may not display as intended.");
  const rows = result.data.slice(0, 1000).map((row) => row.slice(0, 100));
  return {
    notice: notices.join(" "),
    body: html`<table class="file-viewer-table">
      <tbody>
        ${rows.map(
          (row) =>
            html`<tr>
              ${row.map((cell) => html`<td>${cell}</td>`)}
            </tr>`,
        )}
      </tbody>
    </table>`,
  };
}

function strictText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function utf8Response(contentType: string | null): boolean {
  if (!contentType) return true;
  const params: string[] = [];
  let start = 0;
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < contentType.length; i++) {
    const ch = contentType[i]!;
    if (escaped) {
      escaped = false;
    } else if (ch === "\\" && inQuotes) {
      escaped = true;
    } else if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ";" && !inQuotes) {
      params.push(contentType.slice(start, i));
      start = i + 1;
    }
  }
  params.push(contentType.slice(start));
  const param = params
    .slice(1)
    .map((p) => p.trim().toLowerCase())
    .find((p) => p.startsWith("charset="));
  if (!param) return true;
  const raw = param.slice(8).trim();
  const value = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1).trim() : raw;
  return value === "utf-8" || value === "utf8";
}

async function readBody(
  file: PreviewFile,
  kind: ViewerKind,
  signal: AbortSignal,
  full: boolean,
): Promise<Partial<Reading>> {
  const { save } = file;
  const response = await webFetch(file.href, {
    signal,
    cache: full ? "default" : "no-store",
    headers: {
      ...(full ? {} : { range: `bytes=0-${PREVIEW_LIMIT - 1}` }),
      ...(save ? { "x-file-editable": "?" } : {}),
    },
  });
  if (!response.ok) throw new Error(`Couldn't load this file (${response.status}).`);
  const { bytes, whole } = full
    ? { bytes: new Uint8Array(await response.arrayBuffer()), whole: true }
    : await readPrefix(response, PREVIEW_LIMIT);
  if (!whole) {
    const prefix = new TextDecoder().decode(bytes, { stream: true });
    const text = prefix.slice(0, prefix.lastIndexOf("\n") + 1) || prefix;
    return {
      text,
      partial: true,
      notice: "Preview only: showing the first 2 MB. Download for the full file.",
      body: html`<pre class="file-viewer-text">${text}</pre>`,
    };
  }
  const etag = response.headers.get("etag");
  const exact =
    save && etag && response.headers.get("x-file-editable") && utf8Response(response.headers.get("content-type"))
      ? strictText(bytes)
      : null;
  const text = exact ?? new TextDecoder().decode(bytes);
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? "\ufeff" : "";
  return {
    text,
    source: exact === null || !etag || !save ? null : { etag, bom, save },
    ...(await textBody(text, kind, bytes.length)),
  };
}

async function textBody(text: string, kind: ViewerKind, size: number): Promise<Pick<Reading, "notice" | "body">> {
  if (size > PREVIEW_LIMIT)
    return {
      notice: "Files over 2 MB are shown as plain text.",
      body: html`<pre class="file-viewer-text">${text}</pre>`,
    };
  if (kind === "markdown") return { notice: "", body: html`<div class="file-viewer-prose">${markdown(text)}</div>` };
  if (kind === "csv" || kind === "tsv") return tableBody(text, kind);
  return { notice: "", body: null };
}

interface ViewerView {
  file: PreviewFile;
  kind: ViewerKind;
  place: string;
  reading: Reading;
  content: HTMLElement;
  copy: () => void;
  edit: (editing: boolean) => void;
  full: () => void;
  save: () => void;
  close: () => void;
  index: number;
  count: number;
  show: (index: number) => void;
}

function viewerTpl(view: ViewerView): TemplateResult {
  const { file, kind, reading } = view;
  const copy = READ_KINDS.has(kind)
    ? html`<button
        type="button"
        class="mv-btn"
        aria-label=${reading.copied ? "Copied" : "Copy text"}
        aria-disabled=${reading.text === null ? "true" : "false"}
        ${tip(reading.copied ? "Copied" : "Copy text")}
        @click=${view.copy}
      >
        ${icon(reading.copied ? Check : Copy, 18)}
      </button>`
    : nothing;
  const pencil = reading.source
    ? html`<button type="button" class="mv-btn" aria-label="Edit" ${tip("Edit")} @click=${() => view.edit(true)}>
        ${icon(Pencil, 18)}
      </button>`
    : nothing;
  const actions =
    reading.draft === null
      ? html`${pencil}${copy}`
      : html`<button
            type="button"
            class="file-viewer-action"
            ?disabled=${reading.saving}
            @click=${() => view.edit(false)}
          >
            Cancel</button
          ><button
            type="button"
            class="btn primary dark file-viewer-save"
            ?disabled=${reading.saving || !reading.changed || reading.stale || !reading.source}
            @click=${view.save}
          >
            ${reading.saving ? "Saving…" : "Save"}
          </button>`;
  return html`${viewerBar({
      name: file.name,
      facts: reading.draft === null ? [file.detail ?? "", view.place].filter(Boolean) : [],
      ...(reading.draft === null ? { href: file.href } : {}),
      actions,
      close: view.close,
    })}
    <div
      class="mv-stage"
      @click=${(event: MouseEvent) => {
        if (event.target === event.currentTarget) view.close();
      }}
    >
      <article class="file-viewer-sheet ${kind === "audio" ? "card audio" : ""}">
        ${
          reading.notice && reading.draft === null
            ? html`<p class="file-viewer-notice" role="status">
                ${reading.notice}
                ${
                  reading.partial
                    ? html`<button type="button" class="link-button" @click=${view.full}>
                        Load full file${file.size === undefined ? "" : ` (${formatBytes(file.size)})`}
                      </button>`
                    : nothing
                }
              </p>`
            : nothing
        }
        ${reading.error ? html`<p class="file-viewer-notice" role="alert">${reading.error}</p>` : nothing}
        ${view.content}
      </article>
      ${reading.draft === null ? viewerNav(view.index, view.count, view.show) : nothing}
    </div>`;
}

function morphSheet(dialog: HTMLElement, tile: Element | null | undefined, opening: boolean): Animation | null {
  const sheet = dialog.querySelector<HTMLElement>(".file-viewer-sheet");
  if (!sheet?.animate || !tile || reducedMotion()) return null;
  const from = tile.getBoundingClientRect();
  const to = sheet.getBoundingClientRect();
  if (!from.width || !to.width || from.bottom < 0 || from.top > innerHeight) return null;
  const small = {
    transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`,
    opacity: 0.35,
  };
  const full = { transform: "none", opacity: 1 };
  return sheet.animate(opening ? [small, full] : [full, small], {
    duration: opening ? 340 : 220,
    easing: VIEWER_EASE,
    fill: opening ? "none" : "forwards",
  });
}

export function openFileViewer(files: readonly PreviewFile[], start = 0, options: ViewerOptions = {}): void {
  if (!files.length) return;
  let index = Math.min(Math.max(start, 0), files.length - 1);
  let request = new AbortController();
  let reading = unread();
  let stopEditor: (() => void) | undefined;
  let afterSave: (() => void) | undefined;
  let closing = false;
  const opener = document.activeElement as HTMLElement | null;
  const dialog = document.createElement("dialog");
  dialog.className = "media-viewer file-viewer";
  dialog.tabIndex = -1;
  const content = document.createElement("div");

  const morph = (opening: boolean): Animation | null => morphSheet(dialog, options.originOf?.(index), opening);

  const keepsDraft = (): boolean =>
    reading.draft !== null && reading.changed && !window.confirm("Discard your unsaved changes?");

  const onBeforeUnload = (event: BeforeUnloadEvent): void => {
    if (reading.draft === null || (!reading.changed && !reading.saving)) return;
    event.preventDefault();
  };

  const close = (): void => {
    if (reading.saving) return void (afterSave = close);
    if (closing || keepsDraft()) return;
    closing = true;
    window.removeEventListener("beforeunload", onBeforeUnload);
    request.abort();
    leaveViewer(dialog, morph(false), () => {
      stopEditor?.();
      render(nothing, content);
      render(nothing, dialog);
      dialog.close();
      dialog.remove();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
      options.onShow?.(null);
    });
  };

  const copy = async (): Promise<void> => {
    const live = request.signal;
    const text = reading.draft ? reading.draft() : reading.text;
    if (text === null) return;
    try {
      await navigator.clipboard.writeText(text);
      reading.copied = true;
    } catch (err) {
      swallow("web:file_viewer_copy", err);
      reading.error = "Couldn't copy. Select the text to copy it manually.";
    }
    if (!live.aborted) draw();
  };

  const draw = (): void => {
    const file = files[index]!;
    dialog.setAttribute("aria-label", file.name);
    render(
      viewerTpl({
        file,
        kind: viewerKind(file),
        place: files.length > 1 ? `${index + 1} of ${files.length}` : "",
        reading,
        content,
        copy: () => void copy(),
        edit: (editing) => {
          if (editing === (reading.draft !== null) || (!editing && keepsDraft())) return;
          if (reading.stale) return reload();
          const live = request.signal;
          const text = reading.text ?? "";
          Object.assign(reading, { draft: editing ? () => text : null, saved: unsaved, changed: false, error: "" });
          void present().then(
            () => {
              if (!live.aborted) draw();
            },
            (err) => {
              reportHandledError("web:file_viewer_edit", err);
              if (live.aborted) return;
              Object.assign(reading, {
                draft: null,
                saved: unsaved,
                changed: false,
                error: `Couldn't open the editor: ${errMessage(err, "try again.")}`,
              });
              render(reading.body ?? nothing, content);
              draw();
            },
          );
        },
        full: () => reload(true),
        save: () => void save(),
        close,
        index,
        count: files.length,
        show,
      }),
      dialog,
    );
    if (dialog.open && !dialog.contains(document.activeElement)) dialog.focus({ preventScroll: true });
  };

  const present = async (): Promise<void> => {
    const file = files[index]!;
    const live = request.signal;
    const { draft } = reading;
    stopEditor?.();
    stopEditor = undefined;
    render(draft === null ? (reading.body ?? nothing) : nothing, content);
    if (draft === null && reading.body) return;
    const { mountFileEditor } = await import("./file-editor");
    if (live.aborted) return;
    const opened = draft ? draft() : (reading.text ?? "");
    const stop = await mountFileEditor(
      content,
      opened,
      file.name,
      baseMime(file.mimetype),
      draft === null
        ? undefined
        : (edited, changed, saved) => {
            Object.assign(reading, { draft: edited, saved });
            if (reading.changed === changed) return;
            reading.changed = changed;
            draw();
          },
    );
    if (live.aborted) stop();
    else stopEditor = stop;
  };

  const save = async (): Promise<void> => {
    const file = files[index]!;
    const live = request.signal;
    const { draft: edited, saved, source } = reading;
    if (!edited || !reading.changed || !source || reading.saving || reading.stale) return;
    const draft = edited();
    Object.assign(reading, { saving: true, error: "" });
    draw();
    try {
      const etag = await source.save(source.bom + draft, source.etag);
      if (live.aborted) return;
      Object.assign(reading, { text: draft, source: etag ? { ...source, etag } : null, copied: false });
    } catch (err) {
      if (live.aborted || (err instanceof Error && err.cause)) reportHandledError("web:file_viewer_save", err);
      if (live.aborted) return;
      afterSave = undefined;
      Object.assign(reading, {
        saving: false,
        stale: err instanceof ApiError && err.status === 412,
        error: `Couldn't save: ${errMessage(err, "the file was not updated.")}`,
      });
      return draw();
    }
    const changed = saved();
    if (reading.draft === edited) Object.assign(reading, { draft: null, saved: unsaved, changed: false });
    else if (reading.draft) reading.changed = changed;
    try {
      Object.assign(reading, await textBody(draft, viewerKind(file), new Blob([draft]).size));
      if (live.aborted) return;
      if (reading.draft === null) await present();
    } catch (err) {
      if (live.aborted) return reportHandledError("web:file_viewer_preview", err);
      afterSave = undefined;
      Object.assign(reading, {
        body: html`<pre class="file-viewer-text">${draft}</pre>`,
        error: `Saved, but the preview couldn't be shown: ${errMessage(err, "reopen the file to see it.")}`,
      });
      if (reading.draft === null) await present();
    }
    if (live.aborted) return;
    reading.saving = false;
    draw();
    const leave = afterSave;
    afterSave = undefined;
    leave?.();
  };

  const load = async (full: boolean): Promise<void> => {
    const file = files[index]!;
    const kind = viewerKind(file);
    const live = request.signal;
    const still = stillBody(file, kind);
    content.className = `file-viewer-content kind-${kind}`;
    render(still ?? html`<p class="file-viewer-wait">Loading…</p>`, content);
    draw();
    if (still) return;
    try {
      Object.assign(reading, await readBody(file, kind, live, full));
      if (live.aborted) return;
      await present();
    } catch (err) {
      if (live.aborted) return;
      reading.error = errMessage(err, "Couldn't load this file.");
      render(reading.text === null ? nothing : html`<pre class="file-viewer-text">${reading.text}</pre>`, content);
    }
    if (!live.aborted) draw();
  };

  const reload = (full = false): void => {
    request.abort();
    stopEditor?.();
    stopEditor = undefined;
    request = new AbortController();
    reading = unread();
    void load(full);
  };

  const show = (next: number): void => {
    if (reading.saving) return void (afterSave = () => show(next));
    if (next < 0 || next >= files.length || next === index || keepsDraft()) return;
    index = next;
    options.onShow?.(index);
    reload();
  };

  installMarkdownSanitizer();
  void load(false);
  mountViewer(dialog, files.length, close, (by) => show(index + by));
  window.addEventListener("beforeunload", onBeforeUnload);
  dialog.addEventListener("keydown", (event) => {
    if (reading.draft === null || event.key !== "s" || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    void save();
  });
  options.onShow?.(index);
  morph(true);
}
