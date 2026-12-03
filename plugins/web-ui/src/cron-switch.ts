import { html, type TemplateResult } from "lit";
import { api } from "./core-bridge";
import type { CronView } from "./crons";
import { tip } from "./tooltip";

export function listCrons(): Promise<{ crons: CronView[]; visible?: CronView[] }> {
  return api("/api/crons");
}

export async function switchCron(id: string, enabled: boolean): Promise<void> {
  await api(`/api/crons/${encodeURIComponent(id)}/${enabled ? "enable" : "disable"}`, { method: "POST" });
}

export function canManageCron(c: CronView, mine: boolean): boolean {
  return c.permission ? c.permission === "manage" : mine;
}

export function cronSwitch(c: CronView, toggle: (enabled: boolean) => void, noun = "cron"): TemplateResult {
  return html`<button
    class="cron-switch ${c.enabled ? "on" : ""}"
    type="button"
    role="switch"
    aria-checked=${c.enabled ? "true" : "false"}
    ${tip(c.enabled ? `Pause this ${noun}` : `Turn this ${noun} on`)}
    @click=${() => toggle(!c.enabled)}
  >
    <span class="cron-switch-track"><span></span></span><span>${c.enabled ? "On" : "Off"}</span>
  </button>`;
}
