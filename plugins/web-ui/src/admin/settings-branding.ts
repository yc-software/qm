import { html, nothing } from "lit";
import { ifDefined } from "lit/directives/if-defined.js";
import { settingsSection } from "../settings-layout.ts";
import { saveButton, settingStatus } from "./setting-controls.ts";
import type { SettingsState } from "./settings.ts";

const fields = [
  [
    "accent",
    "branding-accent",
    "Accent color",
    "The highlight color across the web UI, admin, and portal.",
    "",
    "#4f46e5",
  ],
  [
    "markUrl",
    "branding-mark-url",
    "Brand icon (https image URL)",
    "The square image that stands in for the name in the top left. There is none unless you set one.",
    "500",
    "https://example.com/icon.png",
  ],
  ["mark", "branding-mark", "Brand mark (1–2 chars)", "A badge drawn in the icon's place instead.", "2", "A"],
  [
    "selfLabel",
    "branding-self-label",
    "Assistant label",
    "The assistant's name everywhere it introduces itself.",
    "40",
    "Agent",
  ],
  ["orgName", "branding-org-name", "Organization name", "How the assistant refers to this org.", "40", "Acme Corp"],
  [
    "supportSlackUrl",
    "branding-support-slack-url",
    "Help link (https Slack URL)",
    'Where "Message us on Slack" points when this org runs out of included model budget.',
    "500",
    "https://acme.slack.com/archives/C0123",
  ],
];

export function brandingSection(s: SettingsState) {
  if (!s.available) return nothing;
  return settingsSection(
    "Branding",
    fields.map(
      ([key, id, label, note, max, placeholder]) =>
        html`<div class="settings-row">
          <div class="settings-row-copy">
            <label class="settings-row-title" for=${id}>${label}</label>
            <div class="settings-row-note">${note}</div>
          </div>
          <input
            type=${key.endsWith("Url") ? "url" : "text"}
            id=${id}
            maxlength=${ifDefined(max || undefined)}
            placeholder=${placeholder}
            .value=${s.draft[key] || ""}
            @input=${(e: Event) => s.change(key, (e.target as HTMLInputElement).value)}
          />
        </div>`,
    ),
    {
      id: "branding",
      note: s.message
        ? settingStatus(s)
        : "How this org's surfaces look. Leave a field blank to use the deployment default.",
      action: saveButton(s, "Save"),
    },
  );
}
