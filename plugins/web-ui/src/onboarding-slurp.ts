import { LitElement, html, nothing, type TemplateResult } from "lit";
import {
  Blocks,
  Check,
  Download,
  FileText,
  FolderGit2,
  KeyRound,
  Laptop,
  LogIn,
  Sparkles,
  SquareTerminal,
  type IconNode,
} from "lucide";
import { SLURP_GROUPS, type SlurpItem } from "../../chassis/src/slurp.ts";
import { connectorLogo } from "./connector-logo";
import { DESKTOP_REQUIREMENTS, desktopDownloadUrl } from "./core-fetch";
import { onMacBrowser, onMacDesktop } from "./desktop-computer";
import { icon } from "./icons";
import { brandName, sheenLabel, workingWave } from "./ui";
import "./onboarding-slurp.css";

type Group = SlurpItem["group"];

const GROUPS: Record<Group, { title: string; glyph: IconNode; does: string }> = {
  agents: {
    title: "AI tools",
    glyph: Sparkles,
    does: "Saved as memory and skills. Past sessions are summarized, never copied.",
  },
  skills: {
    title: "Skills",
    glyph: Blocks,
    does: "Saved as your skills. A pack comes over as one skill pack, and a skill in several tools comes over once.",
  },
  repos: {
    title: "Repos",
    glyph: FolderGit2,
    does: "Notes what each repo is for, from its README. No code is copied.",
  },
  shell: { title: "Shell history", glyph: SquareTerminal, does: "Counts the tools you run most. No command is saved." },
  env: {
    title: "Keys and env files",
    glyph: KeyRound,
    does: "Reads names only, to see which services you use. No value is read or uploaded.",
  },
  files: {
    title: "Files",
    glyph: FileText,
    does: "Uploads a copy to your Files. Anything named like a key or password is left out.",
  },
  apps: { title: "App sign-ins", glyph: LogIn, does: "Opens each sign-in page. You sign in; no password is read." },
};

const count = (n: number): string => `${n} ${n === 1 ? "item" : "items"}`;
const unchecked = new Map<string, Set<string>>();
const unfolded = new Map<string, Set<Group>>();
const FOLD = 6;
const tile = (glyph: IconNode): TemplateResult => html`<span class="connector-logo">${icon(glyph, 18)}</span>`;

export class OnboardingSlurpOffer extends LitElement {
  static properties = {
    onSetup: { attribute: false },
    ready: { type: Boolean },
    starting: { state: true },
    downloaded: { state: true },
  };
  declare onSetup: (() => Promise<void>) | undefined;
  declare ready: boolean;
  private starting = false;
  private downloaded = false;

