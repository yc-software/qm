import { html, nothing, render } from "lit";
import { classMap } from "lit/directives/class-map.js";
import { repeat } from "lit/directives/repeat.js";
import { badge } from "./shared.ts";
import { textField } from "./setting-controls.ts";
import type { AdminPage } from "./sections.ts";

type Mapping = { discordUserId: string; email: string };
type MappingRow = Mapping & { key: number };
type Status = {
  configured?: boolean;
  guildId?: string;
  guildName?: string;
  botUserId?: string;
  botUsername?: string;
  userMappings?: Mapping[];
  updatedBy?: string;
  updatedAt?: string;
  lastError?: string;
};

let page: AdminPage;
let rowKeys = 0;

class DiscordAdminState {
  data: Status = {};
  rows: MappingRow[] = [];
  botToken = "";
  guildId = "";
  loading = false;
  busy = "";
  message = "";
  tone = "";
  request = 0;
  render = () => {};
  get configured(): boolean {
    return !!this.data.configured;
  }
  setStatus(message: string, tone: string) {
    this.message = message;
    this.tone = tone;
    this.render();
  }
  setData(data: Status) {
    this.data = data;
    this.guildId = data.guildId || "";
    this.rows = (data.userMappings || []).map((m) => ({ ...m, key: ++rowKeys }));
    if (!this.rows.length) this.addRow(false);
  }
  addRow(draw = true) {
    this.rows = [...this.rows, { key: ++rowKeys, discordUserId: "", email: "" }];
    if (draw) this.render();
  }
  updateRow(key: number, field: keyof Mapping, value: string) {
    this.rows = this.rows.map((row) => (row.key === key ? { ...row, [field]: value } : row));
  }
  removeRow(key: number) {
    this.rows = this.rows.filter((row) => row.key !== key);
    if (!this.rows.length) this.addRow(false);
    this.render();
  }
  async load() {
    const request = ++this.request;
    this.loading = true;
    this.message = "";
    this.render();
    const result = await page.api("GET", "/api/discord-tenant");
    if (request !== this.request || !page.current()) return;
    this.loading = false;
    if (!result.ok) {
      this.setData({});
      return this.setStatus(
        result.data?.message || "Failed to load Discord setup.",
        result.status === 404 ? "warn" : "err",
      );
    }
    this.setData(result.data || {});
    this.render();
  }
  async run(busy: string, work: () => Promise<void>) {
    if (this.busy) return;
    this.busy = busy;
    this.render();
    try {
      await work();
    } finally {
      this.busy = "";
      this.render();
    }
  }
  async save() {
    const userMappings = this.rows
      .filter((row) => row.discordUserId.trim() || row.email.trim())
      .map(({ discordUserId, email }) => ({ discordUserId: discordUserId.trim(), email: email.trim().toLowerCase() }));
    await this.run("save", async () => {
      this.setStatus(this.configured ? "Saving Discord settings…" : "Connecting Discord…", "saving");
      const body = { guildId: this.guildId, userMappings, botToken: this.botToken };
      const result = await page.api("PUT", "/api/discord-tenant", body);
      if (!page.current()) return;
      if (!result.ok) return this.setStatus(result.data?.message || "Discord setup failed.", "err");
      this.botToken = "";
      this.setData(result.data || {});
      this.setStatus("Discord settings saved.", "ok");
    });
  }
  async remove() {
    if (this.busy || !confirm("Disconnect Discord for this tenant? QM will stop replying in that Discord server."))
      return;
    await this.run("remove", async () => {
      this.setStatus("Disconnecting Discord…", "saving");
      const result = await page.api("DELETE", "/api/discord-tenant");
      if (!page.current()) return;
      if (!result.ok) return this.setStatus(result.data?.message || "Disconnect failed.", "err");
      this.botToken = "";
      this.setData(result.data || {});
      this.setStatus("Discord disconnected.", "ok");
    });
  }
}

const state = new DiscordAdminState();
state.render = () => page?.host.isConnected && render(template(), page.host);

export async function mount(next: AdminPage) {
  page = next;
  await state.load();
}

