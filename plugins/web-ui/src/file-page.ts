import "./tooltip.css";
import "./shell.css";
import { html, render } from "lit";
import { ArrowUpRight } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { api, ApiError, fileContentUrl } from "./core-fetch";
import { deepLinkPath, parseDeepLink, UI_BASE } from "./deep-link";
import type { FileItem } from "./file-list";
import { openFilePreviews } from "./file-open";
import { icon } from "./icons";
import { applyStoredTheme } from "./theme";
import { brandMark } from "./ui";
import { brandName } from "./brand-name";
import { formatBytes } from "./format-bytes";

const FILE_UNAVAILABLE = "That file doesn't exist or you can't open it.";
const filesPage = deepLinkPath(UI_BASE, "files", null);

function showNotice(message: string): void {
  render(
    html`<div class="shared-conversation">
      <header class="chat-topbar session-topbar">
        <a class="shared-brand" href=${`${UI_BASE}/`} aria-label=${`Open ${brandName()}`}
          >${brandMark()}<span class="brand-name">${brandName()}</span></a
        >
        <div class="session-heading"></div>
        <div class="topbar-actions">
          <a class="btn compact" href=${filesPage}>Open Files${icon(ArrowUpRight, 14)}</a>
        </div>
      </header>
      <main class="chat-scroll readonly-scroll">
        <div class="message-stack">
          <div class="empty-state"><p>${message}</p></div>
        </div>
      </main>
    </div>`,
    document.getElementById("app")!,
  );
}

async function showFile(id: string): Promise<void> {
  const file = await api<FileItem>(`/api/files/${encodeURIComponent(id)}`);
  if (!file.openable) throw new ApiError("not_found", 404);
  document.title = `${file.name} · ${brandName()}`;
  const href = fileContentUrl(file.id, file.name);
  const preview = {
    name: file.name,
    href,
    mimetype: file.mimetype,
    size: file.sizeBytes,
    detail: formatBytes(file.sizeBytes),
  };
  const shown = openFilePreviews([preview], 0, {
    onShow: (index) => {
      if (index === null) location.assign(filesPage);
    },
  });
  if (!shown) location.replace(href);
}

applyStoredTheme();
const { file } = parseDeepLink(UI_BASE, location.pathname, location.search);
if (!file) showNotice(FILE_UNAVAILABLE);
else
  void showFile(file).catch((e: unknown) =>
    showNotice(
      e instanceof ApiError && e.status === 404 ? FILE_UNAVAILABLE : errMessage(e, "Couldn't open that file."),
    ),
  );
