import { LitElement, html, nothing } from "lit";
import { CalendarClock } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { reportHandledError } from "./browser-errors";
import { cronTitle } from "./bot-types";
import { cronNextFire, cronRunSummary, describeSchedule } from "./cron-format";
import { canManageCron, cronSwitch, listCrons, switchCron } from "./cron-switch";
import type { CronView } from "./crons";
import { icon } from "./icons";

function spent(cron: CronView): boolean {
  return !cron.schedule.cron && cron.schedule.everyMs == null && cron.lastFiredAt != null;
}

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
      const listed = await listCrons();
      this.crons = [
        ...listed.crons.map((cron) => ({ cron, mine: true })),
        ...(listed.visible ?? []).map((cron) => ({ cron, mine: false })),
      ]
        .filter(({ cron }) => !cron.archived && !spent(cron))
        .sort((a, b) => (cronNextFire(a.cron) ?? Infinity) - (cronNextFire(b.cron) ?? Infinity));
      this.dispatchEvent(new CustomEvent("welcome-running", { detail: this.crons.length }));
    } catch (error) {
      reportHandledError("welcome_setup_crons", error);
    }
  }

  private async toggle(cron: CronView, enabled: boolean): Promise<void> {
    this.error = "";
    try {
      await switchCron(cron.id, enabled);
    } catch (error) {
      reportHandledError("welcome_setup_switch", error);
      this.error = errMessage(error, enabled ? "Couldn’t turn that job on." : "Couldn’t turn that job off.");
    }
    await this.load();
  }

  protected render() {
    if (!this.crons.length) return nothing;
    return html`<div class="welcome-section">
        <h2>Set up for you</h2>
        <p>The recurring jobs QM has for you and ${this.company}.</p>
      </div>
      <ul class="welcome-rows welcome-boxed">
        ${this.crons.map(
          ({ cron, mine }) =>
            html`<li class="welcome-row ${cron.enabled ? "" : "off"}">
              <span class="welcome-row-icon" aria-hidden="true">${icon(CalendarClock, 17)}</span>
              <span class="welcome-row-text"
                ><b>${cronTitle(cron)}</b
                ><span class="welcome-row-meta"
                  >${
                    cron.schedule.cron || cron.schedule.everyMs != null
                      ? html`${describeSchedule(cron.schedule)}<span class="welcome-row-dot">·</span>`
                      : nothing
                  }${cronRunSummary(cron)}</span
                ></span
              >
              ${canManageCron(cron, mine) ? cronSwitch(cron, (enabled) => void this.toggle(cron, enabled), "job") : nothing}
            </li>`,
        )}
      </ul>
      ${this.error ? html`<p class="welcome-rows-more" role="alert">${this.error}</p>` : nothing}`;
  }
}

if (!customElements.get("qm-welcome-setup")) customElements.define("qm-welcome-setup", WelcomeSetup);
