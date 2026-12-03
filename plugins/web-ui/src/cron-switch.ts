import { html, type TemplateResult } from "lit";
import type { CronView } from "./crons";
import { tip } from "./tooltip";

export function canManageCron(c: CronView, mine: boolean): boolean {
  return c.permission ? c.permission === "manage" : mine;
}

export function cronSwitch(c: CronView, toggle: (enabled: boolean) => void): TemplateResult {
  return html`<button
    class="cron-switch ${c.enabled ? "on" : ""}"
    type="button"
    role="switch"
    aria-checked=${c.enabled ? "true" : "false"}
    ${tip(c.enabled ? "Pause this cron" : "Turn this cron on")}
    @click=${() => toggle(!c.enabled)}
  >
    <span class="cron-switch-track"><span></span></span><span>${c.enabled ? "On" : "Off"}</span>
  </button>`;
}
