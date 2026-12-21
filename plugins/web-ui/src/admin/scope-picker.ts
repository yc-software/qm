import { html, nothing, render } from "lit";
import { Check, ChevronDown } from "lucide";
import { icon } from "../icons.ts";
import { closeFormMenus, formMenuKeys, toggleFormMenu } from "../ui.ts";
import type { AdminPage } from "./sections.ts";

type Match = { scopeId: string; label: string };

let asked = "";
let timer: ReturnType<typeof setTimeout> | undefined;

export function scopePicker(
  page: AdminPage,
  props: { label: string; nameOf: (scopeId: string) => string; go: (scopeId: string) => void },
) {
  const orgWide = page.scope.startsWith("org:");
  const option = (scopeId: string, label: string) => {
    const active = scopeId === page.scope || (orgWide && scopeId === page.orgScope);
    return html`<button
      class="menu-option ${active ? "active" : ""}"
      type="button"
      role="menuitemradio"
      aria-checked=${active ? "true" : "false"}
      @click=${() => {
        closeFormMenus();
        props.go(scopeId);
      }}
    >
      <span class="menu-option-label">${label}</span>${active ? icon(Check, 15) : nothing}
    </button>`;
  };
  const search = async (input: HTMLInputElement) => {
    const q = (asked = input.value);
    const r = await page.api("GET", "/api/scopes?view=picker&q=" + encodeURIComponent(q));
    if (q !== asked) return;
    const matches: Match[] = r.ok ? r.data?.matches || [] : [];
    let note = "";
    if (!r.ok) note = r.data?.message || `Failed to load scopes (${r.status}).`;
    else if (!matches.length) note = "No matching scopes.";
    else if (r.data?.more) note = "Type to narrow the list.";
    render(
      html`${option(page.orgScope, "All scopes")}
      ${matches.map((m) => option(m.scopeId, m.label || props.nameOf(m.scopeId)))}
      ${note ? html`<p class="loadout-empty">${note}</p>` : nothing}`,
      input.closest(".menu-popover")!.querySelector<HTMLElement>(".scope-picker-results")!,
    );
  };
  const open = (event: MouseEvent) => {
    toggleFormMenu(event);
    const control = (event.currentTarget as HTMLElement).closest(".form-menu-control")!;
    const input = control.querySelector<HTMLInputElement>(".loadout-search input")!;
    if (!control.classList.contains("open")) return;
    input.focus();
    void search(input);
  };
  const keys = (event: KeyboardEvent) => {
    if (event.target instanceof HTMLInputElement && (event.key === "Home" || event.key === "End")) return;
    formMenuKeys(event);
  };
  return html`<div class="menu-control form-menu-control field-menu scope-filter" data-drop="down" @keydown=${keys}>
    <button
      class="menu-button"
      type="button"
      aria-haspopup="menu"
      aria-expanded="false"
      aria-label="Filter by scope"
      @click=${open}
    >
      <span class="menu-label">${orgWide ? "All scopes" : props.label}</span>${icon(ChevronDown, 14)}
    </button>
    <div class="menu-popover" role="menu" hidden>
      <label class="loadout-search">
        <input
          type="search"
          placeholder="Search scopes"
          aria-label="Search scopes"
          autocomplete="off"
          @input=${(event: Event) => {
            const input = event.currentTarget as HTMLInputElement;
            clearTimeout(timer);
            timer = setTimeout(() => void search(input), 250);
          }}
        />
      </label>
      <div class="scope-picker-results"></div>
    </div>
  </div>`;
}
