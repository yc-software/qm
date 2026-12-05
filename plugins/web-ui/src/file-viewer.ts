import "./media.css";
import "./file-viewer.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { Check, ChevronLeft, ChevronRight, Copy, Download, ExternalLink, X } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { webFetch } from "./core-bridge";
import { fileBadge } from "./file-list";
import { filePreviewKind } from "./file-open";
import { icon } from "./icons";
import { installMarkdownSanitizer } from "./markdown-sanitize";
import { audioPlayer } from "./media";
import { mediaKind } from "./media-layout";
import { markdown } from "./message-markdown";
import { tip } from "./tooltip";
import { isTouch } from "./viewport";

const PREVIEW_LIMIT = 2 * 1024 * 1024;
const EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
const NUMBER = /^\s*[-+(]?[$€£¥]?\d[\d,.]*%?\)?\s*$/;

export interface ViewerFile {
  name: string;
  href: string;
  mimetype?: string;
  detail?: string;
}

interface ViewerOptions {
  originOf?: (index: number) => Element | null;
  onShow?: (index: number | null) => void;
}

type ViewerKind = NonNullable<ReturnType<typeof filePreviewKind>> | "pdf" | "picture" | "audio" | "none";

interface Reading {
  text: string | null;
  notice: string;
  error: string;
  copied: boolean;
  body: TemplateResult | null;
}

function viewerKind(file: ViewerFile): ViewerKind {
  const mime = (file.mimetype ?? "").split(";", 1)[0]!.trim().toLowerCase();
  const text = filePreviewKind(file.name, mime);
  if (text) return text;
  if (mime === "application/pdf" && !isTouch()) return "pdf";
  if (mime === "image/svg+xml") return "picture";
  return mediaKind(file.name, mime) === "audio" ? "audio" : "none";
}

function stillBody(file: ViewerFile, kind: ViewerKind): TemplateResult | null {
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
  if (kind === "none")
    return html`<div class="file-viewer-card">
      <span class="file-viewer-badge">${fileBadge(file.name)}</span>
      <span>No preview for ${fileBadge(file.name)} files</span>
      <a class="file-viewer-get" href=${file.href} download=${file.name}>${icon(Download, 15)}Download</a>
    </div>`;
  return null;
}

async function tableBody(text: string, kind: "csv" | "tsv"): Promise<Pick<Reading, "notice" | "body">> {
  const { default: Papa } = await import("papaparse");
  const result = Papa.parse<string[]>(text, {
    delimiter: kind === "tsv" ? "\t" : ",",
    preview: 1001,
    skipEmptyLines: true,
  });
  const notices: string[] = [];
  if (result.meta.truncated || result.data.length > 1000 || result.data.some((row) => row.length > 100))
    notices.push("Preview limited to 1,000 rows and 100 columns. Download for the full file.");
  if (result.errors.length)
    notices.push("This file contains CSV formatting errors. Some cells may not display as intended.");
  const rows = result.data.slice(0, 1000).map((row) => row.slice(0, 100));
  const counted = (rows[0] ?? []).map((_, at) =>
    rows.slice(1).every((row) => !row[at]?.trim() || NUMBER.test(row[at])),
  );
  return {
    notice: notices.join(" "),
    body: html`<table class="file-viewer-table">
      <tbody>
        ${rows.map(
          (row) =>
            html`<tr>
              ${row.map((cell, at) => html`<td class=${counted[at] && rows.length > 1 ? "number" : ""}>${cell}</td>`)}
            </tr>`,
        )}
      </tbody>
    </table>`,
  };
}

async function readBody(file: ViewerFile, kind: ViewerKind, signal: AbortSignal): Promise<Partial<Reading>> {
  const response = await webFetch(file.href, { signal });
  if (!response.ok) throw new Error(`Couldn't load this file (${response.status}).`);
  const blob = await response.blob();
  const text = await blob.text();
  const plain = html`<pre class="file-viewer-text">${text}</pre>`;
  if (blob.size > PREVIEW_LIMIT) return { text, notice: "Files over 2 MB are shown as plain text.", body: plain };
  if (kind === "markdown") return { text, body: html`<div class="file-viewer-prose">${markdown(text)}</div>` };
  if (kind === "csv" || kind === "tsv") return { text, ...(await tableBody(text, kind)) };
  return { text };
}

function calm(): boolean {
  return typeof matchMedia !== "function" || matchMedia("(prefers-reduced-motion: reduce)").matches;
}

interface ViewerView {
  file: ViewerFile;
  kind: ViewerKind;
  place: string;
  reading: Reading;
  content: HTMLElement;
  copy: () => void;
  close: () => void;
  step: ((by: number) => void) | null;
  first: boolean;
  last: boolean;
}