  protected createRenderRoot(): HTMLElement {
    return this;
  }
  private async setUp(): Promise<void> {
    this.starting = true;
    try {
      await this.onSetup?.();
    } finally {
      this.starting = false;
    }
  }
  private action(here: boolean): TemplateResult {
    if (here)
      return html`<button
          type="button"
          class="btn primary"
          ?disabled=${this.starting || !this.ready}
          @click=${() => void this.setUp()}
        >
          Set up everything for me
        </button>
        <small>It asks once before it looks at this Mac.</small>`;
    return html`<a
        class="btn ${this.downloaded ? "" : "primary"}"
        href=${desktopDownloadUrl()}
        target="_blank"
        rel="noreferrer noopener"
        @click=${() => (this.downloaded = true)}
      >
        ${icon(Download, 15)}<span>${this.downloaded ? "Download again" : "Download for Mac"}</span>
      </a>
      <small role="status"
        >${
          this.downloaded
            ? html`Open <b>Install QM</b> from your downloads. The app starts signed in, with this card on its welcome
                screen. You can also ask it to “set up everything for me”.`
            : `Needs the Mac app to look at this computer. ${DESKTOP_REQUIREMENTS}`
        }</small
      >`;
  }
  protected render() {
    const here = onMacDesktop();
    if (!this.onSetup || !(here || onMacBrowser())) return nothing;
    const name = brandName();
    return html`<section class="connector-widget slurp-card" aria-label="Set up from this Mac">
        <header class="slurp-head">
          ${tile(Laptop)}
          <div class="slurp-title">
            <strong>Set up from this Mac</strong>
            <small
              >${name} finds the AI tools, repos, files and apps you already use, and brings over the ones you
              pick.</small
            >
          </div>
        </header>
        <ol class="slurp-steps">
          <li>
            <span><b>It looks.</b> Lists what’s on this Mac by name. Nothing is opened.</span>
          </li>
          <li>
            <span><b>You choose.</b> Uncheck anything on the checklist to leave it alone.</span>
          </li>
          <li>
            <span
              ><b>It sets up.</b> Opens each app’s sign-in page and imports what stayed checked: memory and skills
              without passwords or keys, files as they are. Then it says how it can help.</span
            >
          </li>
        </ol>
        <footer class="slurp-foot">${this.action(here)}</footer>
      </section>
      <small class="slurp-or">Or connect things one at a time</small>`;
  }
}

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
  private async unfold(group: Group): Promise<void> {
    unfolded.set(this.card, new Set(unfolded.get(this.card)).add(group));
    this.requestUpdate();
    await this.updateComplete;
    const rows = this.querySelectorAll<HTMLInputElement>(`[aria-label="${GROUPS[group].title}"] input`);
    rows[FOLD]?.focus({ preventScroll: true });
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
  private group(group: Group, checked: Set<string>): TemplateResult | typeof nothing {
    const items = this.items.filter((item) => item.group === group);
    if (!items.length) return nothing;
    const on = items.filter((item) => checked.has(item.id)).length;
    const { title, glyph, does } = GROUPS[group];
    const open = unfolded.get(this.card)?.has(group) ?? false;
    const shown = items.length > FOLD && !open ? items.slice(0, FOLD - 1) : items;
    const toggle = (ids: string[]) => (event: Event) => this.set(ids, (event.target as HTMLInputElement).checked);
    return html`<div class="slurp-group" role="group" aria-label=${title}>
      <label class="slurp-row slurp-group-row">
        <input
          type="checkbox"
          .checked=${on === items.length}
          .indeterminate=${on > 0 && on < items.length}
          @change=${toggle(items.map((item) => item.id))}
        />
        ${icon(glyph, 15)}
        <span class="slurp-text"><strong>${title}</strong><small>${does}</small></span>
        <small class="slurp-count">${on} of ${items.length}</small>
      </label>
      ${shown.map(
        (item) =>
          html`<label class="slurp-row">
            <input type="checkbox" .checked=${checked.has(item.id)} @change=${toggle([item.id])} />
            ${group === "apps" ? connectorLogo(item.label.toLowerCase().replaceAll(" ", "")) : nothing}
            <span class="slurp-text"
              ><span>${item.label}</span>${
                item.detail ? html`<small title=${item.detail}>${item.detail}</small>` : nothing
              }</span
            >
          </label>`,
      )}
      ${
        shown.length < items.length
          ? html`<button type="button" class="kc-text-action slurp-more" @click=${() => void this.unfold(group)}>
              Show all ${items.length}
            </button>`
          : nothing
      }
    </div>`;
  }
  private status(chosen: Set<string>): TemplateResult {
    const left = this.items.length - chosen.size;
    const busy = this.working || this.sending;
    if (!chosen.size)
      return html`<p class="connector-widget slurp-card slurp-status" role="status">
        <span class="slurp-status-line"><strong>Nothing set up</strong><small>This Mac was left alone.</small></span>
      </p>`;
    const signIns = this.items.some((item) => item.group === "apps" && chosen.has(item.id));
    return html`<div class="connector-widget slurp-card slurp-status" role="status">
      <span class="slurp-status-line"
        >${
          busy
            ? html`${workingWave()}${sheenLabel(`Setting up ${count(chosen.size)}`, true)}`
            : html`${icon(Check, 15)}<strong>${count(chosen.size)} chosen</strong>`
        }${left ? html`<small>${left} left alone</small>` : nothing}</span
      >
      ${
        busy
          ? html`<small
              >${
                signIns
                  ? "Sign-in pages open in your browser one at a time. Finish each one; the import follows."
                  : "The import is running."
              }
              One summary comes at the end.</small
            >`
          : nothing
      }
      <ul class="slurp-chosen">
        ${SLURP_GROUPS.map((group) => {
          const n = this.items.filter((item) => item.group === group && chosen.has(item.id)).length;
          return n ? html`<li>${icon(GROUPS[group].glyph, 13)}${GROUPS[group].title}<b>${n}</b></li>` : nothing;
        })}
      </ul>
    </div>`;
  }
  protected render() {
    const checked = this.checked();
    if (this.chosen || this.sending) return this.status(new Set(this.chosen ?? checked));
    const on = new Set(checked);
    const all = this.items.map((item) => item.id);
    const left = all.length - checked.length;
    return html`<section class="connector-widget slurp-card" aria-label="Found on this Mac">
      <header class="slurp-head">
        ${tile(Laptop)}
        <div class="slurp-title">
          <strong>Found on this Mac</strong>
          <small>Nothing has been opened yet. Uncheck anything ${brandName()} should leave alone.</small>
        </div>
        <button type="button" class="kc-text-action" @click=${() => this.set(all, left > 0)}>
          ${left ? "Check all" : "Uncheck all"}
        </button>
      </header>
      <div class="slurp-groups">${SLURP_GROUPS.map((group) => this.group(group, on))}</div>
      <footer class="slurp-foot">
        <button
          type="button"
          class="btn ${checked.length ? "primary" : ""}"
          ?disabled=${!this.ready}
          @click=${() => void this.confirm()}
        >
          ${checked.length ? `Set up ${count(checked.length)}` : "Skip setup"}
        </button>
        <small
          >${
            checked.length
              ? `${left ? `${left} left alone. ` : ""}Nothing is read or imported until you confirm.`
              : "Nothing on this Mac will be read or imported."
          }</small
        >
      </footer>
    </section>`;
  }
}
if (!customElements.get("qm-onboarding-slurp")) customElements.define("qm-onboarding-slurp", OnboardingSlurp);
if (!customElements.get("qm-onboarding-slurp-offer"))
  customElements.define("qm-onboarding-slurp-offer", OnboardingSlurpOffer);
