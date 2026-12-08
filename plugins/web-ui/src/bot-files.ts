import "./files.css";
import { html, nothing, type TemplateResult } from "lit";
import { Plus } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { isPlainLeftClick } from "./deep-link";
import { mergeFileRows, type FileRow } from "./file-list";
import { fileDropVeil, filePreview, fileSheet, fileTile, fileTileKey, showFileTile, watchFilePeeks } from "./file-tile";
import { fileDropZone, queueUploads, rejoinUploads, uploadsInto, type UploadView } from "./file-upload";
import { chooseFiles, fetchFilePage } from "./files";
import { icon } from "./icons";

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
  let paged = false;
  let notice = "";
  let fresh = new Set<string>();

  const load = async (cursor?: string): Promise<void> => {
    loading = true;
    redraw();
    try {
      const page = await fetchFilePage(cursor, { owner });
      rows = mergeFileRows(rows, page.rows).sort((a, b) => b.createdAt - a.createdAt);
      if (cursor || !paged) nextCursor = page.nextCursor;
      paged = true;
    } catch (e) {
      notice = errMessage(e, "Couldn't load these files.");
    }
    loading = false;
    redraw();
  };

  const uploads: UploadView = {
    changed: redraw,
    settled(added, troubles) {
      notice = troubles.join(" ");
      fresh = new Set(added.map((file) => file.id));
      return added.length ? load() : redraw();
    },
  };
  rejoinUploads(owner, uploads);

  const add = (files: readonly File[], troubles: readonly string[] = []): void => {
    notice = troubles.join(" ");
    queueUploads(files, owner, uploads);
  };
  const pick = (): void => chooseFiles(add);
  const drop = fileDropZone(
    () => host.querySelector<HTMLElement>(".bot-files"),
    () => add,
  );

  const open = (event: MouseEvent, file: FileRow): void => {
    const preview = (shown: FileRow) => filePreview(shown, null);
    if (isPlainLeftClick(event) && showFileTile(host, file, rows, preview)) event.preventDefault();
  };

  const emptyTpl = (): TemplateResult =>
    editable
      ? html`<button class="files-empty" type="button" @click=${pick}>
          <span class="files-fan" aria-hidden="true"><i></i><i></i><i></i></span>
          <strong>No files yet</strong>
          <span>Add what ${bot.name} should keep on hand. Everyone who can chat with it can open these.</span>
        </button>`
      : html`<div class="empty compact">${bot.name} has no files yet.</div>`;

  void load();
  return {
    watchPeeks: () => watchFilePeeks(host, rows, redraw),
    addButton: () =>
      editable
        ? html`<button class="btn bot-files-add" type="button" @click=${pick}>
            ${icon(Plus, 15)}<span>Add files</span>
          </button>`
        : nothing,
    tpl: () =>
      html`<div
        class="files-page bot-files"
        @keydown=${(event: KeyboardEvent) => fileTileKey(host, event)}
        @dragenter=${editable ? drop.over : nothing}
        @dragover=${editable ? drop.over : nothing}
        @drop=${editable ? drop.drop : nothing}
      >
        ${notice ? html`<div class="action-notice files-notice" role="alert"><span>${notice}</span></div>` : nothing}
        ${fileSheet({
          loading: loading && !rows.length,
          adding: uploadsInto(owner),
          files: rows,
          empty: () => (notice ? nothing : emptyTpl()),
          tile: (file) => fileTile(file, { place: null, fresh: fresh.has(file.id), onOpen: open, redraw }),
        })}
        ${
          nextCursor
            ? html`<div class="list-footer files-more">
                <button class="btn" type="button" ?disabled=${loading} @click=${() => void load(nextCursor!)}>
                  ${loading ? "Loading…" : "Load more"}
                </button>
              </div>`
            : nothing
        }
        ${editable ? fileDropVeil() : nothing}
      </div>`,
  };
}
