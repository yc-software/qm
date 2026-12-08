import "./files.css";
import { html, nothing, type TemplateResult } from "lit";
import { Plus } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { isPlainLeftClick } from "./deep-link";
import type { FileRow } from "./file-list";
import type { PreviewFile } from "./file-open";
import { filePreview, fileSheet, fileTile, showFileTile, watchFilePeeks } from "./file-tile";
import { queueUploads, saveFileText, uploadsInto, watchUploads, type UploadView } from "./file-upload";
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
  let loaded = false;
  let notice = "";
  let fresh = new Set<string>();

  const load = async (cursor?: string): Promise<void> => {
    loading = true;
    redraw();
    try {
      const page = await fetchFilePage(cursor, { owner });
      rows = cursor ? [...rows, ...page.rows] : page.rows;
      nextCursor = page.nextCursor;
    } catch (e) {
      notice = errMessage(e, "Couldn't load these files.");
    }
    loading = false;
    loaded = true;
    redraw();
  };

  const uploads: UploadView = {
    changed: redraw,
    settled(added, troubles) {
      const held = new Set(rows.map((row) => row.id));
      const arrived = added.filter((file) => !held.has(file.id)).map((file): FileRow => ({ ...file, source: "added" }));
      notice = troubles.join(" ");
      fresh = new Set(added.map((file) => file.id));
      rows = [...arrived.reverse(), ...rows];
      redraw();
    },
  };
  watchUploads(owner, uploads);

  const add = (): void =>
    chooseFiles((files) => {
      notice = "";
      queueUploads(files, owner, uploads);
    });

  const preview = (file: FileRow): PreviewFile => {
    const shown = filePreview(file, null);
    if (editable)
      shown.save = async (text, etag) => {
        const sent = await saveFileText(file, text, etag);
        const saved: FileRow = { ...sent.file, source: file.source };
        rows = rows.map((row) => (row.id === saved.id ? saved : row));
        Object.assign(shown, filePreview(saved, null));
        redraw();
        return sent.etag;
      };
    return shown;
  };

  const open = (event: MouseEvent, file: FileRow): void => {
    if (isPlainLeftClick(event) && showFileTile(host, file, rows, preview)) event.preventDefault();
  };

  const emptyTpl = (): TemplateResult =>
    editable
      ? html`<button class="files-empty" type="button" @click=${add}>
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
        ? html`<button
            class="btn bot-files-add"
            type="button"
            ?disabled=${!loaded || uploadsInto(owner).length > 0}
            @click=${add}
          >
            ${icon(Plus, 15)}<span>Add files</span>
          </button>`
        : nothing,
    tpl: () =>
      html`<div class="files-page bot-files">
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
      </div>`,
  };
}