function template() {
  const d = state.data;
  return html`<div id="view-discord-settings">
    <div class="governance-content">
      <section class="card" id="card-discord-tenant">
        <div class="head">
          <h2>Discord server</h2>
          <p>Connect one Discord bot to one server for this tenant. Token values are write-only and never displayed.</p>
        </div>
        <div class="body">
          <div class="discord-connection">
            <div>
              <h3 id="discord-tenant-state">${discordTitle(d)}</h3>
              <p class="hint" id="discord-tenant-description">${discordDescription(d)}</p>
              <div class="credential-badges">
                ${discordBadge(d)}${d.guildId ? badge("Server " + d.guildId, "info") : nothing}${badge(String(d.userMappings?.length ?? 0) + " linked users", "muted")}
              </div>
            </div>
            <button
              class=${classMap({ btn: true, danger: true, hidden: !d.configured })}
              ?disabled=${!!state.busy}
              @click=${() => state.remove()}
            >
              Disconnect
            </button>
          </div>
          ${d.lastError ? html`<p class="admin-notice">${d.lastError}</p>` : nothing}
          <details id="discord-setup-guide" open>
            <summary>
              <span>Setup instructions</span><span class="slack-guide-arrow" aria-hidden="true">›</span>
            </summary>
            <ol>
              <li>Create a Discord application and bot in the Discord Developer Portal.</li>
              <li>
                Enable <strong>Message Content Intent</strong>. Server Members Intent is not required when each linked
                user is fetched by ID.
              </li>
              <li>Invite the bot to exactly one server for this tenant, then copy the bot token and server ID.</li>
              <li>
                Link each Discord user ID to an existing QM email. In Discord, enable Developer Mode and use Copy User
                ID.
              </li>
              <li>
                Save below. Later link changes do not require re-entering the token while the server stays the same.
              </li>
            </ol>
          </details>
          <div id="discord-connection-editor">
            ${textField(
              "Bot token",
              "",
              "discord-bot-token",
              state.botToken,
              (v) => {
                state.botToken = v;
              },
              {
                type: "password",
                auto: "off",
                placeholder: state.configured ? "Leave blank to keep current token" : "Discord bot token",
              },
            )}
            ${textField(
              "Server ID",
              "",
              "discord-guild-id",
              state.guildId,
              (v) => {
                state.guildId = v;
              },
              { auto: "off", placeholder: "Discord server ID" },
            )}
            <h3>Linked users</h3>
            <p class="hint">A Discord user ID links to one existing QM email.</p>
            ${repeat(
              state.rows,
              (row: MappingRow) => row.key,
              (row: MappingRow) =>
                html`<div style="display: flex; gap: 8px; align-items: flex-end">
                  ${textField("Discord user ID", "", `discord-user-${row.key}`, row.discordUserId, (v) => state.updateRow(row.key, "discordUserId", v), { auto: "off", flex: true })}
                  ${textField("QM email", "", `discord-email-${row.key}`, row.email, (v) => state.updateRow(row.key, "email", v), { type: "email", auto: "off", flex: true })}
                  <button
                    class="btn danger"
                    type="button"
                    style="margin-bottom: 8px"
                    aria-label="Remove link"
                    @click=${() => state.removeRow(row.key)}
                  >
                    Remove
                  </button>
                </div>`,
            )}
            <button class="btn" type="button" @click=${() => state.addRow()}>+ Link a user</button>
          </div>
          <div class="foot">
            <button class="btn primary" ?disabled=${!!state.busy || state.loading} @click=${() => state.save()}>
              ${state.configured ? "Save Discord settings" : "Connect Discord"}
            </button>
            <span class=${classMap({ status: true, [state.tone]: !!state.tone })} role="status" id="st-discord-tenant"
              >${state.message}</span
            >
          </div>
        </div>
      </section>
    </div>
  </div>`;
}

function discordBadge(d: Status) {
  if (d.lastError) return badge("Stopped", "warn");
  if (d.configured) return badge("Configured", "ok");
  return badge("Not configured", "muted");
}

function discordTitle(data: Status) {
  if (state.loading) return "Loading Discord setup";
  if (data.guildName) return data.guildName;
  if (data.guildId) return "Discord server " + data.guildId;
  return "Connect Discord";
}

function discordDescription(data: Status) {
  if (state.loading) return "Checking the current tenant configuration…";
  if (data.configured) return "Bot " + (data.botUsername || data.botUserId) + " is configured for this tenant.";
  return "Paste a bot token, server ID, and the users to link to connect Discord.";
}
