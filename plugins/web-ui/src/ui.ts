import { previewFile } from "./file-open.ts";
import { html, nothing, type TemplateResult } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { live } from "lit/directives/live.js";
import { tip } from "./tooltip.ts";
import { Check, ChevronDown, Download, Ellipsis, type IconNode } from "lucide";
import { icon, iconElement } from "./icons.ts";

export function brandName(): string {
  if (typeof document === "undefined") return "QM";
  return document.querySelector<HTMLMetaElement>('meta[name="brand-self-label"]')?.content || "QM";
}

export function brandMark(iconUrl?: string): TemplateResult {
  return html`<span class="brand-mark" aria-hidden="true">${photoTpl(iconUrl)}</span>`;
}

const SWELL_PATH =
  "M-24 24 c4 -8 8 -8 12 0 c4 8 8 8 12 0 c4 -8 8 -8 12 0 c4 8 8 8 12 0 c4 -8 8 -8 12 0 c4 8 8 8 12 0 c4 -8 8 -8 12 0 c4 8 8 8 12 0";

const SWELL_VIEWBOX = "0 0 38.4 48";

export function waveLoader(
  o: { width?: number; height?: number; viewBox?: string; label?: string; cls?: string } = {},
): TemplateResult {
  const width = o.width ?? 24.5;
  const height = o.height ?? width * 1.25;
  const viewBox = o.viewBox ?? SWELL_VIEWBOX;
  const [, , viewWidth, viewHeight] = viewBox.split(/\s+/).map(Number);
  const shift = -24 * Math.min(width / viewWidth!, height / viewHeight!);
  return html`<span
    class="wl wl-swell ${o.cls ?? ""}"
    style=${`width:${width}px;height:${height}px;--wl-shift:${shift}px`}
    role="img"
    aria-label=${o.label ?? "Loading"}
  >
    <svg
      class="wl-row"
      width=${width}
      height=${height}
      viewBox=${viewBox}
      fill="none"
      aria-hidden="true"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d=${SWELL_PATH} fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2.6" />
    </svg>
  </span>`;
}

export function sheenLabel(label: string, active: boolean): TemplateResult {
  return html`<span class="sheen-label ${active ? "thinking-sheen" : ""}" data-sheen=${active ? label : ""}
    >${label}</span
  >`;
}

export function workingWave(): TemplateResult {
  return waveLoader({
    width: 13.6,
    height: 5.7,
    viewBox: "0 16 38.4 16",
    label: "Agent is working",
    cls: "working-wave",
  });
}

export function fieldSelect(props: {
  options: TemplateResult | TemplateResult[];
  onChange: (value: string, event: Event) => void;
  value?: string;
  id?: string;
  ariaLabel?: string;
  ariaDescription?: string;
  describedBy?: string;
  focusKey?: string;
  disabled?: boolean;
  compact?: boolean;
  className?: string;
}): TemplateResult {
  return html`<span
    class=${`field-select${props.compact ? " compact" : ""}${props.className ? ` ${props.className}` : ""}`}
  >
    <select
      id=${props.id ?? nothing}
      aria-label=${props.ariaLabel ?? nothing}
      aria-description=${props.ariaDescription ?? nothing}
      aria-describedby=${props.describedBy ?? nothing}
      data-focus-key=${props.focusKey ?? nothing}
      .value=${props.value === undefined ? nothing : live(props.value)}
      ?disabled=${props.disabled ?? false}
      @change=${(e: Event) => props.onChange((e.currentTarget as HTMLSelectElement).value, e)}
    >
      ${props.options}
    </select>
    ${icon(ChevronDown, 16)}
  </span>`;
}

const FORM_MENU_TRIGGER = ".menu-button, [aria-haspopup]";

