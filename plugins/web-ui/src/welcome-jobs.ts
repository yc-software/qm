import { LitElement, html, nothing } from "lit";
import { ArrowUpRight, Check } from "lucide";
import type { WelcomeJob } from "../../chassis/src/suggested-activities.ts";
import { connectorLogo } from "./connector-logo";
import { icon } from "./icons";

export interface JobApp {
  id: string;
  name: string;
  logoUrl?: string;
  connected: boolean;
  connect?: () => void;
}

const names = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

export class WelcomeJobs extends LitElement {
  static properties = {
    jobs: { attribute: false },
    apps: { attribute: false },
    onPick: { attribute: false },
    open: { state: true },
  };
  declare jobs: WelcomeJob[];
  declare apps: ReadonlyMap<string, JobApp>;
  declare onPick: (prompt: string) => void;
  private open = -1;

  protected createRenderRoot(): HTMLElement {
    return this;
  }

  protected render() {
    return html`<ul class="welcome-rows">
      ${this.jobs.map((job, index) => {
        const needs = job.needs.flatMap((id) => this.apps.get(id) ?? []);
        const missing = needs.filter((app) => !app.connected);
        const waiting = missing.length > 0;
        const expanded = waiting && this.open === index;
        const select = () => {
          if (waiting) this.open = expanded ? -1 : index;
          else this.onPick(job.prompt);
        };
        return html`<li>
          <button
            type="button"
            class="welcome-row"
            aria-expanded=${waiting ? String(expanded) : nothing}
            @click=${select}
          >
            <span class="welcome-row-icon" aria-hidden="true">${job.icon}</span>
            <span class="welcome-row-text"
              ><b>${job.title}</b
              ><span class="welcome-row-meta"
                >${job.trigger}${
                  needs.length
                    ? html`<span class="welcome-row-dot">·</span>${needs.map(
                          (app, at) => html`${at ? ", " : ""}${connectorLogo(app.id, app.logoUrl)}${app.name}`,
                        )}`
                    : nothing
                }${job.source ? html`<span class="welcome-row-dot">·</span>${job.source}` : nothing}</span
              ></span
            >
            <span class="welcome-row-go" aria-hidden="true">${icon(ArrowUpRight, 14)}</span>
          </button>
          ${
            expanded
              ? html`<div class="welcome-job-connect">
                  <p>Connect ${names.format(missing.map((app) => app.name))} to turn this on.</p>
                  <div class="welcome-job-connect-apps">
                    ${needs.map((app) =>
                      app.connect && !app.connected
                        ? html`<button type="button" @click=${app.connect}>
                            ${connectorLogo(app.id, app.logoUrl)}Connect ${app.name}
                          </button>`
                        : html`<span class=${app.connected ? "connected" : ""}
                            >${connectorLogo(app.id, app.logoUrl)}${app.name}${
                              app.connected ? icon(Check, 13) : nothing
                            }</span
                          >`,
                    )}
                  </div>
                </div>`
              : nothing
          }
        </li>`;
      })}
    </ul>`;
  }
}

if (!customElements.get("qm-welcome-jobs")) customElements.define("qm-welcome-jobs", WelcomeJobs);
