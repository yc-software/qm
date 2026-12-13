import "./session-menu.css";
import { html, nothing, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import {
  Archive,
  ArchiveRestore,
  Link,
  Mail,
  MailOpen,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Share,
  SquareTerminal,
  X,
  type IconNode,
} from "lucide";
import { icon } from "./icons";
import { tip } from "./tooltip";

export const SESSION_COLORS = ["#f43f5e", "#f59e0b", "#10b981", "#3b82f6", "#8b5cf6", "#ec4899"] as const;

export interface SessionMenu {
  pinned: boolean;
  unread: boolean;
  archived: boolean;
  refreshingTitle: boolean;
  color: string | null;
  place: (el?: Element) => void;
  pin: () => void;
  markUnread: () => void;
  share: () => void;
  archive: () => void;
  copyLink: () => void;
  openComputer: (() => void) | null;
  rename: () => void;
  refreshTitle: () => void;
  previewColor: (color: string) => void;
  setColor: (color: string | null) => void;
}

function tile(glyph: IconNode, label: string, run: () => void, on = false): TemplateResult {
  return html`<button class="chat-menu-tile ${on ? "on" : ""}" type="button" role="menuitem" @click=${run}>
    ${icon(glyph, 16)}<span>${label}</span>
  </button>`;
}

function option(glyph: IconNode, label: string, run: () => void, disabled = false): TemplateResult {
  return html`<button class="session-menu-option" type="button" role="menuitem" ?disabled=${disabled} @click=${run}>
    ${icon(glyph, 15)}<span>${label}</span>
  </button>`;
}

export function sessionMenuTpl(menu: SessionMenu): TemplateResult {
  return html`
    <div
      class="session-menu-popover chat-menu"
      role="menu"
      ${ref(menu.place)}
      @click=${(e: Event) => e.stopPropagation()}
    >
      <div class="chat-menu-tiles">
        ${tile(menu.pinned ? PinOff : Pin, menu.pinned ? "Unpin" : "Pin", menu.pin, menu.pinned)}
        ${tile(menu.unread ? MailOpen : Mail, menu.unread ? "Read" : "Unread", menu.markUnread, menu.unread)}
        ${tile(Share, "Share", menu.share)}
        ${tile(
          menu.archived ? ArchiveRestore : Archive,
          menu.archived ? "Unarchive" : "Archive",
          menu.archive,
          menu.archived,
        )}
      </div>
      ${option(Link, "Copy link", menu.copyLink)}
      ${menu.openComputer ? option(SquareTerminal, "Open computer", menu.openComputer) : nothing}
      ${option(Pencil, "Rename", menu.rename)}
      ${option(
        RefreshCw,
        menu.refreshingTitle ? "Refreshing title" : "Refresh title",
        menu.refreshTitle,
        menu.refreshingTitle,
      )}
      ${colorRow(menu)}
    </div>
  `;
}

function colorRow(menu: Pick<SessionMenu, "color" | "previewColor" | "setColor">): TemplateResult {
  const current = menu.color;
  const preset = SESSION_COLORS.includes(current as (typeof SESSION_COLORS)[number]);
  return html`
    <div class="session-menu-colors" role="group" aria-label="Row color">
      ${SESSION_COLORS.map(
        (c) => html`
          <button
            class="color-swatch ${current === c ? "selected" : ""}"
            type="button"
            style=${`--swatch:${c}`}
            aria-label=${`Color row ${c}`}
            aria-pressed=${current === c ? "true" : "false"}
            @click=${() => menu.setColor(current === c ? null : c)}
          ></button>
        `,
      )}
      <label class="color-swatch custom ${current && !preset ? "selected" : ""}" ${tip("Custom color (RGB picker)")}>
        <input
          type="color"
          aria-label="Custom row color"
          value=${current ?? SESSION_COLORS[3]}
          @click=${(e: Event) => e.stopPropagation()}
          @input=${(e: InputEvent) => menu.previewColor((e.currentTarget as HTMLInputElement).value)}
          @change=${(e: Event) => menu.setColor((e.currentTarget as HTMLInputElement).value)}
        />
      </label>
      ${
        current
          ? html`<button
              class="color-swatch clear"
              type="button"
              ${tip("Clear color")}
              aria-label="Clear row color"
              @click=${() => menu.setColor(null)}
            >
              ${icon(X, 12)}
            </button>`
          : nothing
      }
    </div>
  `;
}
