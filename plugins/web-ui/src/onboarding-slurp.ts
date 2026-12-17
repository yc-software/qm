import { LitElement, html, nothing, type TemplateResult } from "lit";
import { Check } from "lucide";
import { SLURP_GROUPS, type SlurpItem } from "../../chassis/src/slurp.ts";
import { icon } from "./icons";
import { brandName, sheenLabel, workingWave } from "./ui";
import "./onboarding-slurp.css";

const GROUPS: Record<SlurpItem["group"], { title: string; note?: string }> = {
  agents: { title: "AI tools" },
  repos: { title: "Repos" },
  shell: { title: "Shell history", note: "Summarized, commands never saved" },
  env: { title: "Env files", note: "Variable names only, never values" },
  files: { title: "Files" },
  apps: { title: "Apps to sign in to" },
};

const count = (n: number): string => `${n} ${n === 1 ? "item" : "items"}`;
const unchecked = new Map<string, Set<string>>();

export class OnboardingSlurp extends LitElement {
  static properties = {
    card: { attribute: false },
    items: { attribute: false },
    chosen: { attribute: false },
    working: { type: Boolean },
    ready: { type: Boolean },
    onConfirm: { attribute: false },
    sending: { state: true },
  };
  declare card: string;
  declare items: SlurpItem[];
  declare chosen: string[] | undefined;
  declare working: boolean;
  declare ready: boolean;
  declare onConfirm: ((checked: string[]) => Promise<void>) | undefined;
  private sending = false;

  constructor() {
    super();
    this.card = "";
    this.items = [];
    this.working = false;
    this.ready = true;
  }
  protected createRenderRoot(): HTMLElement {
    return this;
  }
  private checked(): string[] {
    const skipped = unchecked.get(this.card);
    return this.items.filter((item) => !skipped?.has(item.id)).map((item) => item.id);
  }
  private set(ids: string[], on: boolean): void {
    const skipped = unchecked.get(this.card) ?? new Set<string>();
    for (const id of ids) {
      if (on) skipped.delete(id);
      else skipped.add(id);
    }
    unchecked.set(this.card, skipped);
    this.requestUpdate();
  }
  private async confirm(): Promise<void> {
    if (this.sending || !this.ready) return;
    this.sending = true;
    try {
      await this.onConfirm?.(this.checked());
    } finally {
      this.sending = false;
    }
  }
  private group(group: SlurpItem["group"], checked: Set<string>): TemplateResult | typeof nothing {
    const items = this.items.filter((item) => item.group === group);
    if (!items.length) return nothing;
    const on = items.filter((item) => checked.has(item.id)).length;
    const { title, note } = GROUPS[group];
    const toggle = (ids: string[]) => (event: Event) => this.set(ids, (event.target as HTMLInputElement).checked);
    return html`<div class="slurp-group" role="group" aria-label=${title}>
      <label class="slurp-row slurp-group-row">
        <input
          type="checkbox"
          .checked=${on === items.length}
          .indeterminate=${on > 0 && on < items.length}
          @change=${toggle(items.map((item) => item.id))}
        />
        <span class="slurp-text"
          ><strong>${title}</strong>${note ? html`<span class="slurp-detail">${note}</span>` : nothing}</span
        >
        <span class="slurp-count">${on} of ${items.length}</span>
      </label>
      ${items.map(
        (item) =>
          html`<label class="slurp-row">
            <input type="checkbox" .checked=${checked.has(item.id)} @change=${toggle([item.id])} />
            <span class="slurp-text"
              ><span>${item.label}</span>${
                item.detail ? html`<span class="slurp-detail" title=${item.detail}>${item.detail}</span>` : nothing
              }</span
            >
          </label>`,
      )}
    </div>`;
  }
  private status(chosen: number): TemplateResult {
    const left = this.items.length - chosen;
    let line = html`<span>Nothing set up</span>`;
    if (chosen && (this.working || this.sending))
      line = html`${workingWave()}${sheenLabel(`Setting up ${count(chosen)}`, true)}<span class="slurp-detail"
          >Sign-ins first, then the import</span
        >`;
    else if (chosen)
      line = html`${icon(Check, 14)}<span>${count(chosen)} chosen</span>${
          left ? html`<span class="slurp-detail">${left} left alone</span>` : nothing
        }`;
    return html`<p class="connector-widget slurp-card slurp-status" role="status">${line}</p>`;
  }
  protected render() {
    const checked = this.checked();
    if (this.chosen || this.sending) return this.status((this.chosen ?? checked).length);
    const on = new Set(checked);
    return html`<section class="connector-widget slurp-card" aria-label="Found on this Mac">
      <header class="slurp-head">
        <strong>Found on this Mac</strong>
        <span>Uncheck anything ${brandName()} should leave alone.</span>
      </header>
      ${SLURP_GROUPS.map((group) => this.group(group, on))}
      <footer class="slurp-foot">
        <button type="button" class="btn primary" ?disabled=${!this.ready} @click=${() => void this.confirm()}>
          ${checked.length ? `Set up ${count(checked.length)}` : "Skip setup"}
        </button>
        <span>Nothing is read or imported until you confirm.</span>
      </footer>
    </section>`;
  }
}
if (!customElements.get("qm-onboarding-slurp")) customElements.define("qm-onboarding-slurp", OnboardingSlurp);
