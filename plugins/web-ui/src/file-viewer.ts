import "./media.css";
import "./file-viewer.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { Check, Copy } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { webFetch } from "./core-bridge";
import { fileKind, type FileKind, type PreviewFile } from "./file-open";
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
  notice: string;
  error: string;
  copied: boolean;
  body: TemplateResult | null;
}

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
  const plain = html`<pre class="file-viewer-text">${text}</pre>`;
  if (blob.size > PREVIEW_LIMIT) return { text, notice: "Files over 2 MB are shown as plain text.", body: plain };
  if (kind === "markdown") return { text, body: html`<div class="file-viewer-prose">${markdown(text)}</div>` };
  if (kind === "csv" || kind === "tsv") return { text, ...(await tableBody(text, kind)) };
  return { text };
}

interface ViewerView {
  file: PreviewFile;
  kind: ViewerKind;
  place: string;
  reading: Reading;
  content: HTMLElement;
  copy: () => void;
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
    : undefined;
  return html`${viewerBar({
      name: file.name,
      facts: [file.detail ?? "", view.place].filter(Boolean),
      href: file.href,
      actions: copy,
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
        index,
        count: files.length,
        show,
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
        const stop = await mountFileEditor(
          content,
          reading.text ?? "",
          file.name,
          (file.mimetype ?? "").split(";", 1)[0]!,
        );
        if (live.aborted) stop();
        else stopEditor = stop;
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

  installMarkdownSanitizer();
  void load();
  mountViewer(dialog, close, (by) => show(index + by));
  options.onShow?.(index);
  morph(true);
}
