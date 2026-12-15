import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { settingsSection } from "../settings-layout.ts";
import { saveButton, settingStatus } from "./setting-controls.ts";
import { restoreSoul, type SettingsState } from "./settings.ts";

const value = (event: Event) => (event.target as HTMLInputElement).value;
export function soulSection(s: SettingsState) {
  const saved = JSON.parse(s.baseline).content || "";
  const content = s.draft.content || "";
  const shown = s.editing ? content : saved;
  return settingsSection(
    "Organization SOUL",
    html`<div class="settings-row soul-row">
        <div class="settings-row-copy">
          <label class="settings-row-title" for="soul">Standing instructions</label>
          <div class="settings-row-note">
            <span id="soul-ver"
              >${s.draft.expectedVersion ? "Saved version " + s.draft.expectedVersion : "No saved revision"}</span
            >
            ·
            <span id="soul-size"
              >${shown.length.toLocaleString() + " characters · about " + Math.ceil(shown.length / 4).toLocaleString() + " tokens"}</span
            >${
              s.editing
                ? html` ·
                    <span id="soul-validation"
                      >${content.length >= 100000 ? "Maximum length reached" : "Draft valid"}</span
                    >`
                : nothing
            }
          </div>
        </div>
        <button
          class="btn"
          type="button"
          id="soul-edit"
          @click=${() => {
            s.editing = !s.editing;
            if (!s.editing) s.draft.content = saved;
            s.changed();
            if (s.editing) document.getElementById("soul")?.focus();
          }}
        >
          ${s.editing ? "Cancel" : "Edit"}
        </button>
        ${
          s.editing
            ? html`<textarea
                  id="soul"
                  maxlength="100000"
                  placeholder="No scope-specific instructions"
                  .value=${content}
                  @input=${(e: Event) => s.change("content", value(e))}
                ></textarea>
                ${
                  content === saved
                    ? nothing
                    : html`<div class="soul-diff" id="soul-diff">
                        <section>
                          <h4>Saved revision</h4>
                          <pre id="soul-saved">${saved || "No saved instructions"}</pre>
                        </section>
                        <section>
                          <h4>Current draft</h4>
                          <pre id="soul-draft">${content || "Instructions will be cleared"}</pre>
                        </section>
                      </div>`
                }`
            : html`<p class="soul-preview" id="soul-preview">${saved || "No saved instructions"}</p>`
        }
      </div>
      <div class="settings-row">
        <div class="settings-row-copy">
          <div class="settings-row-title">Version history</div>
          <div class="settings-row-note">
            ${s.history.length ? "Recent saved revisions, newest first." : "History begins with the next saved revision."}
          </div>
        </div>
        ${
          s.history.length
            ? html`<button
                class="settings-theme-link"
                type="button"
                id="soul-history-link"
                aria-expanded=${s.showHistory}
                @click=${() => {
                  s.showHistory = !s.showHistory;
                  s.render();
                }}
              >
                ${s.showHistory ? "Hide" : "Show"}
              </button>`
            : nothing
        }
      </div>
      ${
        s.showHistory
          ? repeat(
              s.history,
              (r) => r.version,
              (r) =>
                html`<div class="settings-row">
                  <div class="settings-row-copy">
                    <div class="settings-row-title">Version ${r.version}</div>
                    <div class="settings-row-note">
                      ${r.updatedBy || "Author unavailable"} ·
                      ${r.updatedAt ? new Date(r.updatedAt).toLocaleString() : "Time unavailable"}
                    </div>
                  </div>
                  ${
                    r.version === s.draft.expectedVersion
                      ? html`<span class="settings-row-note">Current</span>`
                      : html`<button
                          class="btn"
                          type="button"
                          ?disabled=${s.saving}
                          @click=${() => restoreSoul({ ...r })}
                        >
                          Restore
                        </button>`
                  }
                </div>`,
            )
          : nothing
      }`,
    {
      id: "organization-soul",
      note: s.message
        ? settingStatus(s)
        : "Write the standing instructions composed into every system prompt for this scope. Saving creates a durable revision; restoring an older revision creates a new one.",
      action: saveButton(s, "Save"),
    },
  );
}
