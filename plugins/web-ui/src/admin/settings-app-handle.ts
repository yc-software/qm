import { html } from "lit";
import { APP_HANDLE_CHARS, APP_HANDLE_MAX, isAppHandleShape } from "../../../chassis/src/dns-label.ts";
import { inputRow, savedSection } from "./setting-controls.ts";
import type { SettingsState } from "./settings.ts";

const APP_HANDLE_RULE = `Use ${APP_HANDLE_CHARS}.`;

export function appHandleError(handle: string): string | undefined {
  return isAppHandleShape(handle) ? undefined : APP_HANDLE_RULE;
}

export const appHandleSection = (s: SettingsState) =>
  savedSection(
    "Published apps",
    "published-apps",
    "Where apps people publish from QM are served.",
    [s],
    { "app-handle": "App handle" },
    inputRow({
      id: "app-handle",
      title: "App handle",
      note: html`Published apps are served at <code>&lt;handle&gt;-&lt;app&gt;</code> on the apps domain.
        ${APP_HANDLE_RULE} Changing it moves every app to a new address.`,
      width: "240px",
      maxLength: APP_HANDLE_MAX,
      plain: true,
      value: s.draft.handle || "",
      set: (value) => s.change("handle", value),
    }),
  );
