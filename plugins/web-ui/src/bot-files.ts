import "./files.css";
import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { Plus } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { fileContentUrl } from "./core-bridge";
import { isPlainLeftClick } from "./deep-link";
import { shelveFiles, type FileRow } from "./file-list";
import { openFilePreviews, type PreviewFile } from "./file-open";
import {
  fileSourceLabel,
  fileTile,
  fileTileOf,
  fileWhen,
  forgetFilePeek,
  ghostTiles,
  uploadTile,
  watchFilePeeks,
} from "./file-tile";
import { saveFileText, uploadFile, type FileUpload } from "./file-upload";
import { chooseFiles, fetchFilePage } from "./files";
import { icon } from "./icons";
import { listGroupsTpl } from "./list-page";
import { browserRenderableImage } from "./media-layout";
import { formatBytes } from "./ui";

export interface BotFiles {
  watchPeeks: () => void;
  addButton: () => TemplateResult | typeof nothing;
  tpl: () => TemplateResult;
}

export function botFiles(
  host: HTMLElement,
  bot: { id: string; name: string },
  editable: boolean,
  redraw: () => void,
): BotFiles {
  const owner = `persona:${bot.id}`;
  let rows: FileRow[] = [];
  let nextCursor: string | null = null;
  let loading = false;
  let notice = "";
  let adding: FileUpload[] = [];
  let fresh = new Set<string>();

  const load = async (cursor?: string): Promise<void> => {
    loading = true;
    redraw();
    try {
      const page = await fetchFilePage(cursor, { owner });
      const listed = new Set(page.rows.map((row) => row.id));
      const kept = rows.filter((row) => !listed.has(row.id));
      rows = cursor ? [...kept, ...page.rows] : [...page.rows, ...kept];
      if (cursor || !nextCursor) nextCursor = page.nextCursor;
    } catch (e) {
      notice = errMessage(e, "Couldn't load these files.");
    }
    loading = false;
    redraw();
  };

  const add = async (files: readonly File[]): Promise<void> => {
    notice = "";
    adding = files.map((file) => ({
      key: crypto.randomUUID(),
      file,
      scope: owner,
      picture: browserRenderableImage(file.type) ? URL.createObjectURL(file) : null,
      state: "waiting",
    }));
    const known = new Set(rows.map((row) => row.id));
    for (const upload of adding) {
      upload.state = "sending";
      redraw();
      try {
        await uploadFile(upload.file, owner);
      } catch (e) {
        notice = [notice, `Couldn't add "${upload.file.name}": ${errMessage(e, "Upload failed.")}`]
          .filter(Boolean)
          .join(" ");
      }
      if (upload.picture) URL.revokeObjectURL(upload.picture);
      adding = adding.filter((other) => other !== upload);
    }
    await load();
    fresh = new Set(rows.filter((row) => !known.has(row.id)).map((row) => row.id));
    redraw();
  };

  const detail = (file: FileRow): string =>
    [formatBytes(file.sizeBytes), fileSourceLabel(file.source), fileWhen(file.createdAt)].filter(Boolean).join(" · ");

  const preview = (file: FileRow): PreviewFile => {
    const shown: PreviewFile = {
      name: file.name,
      href: fileContentUrl(file.id, file.name),
      mimetype: file.mimetype,
      size: file.sizeBytes,
      detail: detail(file),
    };
    if (editable)
      shown.save = async (text, previous) => {
        await saveFileText(file, text, previous);
        const saved = { ...file, sizeBytes: new Blob([text]).size };
        rows = rows.map((row) => (row.id === saved.id ? saved : row));
        forgetFilePeek(saved.id);
        Object.assign(shown, { size: saved.sizeBytes, detail: detail(saved) });
        redraw();
      };
    return shown;
  };

  const open = (event: MouseEvent, file: FileRow): void => {
    if (!isPlainLeftClick(event)) return;
    const openable = rows.filter((row) => row.openable);
    const shown = openFilePreviews(openable.map(preview), openable.indexOf(file), {
      originOf: (index) => fileTileOf(host, openable[index]!.id)?.querySelector(".file-tile-view") ?? null,
    });
    if (shown) event.preventDefault();
  };

  const emptyTpl = (): TemplateResult =>
    editable
      ? html`<button class="files-empty" type="button" @click=${() => chooseFiles((files) => void add(files))}>
          <span class="files-fan" aria-hidden="true"><i></i><i></i><i></i></span>
          <strong>No files yet</strong>
          <span>Add what ${bot.name} should keep on hand. Everyone who can chat with it can open these.</span>
        </button>`
      : html`<div class="empty compact">${bot.name} has no files yet.</div>`;

  const sheetTpl = (): TemplateResult => {
    if (loading && !rows.length)
      return html`<section class="list-groups" aria-label="Loading files" aria-busy="true">${ghostTiles(4)}</section>`;
    if (!rows.length && !adding.length) return notice ? html`` : emptyTpl();
    const grid = (tiles: unknown): TemplateResult => html`<div class="files-grid">${tiles}</div>`;
    return listGroupsTpl([
      ...(adding.length
        ? [
            {
              label: "Adding",
              body: grid(
                repeat(
                  adding,
                  (upload) => upload.key,
                  (upload) => uploadTile(upload),
                ),
              ),
            },
          ]
        : []),
      ...shelveFiles(rows, Date.now()).map(([label, files]) => ({
        label,
        body: grid(
          repeat(
            files,
            (file) => file.id,
            (file) => fileTile(file, { place: null, fresh: fresh.has(file.id), onOpen: open, redraw }),
          ),
        ),
      })),
    ]);
  };

  void load();
  return {
    watchPeeks: () => watchFilePeeks(host, rows, redraw),
    addButton: () =>
      editable
        ? html`<button
            class="btn bot-files-add"
            type="button"
            ?disabled=${adding.length > 0}
            @click=${() => chooseFiles((files) => void add(files))}
          >
            ${icon(Plus, 15)}<span>Add files</span>
          </button>`
        : nothing,
    tpl: () =>
      html`<div class="files-page bot-files">
        ${notice ? html`<div class="action-notice files-notice" role="alert"><span>${notice}</span></div>` : nothing}
        ${sheetTpl()}
        ${
          nextCursor
            ? html`<div class="list-footer files-more">
                <button class="btn" type="button" ?disabled=${loading} @click=${() => void load(nextCursor!)}>
                  ${loading ? "Loading…" : "Load more"}
                </button>
              </div>`
            : nothing
        }
      </div>`,
  };
}
