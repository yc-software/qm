import "./media.css";
import "./file-viewer.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { Check, Copy, Pencil } from "lucide";
import { errMessage, swallow } from "../../chassis/src/errors";
import { webFetch } from "./core-bridge";
import { fileKind, type FileKind, type PreviewFile } from "./file-open";
import { parseTable } from "./file-peek";
import { baseMime } from "./media-layout";
import { icon } from "./icons";
import { installMarkdownSanitizer } from "./markdown-sanitize";
import { audioPlayer } from "./media";
import { markdown } from "./message-markdown";
import { tip } from "./tooltip";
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
  etag: string | null;
  draft: string | null;
  saving: boolean;
  notice: string;
  error: string;
  copied: boolean;
  body: TemplateResult | null;
}

const unread = (): Reading => ({
  text: null,
  etag: null,
  draft: null,
  saving: false,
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

async function readBody(file: PreviewFile, kind: ViewerKind, signal: AbortSignal): Promise<Partial<Reading>> {
  const response = await webFetch(file.href, { signal });
  if (!response.ok) throw new Error(`Couldn't load this file (${response.status}).`);
  const blob = await response.blob();
  const text = await blob.text();
  const editable = !text.includes("\r") && decodesExactly(await blob.arrayBuffer(), text);
  const etag = editable ? response.headers.get("etag") : null;
  return { text, etag, ...(await textBody(text, kind, blob.size)) };
}

function decodesExactly(bytes: ArrayBuffer, text: string): boolean {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) === text;
  } catch {
    return false;
  }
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
  edit: (draft: string | null) => void;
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
  const pencil =
    file.save && reading.etag && READ_KINDS.has(kind)
      ? html`<button
          type="button"
          class="mv-btn"
          aria-label="Edit"
          ${tip("Edit")}
          @click=${() => view.edit(reading.text)}
        >
          ${icon(Pencil, 18)}
        </button>`
      : nothing;
  const actions =
    reading.draft === null
      ? html`${pencil}${copy}`
      : html`<button type="button" class="mv-word" ?disabled=${reading.saving} @click=${() => view.edit(null)}>
            Cancel</button
          ><button
            type="button"
            class="mv-word primary"
            ?disabled=${reading.saving || reading.draft === reading.text}
            @click=${view.save}
          >
            ${reading.saving ? "Saving…" : "Save"}
          </button>`;
  return html`${viewerBar({
      name: file.name,
      facts: [file.detail ?? "", view.place].filter(Boolean),
      href: file.href,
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
        ${reading.notice ? html`<p class="file-viewer-notice" role="status">${reading.notice}</p>` : nothing}
        ${reading.error ? html`<p class="file-viewer-notice" role="alert">${reading.error}</p>` : nothing}
        ${view.content}
      </article>
      ${viewerNav(view.index, view.count, view.show)}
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
  let closing = false;
  const opener = document.activeElement as HTMLElement | null;
  const dialog = document.createElement("dialog");
  dialog.className = "media-viewer file-viewer";
  dialog.tabIndex = -1;
  const content = document.createElement("div");

  const morph = (opening: boolean): Animation | null => morphSheet(dialog, options.originOf?.(index), opening);

  const keepsDraft = (): boolean =>
    reading.draft !== null && reading.draft !== reading.text && !window.confirm("Discard your unsaved changes?");

  const close = (): void => {
    if (closing || keepsDraft()) return;
    closing = true;
    leaveViewer(dialog, morph(false), () => {
      request.abort();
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
    if (reading.text === null) return;
    try {
      await navigator.clipboard.writeText(reading.text);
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
        edit: (draft) => {
          if (draft === null && keepsDraft()) return;
          reading.draft = draft;
          void present().then(draw);
        },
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
    stopEditor?.();
    stopEditor = undefined;
    render(
      reading.draft === null
        ? (reading.body ?? nothing)
        : html`<textarea
            class="file-viewer-edit"
            spellcheck="false"
            aria-label=${`Edit ${file.name}`}
            ?disabled=${reading.saving}
            .value=${reading.draft}
            @input=${(event: Event) => {
              reading.draft = (event.target as HTMLTextAreaElement).value;
              draw();
            }}
          ></textarea>`,
      content,
    );
    if (reading.draft !== null || reading.body) return;
    const { mountFileEditor } = await import("./file-editor");
    if (live.aborted) return;
    const stop = await mountFileEditor(content, reading.text ?? "", file.name, baseMime(file.mimetype));
    if (live.aborted) stop();
    else stopEditor = stop;
  };

  const save = async (): Promise<void> => {
    const file = files[index]!;
    const live = request.signal;
    const { draft, etag } = reading;
    if (draft === null || !etag || reading.saving || !file.save) return;
    Object.assign(reading, { saving: true, error: "" });
    void present().then(draw);
    try {
      const saved = await file.save(draft, etag);
      if (live.aborted) return;
      Object.assign(
        reading,
        { text: draft, draft: null, copied: false, etag: saved },
        await textBody(draft, viewerKind(file), file.size ?? 0),
      );
    } catch (err) {
      if (live.aborted) return;
      reading.error = errMessage(err, "Couldn't save this file.");
    }
    reading.saving = false;
    await present();
    if (!live.aborted) draw();
  };

  const load = async (): Promise<void> => {
    const file = files[index]!;
    const kind = viewerKind(file);
    const live = request.signal;
    const still = stillBody(file, kind);
    content.className = `file-viewer-content kind-${kind}`;
    render(still ?? html`<p class="file-viewer-wait">Loading…</p>`, content);
    draw();
    if (still) return;
    try {
      Object.assign(reading, await readBody(file, kind, live));
      if (live.aborted) return;
      await present();
    } catch (err) {
      if (live.aborted) return;
      reading.error = errMessage(err, "Couldn't load this file.");
      render(reading.text === null ? nothing : html`<pre class="file-viewer-text">${reading.text}</pre>`, content);
    }
    if (!live.aborted) draw();
  };

  const show = (next: number): void => {
    if (next < 0 || next >= files.length || next === index || keepsDraft()) return;
    request.abort();
    stopEditor?.();
    stopEditor = undefined;
    request = new AbortController();
    reading = unread();
    index = next;
    options.onShow?.(index);
    void load();
  };

  installMarkdownSanitizer();
  void load();
  mountViewer(dialog, files.length, close, (by) => show(index + by));
  options.onShow?.(index);
  morph(true);
}