export function formMenuKeys(e: KeyboardEvent, beforeOpen?: () => void): void {
  const control = e.currentTarget as HTMLElement;
  const open = control.classList.contains("open");
  if (e.key === "Escape" || e.key === "Tab") {
    if (!open) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      control.querySelector<HTMLButtonElement>(FORM_MENU_TRIGGER)?.focus();
    }
    closeFormMenus();
    return;
  }
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  e.preventDefault();
  const options = [...control.querySelectorAll<HTMLButtonElement>(".menu-option:not(:disabled)")];
  if (!options.length) return;
  if (!open) {
    beforeOpen?.();
    toggleFormMenu(e);
  }
  const index = options.indexOf(document.activeElement as HTMLButtonElement);
  let next = (index + (e.key === "ArrowUp" ? -1 : 1) + options.length) % options.length;
  if (index < 0) next = e.key === "ArrowUp" ? options.length - 1 : 0;
  if (e.key === "Home") next = 0;
  if (e.key === "End") next = options.length - 1;
  options[next]?.focus();
}

export interface MenuSelectOption {
  value: string | null;
  label: string;
  glyph?: IconNode;
  description?: string;
  disabledHint?: string;
}

export function menuSelect(props: {
  value: string | null;
  options: MenuSelectOption[];
  onSelect: (value: string | null) => void;
  ariaLabel: string;
  ariaDescription?: string;
  disabled?: boolean;
  keyboardNavigation?: boolean;
  prefix?: string;
  className?: string;
}): TemplateResult {
  const current = props.value ?? null;
  const selected = props.options.find((o) => (o.value ?? null) === current) ?? props.options[0];
  const option = (o: MenuSelectOption): TemplateResult => {
    const active = (o.value ?? null) === current;
    return html`
      <button
        class="menu-option ${active ? "active" : ""}"
        type="button"
        role="menuitemradio"
        ?disabled=${props.disabled ?? false}
        aria-checked=${active ? "true" : "false"}
        aria-disabled=${o.disabledHint ? "true" : nothing}
        aria-description=${o.disabledHint || nothing}
        ${tip(o.disabledHint ?? "")}
        @click=${(e: Event) => {
          e.stopPropagation();
          if (props.disabled || o.disabledHint) return;
          closeFormMenus();
          if (props.keyboardNavigation)
            (e.currentTarget as HTMLElement)
              .closest(".form-menu-control")
              ?.querySelector<HTMLButtonElement>(".menu-button")
              ?.focus();
          props.onSelect(o.value ?? null);
        }}
      >
        <span class="menu-option-label menu-select-option"
          >${o.glyph ? icon(o.glyph, 14) : nothing}<span
            >${o.label}${o.description ? html`<small class="menu-option-desc">${o.description}</small>` : nothing}</span
          ></span
        >
        ${active ? icon(Check, 15) : nothing}
      </button>
    `;
  };
  return html`
    <div
      class=${`menu-control form-menu-control field-menu${props.className ? ` ${props.className}` : ""}`}
      data-drop="down"
      @keydown=${(e: KeyboardEvent) => {
        if (props.keyboardNavigation && !props.disabled) formMenuKeys(e);
      }}
    >
      <button
        class="menu-button"
        type="button"
        aria-haspopup="menu"
        aria-expanded="false"
        aria-label=${props.ariaLabel}
        aria-description=${props.ariaDescription ?? nothing}
        ?disabled=${props.disabled ?? false}
        @click=${(event: MouseEvent) => {
          toggleFormMenu(event);
          const control = (event.currentTarget as HTMLElement).closest(".form-menu-control");
          if (props.keyboardNavigation && event.detail === 0 && control?.classList.contains("open"))
            (
              control.querySelector<HTMLButtonElement>(".menu-option.active:not(:disabled)") ??
              control.querySelector<HTMLButtonElement>(".menu-option:not(:disabled)")
            )?.focus();
        }}
      >
        <span class="menu-label">${props.prefix ?? ""}${selected?.label ?? ""}</span>${icon(ChevronDown, 14)}
      </button>
      <div class="menu-popover" role="menu" hidden>${props.options.map(option)}</div>
    </div>
  `;
}

export function initials(s: string): string {
  const base = (s.split("@")[0] || s).trim();
  const parts = base.split(/[.\-_ ]+/).filter(Boolean);
  const two = parts.length >= 2 ? (parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "") : base.slice(0, 2);
  return (two || "?").toUpperCase();
}

export function hashOf(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  return hash >>> 0;
}

function avatarHue(key: string): number {
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) % 360;
  return hash;
}

