import { html, type TemplateResult } from "lit";
import { LayoutGrid, List, type IconNode } from "lucide";
import { icon } from "./icons";
import { tip } from "./tooltip";

export type ListLayout = "list" | "grid";

export function readListLayout(key: string): ListLayout {
  try {
    return localStorage.getItem(key) === "grid" ? "grid" : "list";
  } catch {
    return "list";
  }
}

export function saveListLayout(key: string, layout: ListLayout): void {
  try {
    localStorage.setItem(key, layout);
  } catch {
    void 0;
  }
}

export function listLayoutToggle(layout: ListLayout, onChange: (layout: ListLayout) => void): TemplateResult {
  const option = (value: ListLayout, label: string, glyph: IconNode) =>
    html`<button
      class="icon-btn compact ${layout === value ? "" : "subtle"}"
      type="button"
      aria-label=${label}
      aria-pressed=${layout === value ? "true" : "false"}
      ${tip(label)}
      @click=${() => layout !== value && onChange(value)}
    >
      ${icon(glyph, 16)}
    </button>`;
  return html`<div class="list-layout-toggle" role="group" aria-label="View">
    ${option("list", "List view", List)}${option("grid", "Grid view", LayoutGrid)}
  </div>`;
}
