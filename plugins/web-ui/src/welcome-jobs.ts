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
}

const names = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

export class WelcomeJobs extends LitElement {
  static properties = {
    jobs: { attribute: false },
    apps: { attribute: false },
    onPick: { attribute: false },
    onConnect: { attribute: false },
    open: { state: true },
  };
  declare jobs: WelcomeJob[];
  declare apps: ReadonlyMap<string, JobApp>;
  declare onPick: (prompt: string) => void;
  declare onConnect: (app: string) => void;
  private open = -1;

  protected createRenderRoot(): HTMLElement {
    return this;
  }

  protected render() {
    return html`<ul class="welcome-rows">
      ${this.jobs.map((job, index) => {
        const needs = job.needs.flatMap((id) => this.apps.get(id) ?? []);
        const waiting = needs.some((app) => !app.connected);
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
                  <p>Connect ${names.format(needs.map((app) => app.name))} to turn this on.</p>
                  <div class="welcome-job-connect-apps">
                    ${needs.map((app) =>
                      app.connected
                        ? html`<span class="connected"
                            >${connectorLogo(app.id, app.logoUrl)}${app.name}${icon(Check, 13)}</span
                          >`
                        : html`<button type="button" @click=${() => this.onConnect(app.id)}>
                            ${connectorLogo(app.id, app.logoUrl)}Connect ${app.name}
                          </button>`,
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