export function avatarTpl(person: { key: string; name: string; avatarUrl?: string }): TemplateResult {
  return html`<span
    class="inbox-avatar"
    style=${`--avatar-hue:${avatarHue(person.key)}`}
    ${tip(person.name)}
    aria-hidden="true"
  >
    ${initials(person.name)} ${photoTpl(person.avatarUrl)}
  </span>`;
}

function photoTpl(url: string | undefined): ReturnType<typeof keyed> | typeof nothing {
  const photo = url?.startsWith("https://") ? url : undefined;
  return photo
    ? keyed(
        photo,
        html`<img
          src=${photo}
          alt=""
          loading="lazy"
          decoding="async"
          referrerpolicy="no-referrer"
          @error=${(event: Event) => {
            (event.currentTarget as HTMLImageElement).hidden = true;
          }}
        />`,
      )
    : nothing;
}

export function relTime(ms: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function attachmentGallery<T>(
  attachments: readonly T[],
  isImage: (attachment: T) => boolean,
  renderAttachment: (attachment: T) => TemplateResult,
): TemplateResult | typeof nothing {
  if (!attachments.length) return nothing;
  const images = attachments.filter(isImage);
  const documents = attachments.filter((attachment) => !isImage(attachment));
  return html`<div class="message-files attachment-gallery">
    ${images.length ? html`<div class="attachment-images">${images.map(renderAttachment)}</div>` : nothing}
    ${documents.length ? html`<div class="attachment-documents">${documents.map(renderAttachment)}</div>` : nothing}
  </div>`;
}

const copyFeedback = new WeakMap<HTMLButtonElement, ReturnType<typeof setTimeout>>();

export async function copyText(text: string, btn?: HTMLButtonElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    return;
  }
  if (!btn) return;
  clearTimeout(copyFeedback.get(btn));
  btn.classList.add("copied");
  copyFeedback.set(
    btn,
    setTimeout(() => btn.classList.remove("copied"), 1200),
  );
}

export function actionSnippet(action: string): string {
  const s = action.trim().replace(/\s+/g, " ");
  return s.length > 48 ? `${s.slice(0, 47)}…` : s || "(no action)";
}

export function closeFormMenus(): boolean {
  let closed = false;
  document.querySelectorAll<HTMLElement>(".form-menu-control.open").forEach((control) => {
    control.classList.remove("open");
    control.querySelector<HTMLButtonElement>(FORM_MENU_TRIGGER)?.setAttribute("aria-expanded", "false");
    const menu = control.querySelector<HTMLElement>(".menu-popover");
    if (menu) {
      menu.hidden = true;
      menu.style.transform = "";
      menu.classList.remove("drop-up");
    }
    closed = true;
  });
  return closed;
}

export function menuItemTpl(glyph: IconNode, label: string, run: () => void, danger = false): TemplateResult {
  return html`<button
    class="menu-option ${danger ? "danger" : ""}"
    type="button"
    role="menuitem"
    @click=${() => {
      closeFormMenus();
      run();
    }}
  >
    ${icon(glyph, 16)}<span class="menu-option-copy"><span class="menu-option-label">${label}</span></span>
  </button>`;
}

export function moreActionsMenuTpl(items: TemplateResult | TemplateResult[], className: string): TemplateResult {
  return html`<div class="menu-control form-menu-control ${className}" data-align="right" data-drop="down">
    <button
      class="icon-btn menu-button"
      type="button"
      aria-label="More actions"
      aria-haspopup="menu"
      aria-expanded="false"
      @click=${toggleFormMenu}
    >
      ${icon(Ellipsis, 18)}
    </button>
    <div class="menu-popover" role="menu" hidden>${items}</div>
  </div>`;
}

export function filterTabsTpl<T extends string>(
  label: string,
  tabs: readonly { value: T; label: string }[],
  current: T,
  count: (value: T) => number,
  select: (value: T) => void,
  className = "",
): TemplateResult {
  return html`<div class="cron-list-controls ${className}" role="tablist" aria-label=${label}>
    ${tabs.map(
      (tab) =>
        html`<button
          type="button"
          role="tab"
          aria-selected=${current === tab.value}
          class="cron-filter-chip ${current === tab.value ? "active" : ""}"
          @click=${() => select(tab.value)}
        >
          <span>${tab.label}</span><span class="cron-filter-count">${count(tab.value)}</span>
        </button>`,
    )}
  </div>`;
}

