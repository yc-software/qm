import { LitElement, html, nothing } from "lit";
import { CalendarClock } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { reportHandledError } from "./browser-errors";
import { cronTitle } from "./bot-types";
import { api } from "./core-bridge";
import { cronRunSummary, describeSchedule } from "./cron-format";
import { canManageCron, cronSwitch } from "./cron-switch";
import type { CronView } from "./crons";
import { icon } from "./icons";

export class WelcomeSetup extends LitElement {
  static properties = {
    company: {},
    crons: { state: true },
    error: { state: true },
  };
  declare company: string;
  private crons: Array<{ cron: CronView; mine: boolean }> = [];
  private error = "";

  protected createRenderRoot(): HTMLElement {
    return this;
  }

  connectedCallback(): void {
    super.connectedCallback();
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      const listed = await api<{ crons: CronView[]; visible?: CronView[] }>("/api/crons");
      this.crons = [
        ...listed.crons.map((cron) => ({ cron, mine: true })),
        ...(listed.visible ?? []).map((cron) => ({ cron, mine: false })),
      ].filter(({ cron }) => !cron.archived);
      this.dispatchEvent(new CustomEvent("welcome-running", { detail: this.crons.length }));
    } catch (error) {
      reportHandledError("welcome_setup_crons", error);
    }
  }

  private async toggle(cron: CronView, enabled: boolean): Promise<void> {
    this.error = "";
    try {
      await api(`/api/crons/${encodeURIComponent(cron.id)}/${enabled ? "enable" : "disable"}`, { method: "POST" });
    } catch (error) {
      this.error = errMessage(error, enabled ? "Couldn’t turn that job on." : "Couldn’t turn that job off.");
    }
    await this.load();
  }

  protected render() {
    if (!this.crons.length) return nothing;
    return html`<div class="welcome-section">
        <h2>Set up for you</h2>
        <p>QM already runs these for ${this.company}. Switch off any you don’t want.</p>
      </div>
      <ul class="welcome-rows welcome-boxed">
        ${this.crons.map(
          ({ cron, mine }) =>
            html`<li class="welcome-row ${cron.enabled ? "" : "off"}">
              <span class="welcome-row-icon" aria-hidden="true">${icon(CalendarClock, 17)}</span>
              <span class="welcome-row-text"
                ><b>${cronTitle(cron)}</b
                ><span class="welcome-row-meta"
                  >${describeSchedule(cron.schedule)}<span class="welcome-row-dot">·</span>${cronRunSummary(cron)}</span
                ></span
              >
              ${canManageCron(cron, mine) ? cronSwitch(cron, (enabled) => void this.toggle(cron, enabled)) : nothing}
            </li>`,
        )}
      </ul>
      ${this.error ? html`<p class="welcome-rows-more" role="alert">${this.error}</p>` : nothing}`;
  }
}

if (!customElements.get("qm-welcome-setup")) customElements.define("qm-welcome-setup", WelcomeSetup);
