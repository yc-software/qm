import { html, nothing, render, type TemplateResult } from "lit";
import { Files, MessageSquare, Rocket } from "lucide";
import { openAppById } from "./apps-page";
import { channelLoadError, channelResources, pickChannelFiles } from "./channel-details";
import type { Channel } from "./channels";
import { whenLabel } from "./chat-row";
import type { ScopeResourcesView } from "./contexts";
import { fileContentUrl } from "./core-fetch";
import { previewFile } from "./file-open.ts";
import { icon } from "./icons";
import { listRowsTpl } from "./list-page";
import { renderList } from "./sessions";
import { switchView } from "./shell";
import { focusedPaneSession, singlePaneElement } from "./split";

type Tab = "chat" | "files" | "apps";

let chosen: { scope: string; session: string | null; tab: Tab } | null = null;
let host: HTMLElement | null = null;

export function resetChannelTabs(): void {
  chosen = null;
  clear();
}

function chatOf(pane: Element | null | undefined): HTMLElement | undefined {
  return [...(pane?.children ?? [])].find((child): child is HTMLElement => child.classList.contains("split-pane-chat"));
}

function clear(): void {
  const chat = chatOf(host?.parentElement);
  if (chat) chat.inert = false;
  host?.remove();
}

function shownTab(channel: Channel): Tab {
  const session = focusedPaneSession()?.id ?? null;
  return chosen?.scope === channel.scopeId && chosen.session === session ? chosen.tab : "chat";
}

function fileRow(file: ScopeResourcesView["files"][number]): TemplateResult {
  const url = fileContentUrl(file.id, file.name);
  const body = html`<span class="list-row-title" dir="auto">${file.name}</span
    ><span class="list-row-date">${whenLabel(file.createdAt)}</span>`;
  return file.openable
    ? html`<a
        class="list-row"
        href=${url}
        target="_blank"
        rel="noreferrer"
        @click=${(event: MouseEvent) => previewFile(event, file.name, url, file.mimetype)}
        >${body}</a
      >`
    : html`<div class="list-row channel-static">${body}</div>`;
}

function appRow(app: ScopeResourcesView["apps"][number]): TemplateResult {
  return html`<button
    class="list-row"
    type="button"
    @click=${() => {
      openAppById(app.id);
      switchView("apps");
    }}
  >
    <span class="list-row-title" dir="auto">${app.name}</span
    ><span class="list-row-meta">${app.status.charAt(0).toLocaleUpperCase() + app.status.slice(1)}</span>
  </button>`;
}

function panelTpl(channel: Channel, tab: Tab, found: ScopeResourcesView | undefined): TemplateResult {
  const title = tab === "files" ? "Files" : "Apps";
  const problem = channelLoadError(channel.scopeId);
  const alert = problem ? html`<div class="status" role="alert">${problem}</div>` : nothing;
  if (!found)
    return html`<div class="channel-tab-panel" role="tabpanel" aria-label=${title}>
      ${problem ? alert : html`<div class="empty compact">Loading…</div>`}
    </div>`;
  const rows =
    tab === "files" ? [...found.files].sort((a, b) => b.createdAt - a.createdAt).map(fileRow) : found.apps.map(appRow);
  const none = tab === "files" ? "No files are shared here." : "No apps are shared here.";
  return html`<div class="channel-tab-panel" role="tabpanel" aria-label=${title}>
    ${alert}
    ${
      tab === "files"
        ? html`<div class="channel-tab-actions">
            <button class="btn" type="button" @click=${() => pickChannelFiles(channel.scopeId)}>Add a file</button>
          </div>`
        : nothing
    }
    ${rows.length ? listRowsTpl(rows) : html`<div class="empty compact">${none}</div>`}
  </div>`;
}

export function drawChannelTabs(channel: Channel | undefined): void {
  const pane = channel ? singlePaneElement() : null;
  if (!channel || !pane) return clear();
  const found = channelResources(channel.scopeId);
  const tab = shownTab(channel);
  if (host?.parentElement !== pane) {
    clear();
    host ??= Object.assign(document.createElement("div"), { className: "channel-tabs" });
    pane.prepend(host);
  }
  const chat = chatOf(pane);
  if (chat) chat.inert = tab !== "chat";
  const tabs: Array<[Tab, string, TemplateResult, number]> = [
    ["chat", "Chat", icon(MessageSquare, 14), 0],
    ["files", "Files", icon(Files, 14), found?.files.length ?? 0],
    ["apps", "Apps", icon(Rocket, 14), found?.apps.length ?? 0],
  ];
  render(
    html`<div class="resource-tabs" role="tablist" aria-label=${`${channel.name} sections`}>
        ${tabs.map(
          ([value, label, glyph, count]) =>
            html`<button
              role="tab"
              type="button"
              aria-selected=${tab === value}
              class=${tab === value ? "active" : ""}
              @click=${() => {
                chosen = { scope: channel.scopeId, session: focusedPaneSession()?.id ?? null, tab: value };
                renderList();
              }}
            >
              ${glyph}${label}${count ? html`<span>${count}</span>` : nothing}
            </button>`,
        )}
      </div>
      ${tab === "chat" ? nothing : panelTpl(channel, tab, found)}`,
    host,
  );
}
