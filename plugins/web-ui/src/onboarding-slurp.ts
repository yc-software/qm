import { LitElement, html, nothing, type TemplateResult } from "lit";
import { Check } from "lucide";
import { SLURP_GROUPS, slurpConfirmedIds, type SlurpItem } from "../../chassis/src/slurp.ts";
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
    reply: { attribute: false },
    working: { type: Boolean },
    ready: { type: Boolean },
    onConfirm: { attribute: false },
    sending: { state: true },
  };
  declare card: string;
  declare items: SlurpItem[];
  declare reply: string | undefined;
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
  private groups(checked: Set<string>, locked: boolean): TemplateResult[] {
    return SLURP_GROUPS.flatMap((group) => {
      const items = this.items.filter((item) => item.group === group);
      if (!items.length) return [];
      const on = items.filter((item) => checked.has(item.id)).length;
      const { title, note } = GROUPS[group];
      return html`<div class="slurp-group" role="group" aria-label=${title}>
        <label class="slurp-row slurp-group-row">
          <input
            type="checkbox"
            .checked=${on === items.length}
            .indeterminate=${on > 0 && on < items.length}
            ?disabled=${locked}
            @change=${(event: Event) =>
              this.set(
                items.map((item) => item.id),
                (event.target as HTMLInputElement).checked,
              )}
          />
          <span class="slurp-text"
            ><strong>${title}</strong>${note ? html`<span class="slurp-detail">${note}</span>` : nothing}</span
          >
          <span class="slurp-count">${on} of ${items.length}</span>
        </label>
        ${items.map(
          (item) =>
            html`<label class="slurp-row">
              <input
                type="checkbox"
                .checked=${checked.has(item.id)}
                ?disabled=${locked}
                @change=${(event: Event) => this.set([item.id], (event.target as HTMLInputElement).checked)}
              />
              <span class="slurp-text"
                ><span>${item.label}</span>${
                  item.detail ? html`<span class="slurp-detail" title=${item.detail}>${item.detail}</span>` : nothing
                }</span
              >
            </label>`,
        )}
      </div>`;
    });
  }
  private settled(chosen: string[] | null): TemplateResult {
    if (!chosen)
      return html`<section class="slurp-card slurp-settled">
        <p class="slurp-status" role="status">${count(this.items.length)} found · answered in chat</p>
      </section>`;
    const left = this.items.length - chosen.length;
    const running = chosen.length > 0 && (this.working || this.sending);
    let status = html`<span>Nothing set up</span>`;
    if (running) status = html`${workingWave()}${sheenLabel(`Setting up ${count(chosen.length)}`, true)}`;
    else if (chosen.length) status = html`${icon(Check, 14)}<span>${count(chosen.length)} chosen</span>`;
    return html`<section class="slurp-card slurp-settled">
      <p class="slurp-status" role="status">
        ${status}${left ? html`<span class="slurp-detail">${left} left alone</span>` : nothing}
      </p>
      ${running ? html`<p class="slurp-next">Sign-ins come first, then the import. Each step shows up below.</p>` : nothing}
      <details class="slurp-list">
        <summary>Show the list</summary>
        ${this.groups(new Set(chosen), true)}
      </details>
    </section>`;
  }
  protected render() {
    if (this.reply !== undefined) return this.settled(slurpConfirmedIds(this.reply, this.items));
    const checked = this.checked();
    if (this.sending) return this.settled(checked);
    return html`<section class="slurp-card" aria-label="Found on this Mac">
      <header class="slurp-head">
        <strong>Found on this Mac</strong>
        <span>Uncheck anything ${brandName()} should leave alone.</span>
      </header>
      ${this.groups(new Set(checked), false)}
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
