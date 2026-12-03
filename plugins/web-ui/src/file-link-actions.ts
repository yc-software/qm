import "./file-link-actions.css";
import { html, render } from "lit";
import { Check, Copy, Download, Eye } from "lucide";
import { reportHandledError } from "./browser-errors";
import { fileContentUrl, webFetch } from "./core-bridge";
import { fileLinkTarget, UI_BASE } from "./deep-link";
import { filePreviewKind } from "./file-open";
import { fetchFileItem, openFileLink } from "./files";
import { icon } from "./icons";
import { tip } from "./tooltip";
import { copyText } from "./ui";

type FileItem = Awaited<ReturnType<typeof fetchFileItem>>;

let bar: HTMLDivElement | null = null;
let shown: HTMLAnchorElement | null = null;
let showTimer: ReturnType<typeof setTimeout> | undefined;
let hideTimer: ReturnType<typeof setTimeout> | undefined;
const items = new Map<string, Promise<FileItem>>();

function fileAnchor(event: Event): { anchor: HTMLAnchorElement; id: string } | null {
  const anchor = event.composedPath().find((node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement);
  if (!anchor?.href || anchor.hasAttribute("download")) return null;
  const id = fileLinkTarget(anchor.href, location.origin, UI_BASE);
  return id ? { anchor, id } : null;
}

function fileItem(id: string): Promise<FileItem> {
  let item = items.get(id);
  if (!item) {
    item = fetchFileItem(id);
    items.set(id, item);
    item.catch(() => items.delete(id));
  }
  return item;
}

async function fileText(url: string): Promise<string> {
  const response = await webFetch(url);
  if (!response.ok) throw new Error(`Couldn't load this file (${response.status}).`);
  return response.text();
}

function hide(): void {
  clearTimeout(showTimer);
  clearTimeout(hideTimer);
  bar?.hidePopover?.();
  shown?.removeAttribute("data-file-link-anchor");
  shown = null;
}

function hideSoon(): void {
  clearTimeout(hideTimer);
  hideTimer = setTimeout(hide, 150);
}

function barElement(): HTMLDivElement {
  if (!bar) {
    bar = document.createElement("div");
    bar.className = "file-link-actions";
    bar.setAttribute("popover", "manual");
    bar.addEventListener("pointerenter", () => clearTimeout(hideTimer));
    bar.addEventListener("pointerleave", hideSoon);
    document.body.append(bar);
  }
  return bar;
}

function draw(anchor: HTMLAnchorElement, id: string, file?: FileItem): void {
  const contentUrl = fileContentUrl(id, file?.name);
  const textual = !!file && filePreviewKind(file.name, file.mimetype) !== null;
  const copyLabel = textual ? "Copy contents" : "Copy link";
  const copy = (event: Event) => {
    const text = textual
      ? fileText(contentUrl).catch((error: unknown) => {
          reportHandledError("web:file_link_copy", error);
          throw error;
        })
      : anchor.href;
    void copyText(text, event.currentTarget as HTMLButtonElement);
  };
  const view = () => {
    hide();
    openFileLink(id, anchor.href);
  };
  render(
    html`<button class="msg-copy" type="button" ${tip("View")} aria-label="View" @click=${view}>${icon(Eye, 14)}</button
      ><button class="msg-copy" type="button" ${tip(copyLabel)} aria-label=${copyLabel} @click=${copy}>
        ${icon(Copy, 14)}${icon(Check, 14)}</button
      ><a class="msg-copy" href=${contentUrl} download=${file?.name ?? ""} ${tip("Download")} aria-label="Download"
        >${icon(Download, 14)}</a
      >`,
    barElement(),
  );
}

function show(anchor: HTMLAnchorElement, id: string): void {
  hide();
  if (!anchor.isConnected) return;
  shown = anchor;
  anchor.setAttribute("data-file-link-anchor", "");
  draw(anchor, id);
  barElement().showPopover?.();
  fileItem(id).then(
    (file) => {
      if (shown === anchor) draw(anchor, id, file);
    },
    (error: unknown) => reportHandledError("web:file_link_item", error),
  );
}

export function watchFileLinkHovers(): void {
  document.addEventListener("pointerover", (event) => {
    if (event.pointerType === "touch") return;
    const target = fileAnchor(event);
    if (!target) return;
    clearTimeout(hideTimer);
    if (target.anchor === shown) return;
    clearTimeout(showTimer);
    showTimer = setTimeout(() => show(target.anchor, target.id), 250);
  });
  document.addEventListener("pointerout", (event) => {
    const target = fileAnchor(event);
    if (!target || (event.relatedTarget instanceof Node && target.anchor.contains(event.relatedTarget))) return;
    clearTimeout(showTimer);
    if (target.anchor === shown) hideSoon();
  });
  document.addEventListener("click", (event) => {
    if (shown && fileAnchor(event)) hide();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && shown) hide();
  });
}
