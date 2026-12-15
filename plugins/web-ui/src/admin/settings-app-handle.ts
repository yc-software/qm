import { html, nothing } from "lit";
import { APP_HANDLE_CHARS, APP_HANDLE_MAX, isAppHandleShape } from "../../../chassis/src/dns-label.ts";
import { settingsSection } from "../settings-layout.ts";
import { saveButton, settingStatus } from "./setting-controls.ts";
import type { SettingsState } from "./settings.ts";

const APP_HANDLE_RULE = `Use ${APP_HANDLE_CHARS}.`;

export function appHandleError(handle: string): string | undefined {
  return isAppHandleShape(handle) ? undefined : APP_HANDLE_RULE;
}

export function appHandleSection(s: SettingsState) {
  if (!s.available) return nothing;
  return settingsSection(
    "Apps",
    html`<div class="settings-row">
      <div class="settings-row-copy">
        <label class="settings-row-title" for="app-handle">App handle</label>
        <div class="settings-row-note">${APP_HANDLE_RULE} Changing it moves every app to a new address.</div>
      </div>
      <input
        type="text"
        id="app-handle"
        maxlength=${APP_HANDLE_MAX}
        autocapitalize="off"
        spellcheck="false"
        .value=${s.draft.handle || ""}
        @input=${(e: Event) => s.change("handle", (e.target as HTMLInputElement).value)}
      />
    </div>`,
    {
      id: "apps",
      note: s.message
        ? settingStatus(s)
        : html`Published apps are served at <code>&lt;handle&gt;-&lt;app&gt;</code> on the apps domain.`,
      action: saveButton(s, "Save"),
    },
  );
}