function viewerTpl(view: ViewerView): TemplateResult {
  const { file, kind, reading } = view;
  const facts = [file.detail, view.place].filter(Boolean);
  const reads = kind !== "html" && kind !== "pdf" && kind !== "picture" && kind !== "audio" && kind !== "none";
  return html`<header class="mv-bar">
      <div class="mv-title">
        <strong dir="auto">${file.name}</strong>${facts.length ? html`<small>${facts.join(" · ")}</small>` : nothing}
      </div>
      <div class="mv-actions">
        ${
          reads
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
            : nothing
        }<a class="mv-btn" href=${file.href} download=${file.name} aria-label="Download ${file.name}" ${tip("Download")}
          >${icon(Download, 18)}</a
        ><a
          class="mv-btn"
          href=${file.href}
          target="_blank"
          rel="noreferrer"
          aria-label="Open ${file.name} in a new tab"
          ${tip("Open in new tab")}
          >${icon(ExternalLink, 18)}</a
        ><button type="button" class="mv-btn" aria-label="Close preview" ${tip("Close")} @click=${view.close}>
          ${icon(X, 18)}
        </button>
      </div>
    </header>
    <div
      class="mv-stage"
      @click=${(event: MouseEvent) => {
        if (event.target === event.currentTarget) view.close();
      }}
    >
      <article class="file-viewer-sheet ${kind === "audio" || kind === "none" ? `card ${kind}` : ""}">
        ${reading.notice ? html`<p class="file-viewer-notice" role="status">${reading.notice}</p>` : nothing}
        ${reading.error ? html`<p class="file-viewer-notice" role="alert">${reading.error}</p>` : nothing}
        ${view.content}
      </article>
      ${
        view.step
          ? html`<button
                type="button"
                class="mv-nav mv-prev"
                aria-label="Previous"
                ?disabled=${view.first}
                @click=${() => view.step!(-1)}
              >
                ${icon(ChevronLeft, 22)}</button
              ><button
                type="button"
                class="mv-nav mv-next"
                aria-label="Next"
                ?disabled=${view.last}
                @click=${() => view.step!(1)}
              >
                ${icon(ChevronRight, 22)}
              </button>`
          : nothing
      }
    </div>`;
}

function morphSheet(dialog: HTMLElement, tile: Element | null | undefined, opening: boolean): Animation | null {
  const sheet = dialog.querySelector<HTMLElement>(".file-viewer-sheet");
  if (!sheet?.animate || !tile || calm()) return null;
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
    easing: EASE,
    fill: opening ? "none" : "forwards",
  });
}

export function openFileViewer(files: readonly ViewerFile[], start = 0, options: ViewerOptions = {}): void {
  if (!files.length) return;
  let index = Math.min(Math.max(start, 0), files.length - 1);
  let request = new AbortController();
  let reading: Reading = { text: null, notice: "", error: "", copied: false, body: null };
  let stopEditor: (() => void) | undefined;
  let closing = false;
  const opener = document.activeElement as HTMLElement | null;
  const dialog = document.createElement("dialog");
  dialog.className = "media-viewer file-viewer";
  dialog.tabIndex = -1;
  const content = document.createElement("div");

  const morph = (opening: boolean): Animation | null => morphSheet(dialog, options.originOf?.(index), opening);

  const close = (): void => {
    if (closing) return;
    closing = true;
    dialog.classList.add("closing");
    const done = (): void => {
      request.abort();
      stopEditor?.();
      render(nothing, content);
      render(nothing, dialog);
      dialog.close();
      dialog.remove();
      options.onShow?.(null);
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
    const leaving = morph(false);
    if (leaving) return void leaving.finished.then(done, done);
    dialog.classList.add("fading");
    if (calm()) done();
    else setTimeout(done, 180);
  };

  const copy = async (): Promise<void> => {
    const live = request.signal;
    if (reading.text === null) return;
    try {
      await navigator.clipboard.writeText(reading.text);
      reading.copied = true;
    } catch {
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
        close,
        step: files.length > 1 ? (by) => show(index + by) : null,
        first: index === 0,
        last: index === files.length - 1,
      }),
      dialog,
    );
    if (dialog.open && !dialog.contains(document.activeElement)) dialog.focus({ preventScroll: true });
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
      render(reading.body ?? nothing, content);
      if (!reading.body) {
        const { mountFileEditor } = await import("./file-editor");
        if (live.aborted) return;
        content.classList.add("file-viewer-editor");
        stopEditor = await mountFileEditor(
          content,
          reading.text ?? "",
          file.name,
          (file.mimetype ?? "").split(";", 1)[0]!,
        );
        if (live.aborted) stopEditor();
      }
    } catch (err) {
      if (live.aborted) return;
      reading.error = errMessage(err, "Couldn't load this file.");
      render(reading.text === null ? nothing : html`<pre class="file-viewer-text">${reading.text}</pre>`, content);
    }
    if (!live.aborted) draw();
  };

  const show = (next: number): void => {
    if (next < 0 || next >= files.length || next === index) return;
    request.abort();
    stopEditor?.();
    stopEditor = undefined;
    request = new AbortController();
    reading = { text: null, notice: "", error: "", copied: false, body: null };
    index = next;
    options.onShow?.(index);
    void load();
  };

  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if ((event.target as Element).closest(".cm-editor, input, textarea, [role='slider']")) return;
    event.preventDefault();
    show(index + (event.key === "ArrowLeft" ? -1 : 1));
  });
  installMarkdownSanitizer();
  document.body.append(dialog);
  void load();
  dialog.showModal();
  dialog.focus({ preventScroll: true });
  options.onShow?.(index);
  morph(true);
}