export function foldToggleTpl(label: string, open: boolean, toggle: () => void): TemplateResult {
  return html`<button
    class="archived-toggle fold-toggle"
    type="button"
    aria-expanded=${open ? "true" : "false"}
    @click=${toggle}
  >
    <span>${label}</span>${icon(ChevronDown, 14)}
  </button>`;
}

function placeMenuPopover(menu: HTMLElement): void {
  const margin = 8;
  menu.style.transform = "";
  menu.classList.remove("drop-up");
  const dialog = menu.closest("dialog")?.getBoundingClientRect();
  const left = Math.max(0, dialog?.left ?? 0) + margin;
  const right = Math.min(window.innerWidth, dialog?.right ?? window.innerWidth) - margin;
  const top = Math.max(0, dialog?.top ?? 0) + margin;
  const bottom = Math.min(window.innerHeight, dialog?.bottom ?? window.innerHeight) - margin;
  const rect = menu.getBoundingClientRect();
  const overflowRight = rect.right - right;
  const overflowLeft = left - rect.left;
  if (overflowRight > 0)
    menu.style.transform = `translateX(${-Math.min(overflowRight, Math.max(0, rect.left - left))}px)`;
  else if (overflowLeft > 0) menu.style.transform = `translateX(${Math.min(overflowLeft, right - rect.right)}px)`;
  const anchorTop = menu.parentElement?.getBoundingClientRect().top ?? rect.top;
  if (rect.bottom > bottom && anchorTop - rect.height - margin >= top) menu.classList.add("drop-up");
}

export function toggleFormMenu(e: Event): void {
  e.stopPropagation();
  const control = (e.currentTarget as HTMLElement).closest(".form-menu-control") as HTMLElement | null;
  if (!control) return;
  const wasOpen = control.classList.contains("open");
  closeFormMenus();
  control.classList.toggle("open", !wasOpen);
  const open = !wasOpen;
  control.querySelector<HTMLButtonElement>(FORM_MENU_TRIGGER)?.setAttribute("aria-expanded", open ? "true" : "false");
  const menu = control.querySelector<HTMLElement>(".menu-popover");
  if (!menu) return;
  menu.hidden = !open;
  if (open) placeMenuPopover(menu);
}

export function setFormMenuValue(control: HTMLElement | null, value: string, labelText: string): void {
  if (!control) return;
  const input = control.querySelector<HTMLInputElement>('input[type="hidden"]');
  if (input) input.value = value;
  const label = control.querySelector<HTMLElement>(".menu-label");
  if (label) label.textContent = labelText;
  control.querySelectorAll<HTMLButtonElement>(".menu-option").forEach((option) => {
    const active = option.dataset.value === value;
    option.classList.toggle("active", active);
    option.setAttribute("aria-checked", active ? "true" : "false");
    option.querySelector("svg")?.remove();
  });
  const activeOption = Array.from(control.querySelectorAll<HTMLButtonElement>(".menu-option")).find((option) =>
    option.classList.contains("active"),
  );
  if (activeOption) activeOption.append(iconElement(Check, 15));
}

export function fileLabel(name: string, size?: number): TemplateResult {
  return html`<span dir="auto">${name}</span
    >${typeof size === "number" ? html`<small>${formatBytes(size)}</small>` : nothing}`;
}

export function chipBadge(
  glyph: IconNode,
  name: string,
  size?: number,
  href?: string,
  download = false,
  mimetype?: string,
): TemplateResult {
  const inner = html`${icon(glyph, 14)}${fileLabel(name, size)}`;
  if (!href) return html`<span class="file-chip">${inner}</span>`;
  if (download) return html`<a class="file-chip" href=${href} download=${name}>${inner}</a>`;
  return html`<span class="file-chip-group"
    ><a
      class="file-chip"
      href=${href}
      target="_blank"
      rel="noreferrer"
      @click=${(event: MouseEvent) => previewFile(event, name, href, mimetype)}
      >${inner}</a
    ><a class="file-chip-download" href=${href} download=${name} title="Download ${name}" aria-label="Download ${name}"
      >${icon(Download, 14)}</a
    ></span
  >`;
}
