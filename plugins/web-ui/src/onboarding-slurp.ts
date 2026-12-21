import { LitElement, html, nothing, type TemplateResult } from "lit";
import {
  Box,
  Check,
  ClipboardCheck,
  Download,
  Files,
  FolderGit2,
  KeyRound,
  Laptop,
  Lightbulb,
  LogIn,
  Share2,
  ShieldCheck,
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

type Group = Exclude<SlurpItem["group"], "share">;
type Step = Group | "review";
interface Kind {
  title: string;
  glyph: IconNode;
  found: string;
  keep: string;
  never: string;
  next: string;
}

const kinds = (name: string): Record<Group, Kind> => ({
  agents: {
    title: "AI tools",
    glyph: Sparkles,
    found:
      "Memory, commands and past sessions from your coding agents, by name, count and size. None of it has been opened. Past sessions start unchecked: they are large and hold whatever was pasted into them.",
    keep: `Copied as written into one archive in your Files, marked “From this Mac, not ${name}”. ${name} can search and cite it, and will suggest a few memories from it for you to approve.`,
    never: `It does not become ${name} memory or ${name} sessions, and no one else can see it.`,
    next: `kept as a reference archive, not as ${name} memory`,
  },
  skills: {
    title: "Skills",
    glyph: Box,
    found: "Skills from your coding agents, by name. A pack of skills is one row.",
    keep: `Saved as your skills in ${name}. A pack comes over together, and a skill that sits in several tools comes over once.`,
    never: "Files named like a key or password are left behind.",
    next: "saved as your skills",
  },
  repos: {
    title: "Projects",
    glyph: FolderGit2,
    found: "Your git projects, each with the opening line of its README and the agent rules files it has.",
    keep: `That one-line note is saved to memory, so ${name} knows what you work on.`,
    never: "No code is copied or uploaded.",
    next: "a one-line note on each, saved to memory",
  },
  shell: {
    title: "Tools you use",
    glyph: SquareTerminal,
    found: "The tools you run most, counted on this Mac from your shell history.",
    keep: "The tool’s name is saved to memory.",
    never: "No command you typed left this Mac, and none is saved.",
    next: "names saved to memory",
  },
  env: {
    title: "Services",
    glyph: KeyRound,
    found: "Services your projects use, worked out on this Mac from the names of variables in env files.",
    keep: `The service’s name is saved to memory. Ones ${name} can connect are also offered under App sign-ins.`,
    never: "No key or value left this Mac, and none is saved.",
    next: "names saved to memory",
  },
  files: {
    title: "Files",
    glyph: Files,
    found:
      "Documents on your Desktop and in Documents, by name. Ones that match your company start checked, and the rest start unchecked.",
    keep: "A copy is uploaded to your Files. They are private to you and shared with no one.",
    never: "Nothing unchecked is uploaded, and files named like a key or password are not offered.",
    next: "uploaded to your Files, private to you",
  },
  apps: {
    title: "App sign-ins",
    glyph: LogIn,
    found: "Apps you seem to use, each with the reason it is suggested.",
    keep: `${name} opens the app’s own sign-in page in your browser, one at a time. If you are already signed in there, it is one click on Allow.`,
    never: `Your passwords stay with you. ${name} never sees, reads or types one.`,
    next: "sign-in pages open in your browser",
  },
  memories: {
    title: "Suggested memories",
    glyph: Lightbulb,
    found: "A few things worth remembering, drawn from the archive of your AI tools on this Mac.",
    keep: "Saved to your memory, noted as coming from this Mac.",
    never: "A tossed suggestion is not saved. The archive still holds the original.",
    next: "saved to your memory",
  },
});

const count = (n: number): string => `${n} ${n === 1 ? "item" : "items"}`;
const kept = new Map<string, Set<string>>();
const unfolded = new Map<string, Set<Group>>();
const stepAt = new Map<string, number>();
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
              >${name} looks at what is on this Mac, shows you exactly what it found, and sets up only what you
              keep.</small
            >
          </div>
        </header>
        <ol class="slurp-steps">
          <li>
            <span
              ><b>It looks.</b> Lists your AI tools, projects, documents and apps by name. On this Mac it also works out
              three short summaries: the tools you run most, what each project is, and which services your projects
              use.</span
            >
          </li>
          <li>
            <span
              ><b>You go through it.</b> One step at a time, each saying what was found and what keeping it does. Toss
              anything.</span
            >
          </li>
          <li>
            <span
              ><b>It sets up what you kept.</b> App sign-ins open in your browser. AI tool history is kept as a
              reference marked “From this Mac, not ${name}”. Only documents you check are uploaded, and they stay
              private to you.</span
            >
          </li>
        </ol>
        <p class="slurp-never">
          ${icon(ShieldCheck, 15)}<span
            >It never uploads a file named like a key or password, never copies code, and never shares anything with
            anyone else.</span
          >
        </p>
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
  private kept(): Set<string> {
    const known = kept.get(this.card);
    if (known) return known;
    const fresh = new Set(this.items.filter((item) => !item.off).map((item) => item.id));
    kept.set(this.card, fresh);
    return fresh;
  }
  private checked(): string[] {
    const on = this.kept();
    return this.items.filter((item) => on.has(item.id)).map((item) => item.id);
  }
  private set(ids: string[], on: boolean): void {
    const now = this.kept();
    for (const id of ids) {
      if (on) now.add(id);
      else now.delete(id);
    }
    this.requestUpdate();
  }
  private steps(): Step[] {
    const groups = SLURP_GROUPS.filter(
      (group): group is Group => group !== "share" && this.items.some((item) => item.group === group),
    );
    return groups.length === 1 && !this.of("share").length ? groups : [...groups, "review"];
  }
  private of(group: SlurpItem["group"]): SlurpItem[] {
    return this.items.filter((item) => item.group === group);
  }
  private async go(to: number): Promise<void> {
    stepAt.set(this.card, to);
    this.requestUpdate();
    await this.updateComplete;
    const body = this.querySelector<HTMLElement>(".slurp-body");
    if (!body) return;
    body.scrollTop = 0;
    body.focus({ preventScroll: true });
    this.scrollIntoView({ block: "nearest" });
  }
  private async unfold(group: Group): Promise<void> {
    unfolded.set(this.card, new Set(unfolded.get(this.card)).add(group));
    this.requestUpdate();
    await this.updateComplete;
    this.querySelectorAll<HTMLInputElement>(".slurp-row input")[FOLD - 1]?.focus({ preventScroll: true });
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
  private toggle(ids: string[]) {
    return (event: Event) => this.set(ids, (event.target as HTMLInputElement).checked);
  }
  private row(item: SlurpItem, on: Set<string>): TemplateResult {
    return html`<label class="slurp-row">
      <input type="checkbox" .checked=${on.has(item.id)} @change=${this.toggle([item.id])} />
      ${item.group === "apps" ? connectorLogo(item.label.toLowerCase().replaceAll(" ", "")) : nothing}
      <span class="slurp-text"
        ><span>${item.label}</span>${item.detail ? html`<small>${item.detail}</small>` : nothing}</span
      >
    </label>`;
  }
  private list(group: Group, items: SlurpItem[], on: Set<string>): TemplateResult {
    if (group === "shell")
      return html`<div class="slurp-chips">
        ${items.map(
          (item) =>
            html`<label class="slurp-chip">
              <input type="checkbox" .checked=${on.has(item.id)} @change=${this.toggle([item.id])} />
              <span>${item.label}</span>${item.detail ? html`<small>${item.detail}</small>` : nothing}
            </label>`,
        )}
      </div>`;
    const ordered = [...items.filter((item) => !item.off), ...items.filter((item) => item.off)];
    const open = unfolded.get(this.card)?.has(group) ?? false;
    const shown = ordered.length > FOLD && !open ? ordered.slice(0, FOLD - 1) : ordered;
    const split = ordered.some((item) => item.off) && ordered.some((item) => !item.off);
    return html`${shown.map(
      (item, at) =>
        html`${
          split && (at === 0 || (item.off && !shown[at - 1]!.off))
            ? html`<small class="slurp-caption">${item.off ? "Not suggested" : "Suggested"}</small>`
            : nothing
        }${this.row(item, on)}`,
    )}
    ${
      shown.length < ordered.length
        ? html`<button type="button" class="kc-text-action slurp-more" @click=${() => void this.unfold(group)}>
            Show all ${ordered.length}
          </button>`
        : nothing
    }`;
  }
  private step(group: Group, kind: Kind, on: Set<string>, single: boolean): TemplateResult {
    const items = this.of(group);
    const ids = items.map((item) => item.id);
    const n = items.filter((item) => on.has(item.id)).length;
    return html`<div class="slurp-step-head">
        ${single ? nothing : html`<strong>${kind.title}</strong>`}
        <small class="slurp-count">${n} of ${items.length} kept</small>
        <button type="button" class="kc-text-action" @click=${() => this.set(ids, n === 0)}>
          ${n ? "Toss all" : "Keep all"}
        </button>
      </div>
      <dl class="slurp-facts">
        <div>
          <dt>Found</dt>
          <dd>${kind.found}</dd>
        </div>
        <div>
          <dt>Keep</dt>
          <dd>${kind.keep}</dd>
        </div>
        <div>
          <dt>Never</dt>
          <dd>${kind.never}</dd>
        </div>
      </dl>
      ${this.list(group, items, on)}`;
  }
  private review(steps: Step[], all: Record<Group, Kind>, on: Set<string>): TemplateResult {
    const offers = this.of("share");
    return html`<div class="slurp-step-head">
        <strong>Review</strong>
        <small>This is what happens when you confirm.</small>
      </div>
      <ul class="slurp-review">
        ${steps.map((step, at) => {
          if (step === "review") return nothing;
          const n = this.of(step).filter((item) => on.has(item.id)).length;
          return html`<li class=${n ? "" : "slurp-none"}>
            ${icon(all[step].glyph, 15)}
            <span class="slurp-text"
              ><span
                ><b>${all[step].title}</b> ·
                ${n ? `${n} kept` : "none kept"}${n ? html`<small> · ${all[step].next}</small>` : nothing}</span
              ></span
            >
            <button type="button" class="kc-text-action" @click=${() => void this.go(at)}>Change</button>
          </li>`;
        })}
      </ul>
      ${
        offers.length
          ? html`<div class="slurp-optin" role="group" aria-label="Optional sharing">
              <small class="slurp-caption"
                >${icon(Share2, 13)}Optional. Separate from everything above, and off unless you check it.</small
              >
              ${offers.map((item) => this.row(item, on))}
            </div>`
          : nothing
      }`;
  }
  private status(chosen: Set<string>): TemplateResult {
    const left = this.items.length - chosen.size;
    const busy = this.working || this.sending;
    if (!chosen.size)
      return html`<p class="connector-widget slurp-card slurp-status" role="status">
        <span class="slurp-status-line"
          ><strong>Nothing kept</strong><small>Nothing was saved, uploaded or signed in to.</small></span
        >
      </p>`;
    const all = kinds(brandName());
    const signIns = this.items.some((item) => item.group === "apps" && chosen.has(item.id));
    return html`<div class="connector-widget slurp-card slurp-status" role="status">
      <span class="slurp-status-line"
        >${
          busy
            ? html`${workingWave()}${sheenLabel(`Setting up ${count(chosen.size)}`, true)}`
            : html`${icon(Check, 15)}<strong>${count(chosen.size)} kept</strong>`
        }${left ? html`<small>${left} tossed</small>` : nothing}</span
      >
      ${
        busy
          ? html`<small
              >${signIns ? "Sign-in pages open in your browser one at a time. Finish each one. " : ""}One summary comes
              at the end.</small
            >`
          : nothing
      }
      <ul class="slurp-chosen">
        ${SLURP_GROUPS.map((group) => {
          const n = this.of(group).filter((item) => chosen.has(item.id)).length;
          if (!n) return nothing;
          return group === "share"
            ? html`<li>${icon(Share2, 13)}Sharing<b>on</b></li>`
            : html`<li>${icon(all[group].glyph, 13)}${all[group].title}<b>${n}</b></li>`;
        })}
      </ul>
    </div>`;
  }
  protected render() {
    const checked = this.checked();
    if (this.chosen || this.sending) return this.status(new Set(this.chosen ?? checked));
    const on = new Set(checked);
    const all = kinds(brandName());
    const steps = this.steps();
    const at = Math.min(stepAt.get(this.card) ?? 0, steps.length - 1);
    const step = steps[at]!;
    const single = steps.length === 1;
    const last = at === steps.length - 1;
    const next = steps[at + 1];
    const title = single && step !== "review" ? all[step].title : "Found on this Mac";
    const unsaved = checked.length
      ? "Nothing happens until you press this."
      : "Nothing will be saved, uploaded or signed in to.";
    return html`<section class="connector-widget slurp-card" aria-label=${title}>
      <header class="slurp-head">
        ${tile(single && step !== "review" ? all[step].glyph : Laptop)}
        <div class="slurp-title">
          <strong>${title}</strong>
          <small
            >${
              single
                ? "Keep or toss each one. Nothing is saved until you confirm."
                : "One step at a time. Nothing is saved until you confirm at the end."
            }</small
          >
        </div>
      </header>
      ${
        single
          ? nothing
          : html`<nav class="slurp-rail" aria-label="Steps">
              ${steps.map((entry, index) => {
                const name = entry === "review" ? "Review" : all[entry].title;
                return html`<button
                  type="button"
                  title=${name}
                  aria-label="Step ${index + 1} of ${steps.length}: ${name}"
                  aria-current=${index === at ? "step" : "false"}
                  @click=${() => void this.go(index)}
                >
                  ${icon(entry === "review" ? ClipboardCheck : all[entry].glyph, 14)}
                </button>`;
              })}
              <small>${at + 1} of ${steps.length}</small>
            </nav>`
      }
      <div
        class="slurp-body ${single ? "slurp-single" : ""}"
        tabindex="-1"
        role="group"
        aria-label=${step === "review" ? "Review" : all[step].title}
      >
        ${step === "review" ? this.review(steps, all, on) : this.step(step, all[step], on, single)}
      </div>
      <footer class="slurp-foot">
        ${at > 0 ? html`<button type="button" class="btn" @click=${() => void this.go(at - 1)}>Back</button>` : nothing}
        ${
          last
            ? html`<button
                type="button"
                class="btn ${checked.length ? "primary" : ""}"
                ?disabled=${!this.ready}
                @click=${() => void this.confirm()}
              >
                ${checked.length ? `${single ? "Keep" : "Set up"} ${count(checked.length)}` : "Keep nothing"}
              </button>`
            : html`<button type="button" class="btn primary" @click=${() => void this.go(at + 1)}>
                Next: ${next === "review" ? "Review" : all[next!].title}
              </button>`
        }
        <small>${last ? unsaved : `${on.size} kept so far. You confirm on the last step.`}</small>
      </footer>
    </section>`;
  }
}
if (!customElements.get("qm-onboarding-slurp")) customElements.define("qm-onboarding-slurp", OnboardingSlurp);
if (!customElements.get("qm-onboarding-slurp-offer"))
  customElements.define("qm-onboarding-slurp-offer", OnboardingSlurpOffer);
