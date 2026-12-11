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
  connected?: boolean;
  guildId?: string;
  guildName?: string;
  botUserId?: string;
  botUsername?: string;
  mappingCount?: number;
  userMappings?: Mapping[];
  updatedBy?: string;
  updatedAt?: string;
  lastError?: string;
};

let page: AdminPage;
let rowKeys = 0;
let healthTimer: ReturnType<typeof setTimeout> | undefined;
const HEALTH_REFRESH_MS = 5_000;

class DiscordAdminState {
  data: Status = {};
  rows: MappingRow[] = [];
  botToken = "";
  guildId = "";
  rotateToken = "";
  loading = false;
  busy = "";
  message = "";
  tone = "";
  request = 0;
  healthRevision = 0;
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
    this.render();
  }
  removeRow(key: number) {
    this.rows = this.rows.filter((row) => row.key !== key);
    if (!this.rows.length) this.addRow(false);
    this.render();
  }
  mappings(): Mapping[] | string {
    const seen = new Set<string>();
    const out: Mapping[] = [];
    for (const row of this.rows) {
      const discordUserId = row.discordUserId.trim();
      const email = row.email.trim().toLowerCase();
      if (!discordUserId && !email) continue;
      if (!discordUserId || !email) return "Each mapping needs both a Discord user ID and a QM email.";
      if (seen.has(discordUserId)) return "Each Discord user ID can only appear once.";
      seen.add(discordUserId);
      out.push({ discordUserId, email });
    }
    return out;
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
      this.data = {};
      this.guildId = "";
      this.rows = [];
      this.setStatus(result.data?.message || "Failed to load Discord setup.", result.status === 404 ? "warn" : "err");
      if (!this.rows.length) this.addRow(false);
      return this.render();
    }
    this.setData(result.data || {});
    this.render();
  }
  async refreshHealth(view: AdminPage) {
    if (!this.configured || this.busy || this.loading) return;
    const revision = this.healthRevision;
    const result = await view.api("GET", "/api/discord-tenant");
    if (!result.ok || !view.current() || page !== view || this.busy || this.healthRevision !== revision) return;
    const status = result.data as Status | undefined;
    if (!status?.configured || status.guildId !== this.data.guildId) return;
    if (status.connected === this.data.connected && status.lastError === this.data.lastError) return;

    this.data = { ...this.data, connected: status.connected, lastError: status.lastError };
    this.render();
  }
  async run(busy: string, work: () => Promise<void>) {
    if (this.busy) return;
    ++this.healthRevision;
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
    const guildId = this.guildId.trim();
    const userMappings = this.mappings();
    if (!guildId) return this.setStatus("Guild ID is required.", "err");
    if (!this.configured && !this.botToken.trim())
      return this.setStatus("Bot token is required for first connect.", "err");
    if (typeof userMappings === "string") return this.setStatus(userMappings, "err");
    await this.run("save", async () => {
      this.setStatus(this.configured ? "Saving Discord settings…" : "Connecting Discord…", "saving");
      const body = { guildId, userMappings, ...(this.botToken.trim() ? { botToken: this.botToken.trim() } : {}) };
      const result = await page.api("PUT", "/api/discord-tenant", body);
      if (!page.current()) return;
      if (!result.ok) return this.setStatus(result.data?.message || "Discord setup failed.", "err");
      this.botToken = "";
      this.setData(result.data || {});
      this.setStatus("Discord settings saved.", "ok");
    });
  }
  async rotate() {
    const botToken = this.rotateToken.trim();
    if (!botToken) return this.setStatus("New bot token is required.", "err");
    await this.run("rotate", async () => {
      this.setStatus("Rotating Discord bot token…", "saving");
      const result = await page.api("PUT", "/api/discord-tenant/token", { botToken });
      if (!page.current()) return;
      if (!result.ok) return this.setStatus(result.data?.message || "Token rotation failed.", "err");
      this.rotateToken = "";
      this.setData(result.data || {});
      this.setStatus("Discord bot token rotated.", "ok");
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
      this.rotateToken = "";
      this.setData(result.data || {});
      this.guildId = "";
      this.setStatus("Discord disconnected.", "ok");
    });
  }
}

const state = new DiscordAdminState();
state.render = () => page?.host.isConnected && render(template(), page.host);

export async function mount(next: AdminPage) {
  clearTimeout(healthTimer);
  page = next;
  await state.load();
  const refresh = async () => {
    if (page !== next || !next.current()) return;
    try {
      await state.refreshHealth(next);
    } finally {
      if (page === next && next.current()) healthTimer = setTimeout(() => void refresh(), HEALTH_REFRESH_MS);
    }
  };
  if (page === next && next.current()) healthTimer = setTimeout(() => void refresh(), HEALTH_REFRESH_MS);
}

function template() {
  return html`<div id="view-discord-settings">
    <div class="governance-content">${connectionCard()}${mappingCard()}${rotationCard()}</div>
  </div>`;
}

function connectionCard() {
  const d = state.data;
  return html`<section class="card sv-discord-settings" id="card-discord-tenant">
    <div class="head">
      <h2>Discord server</h2>
      <p>Connect one Discord bot to one server for this tenant. Token values are write-only and never displayed.</p>
    </div>
    <div class="body">
      <div class="discord-connection">
        <div class="discord-connection-info">
          <h3 id="discord-tenant-state">${discordTitle(d)}</h3>
          <p class="hint" id="discord-tenant-description">${discordDescription(d)}</p>
          <div class="credential-badges">
            ${discordConnectionBadge(d)}${d.guildId ? badge("Guild " + d.guildId, "info") : nothing}${badge(String(d.mappingCount ?? d.userMappings?.length ?? 0) + " mapped users", "muted")}
          </div>
        </div>
        <div class="discord-connection-actions">
          <button
            class=${classMap({ btn: true, danger: true, hidden: !d.configured })}
            ?disabled=${!!state.busy}
            @click=${() => state.remove()}
          >
            Disconnect
          </button>
        </div>
      </div>
      ${d.lastError ? html`<p class="admin-notice">${d.lastError}</p>` : nothing}
      <details id="discord-setup-guide" open>
        <summary><span>Setup instructions</span><span class="slack-guide-arrow" aria-hidden="true">›</span></summary>
        <ol>
          <li>Create a Discord application and bot in the Discord Developer Portal.</li>
          <li>
            Enable <strong>Message Content Intent</strong>. Server Members Intent is not required when each linked user
            is fetched by ID.
          </li>
          <li>Invite the bot to exactly one server for this tenant, then copy the bot token and server ID.</li>
          <li>
            Map each Discord immutable user ID to an existing QM email. In Discord, enable Developer Mode and use Copy
            User ID.
          </li>
          <li>
            Save below. Later mapping changes do not require re-entering the token while the guild stays the same.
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
          "Guild ID",
          "",
          "discord-guild-id",
          state.guildId,
          (v) => {
            state.guildId = v;
          },
          { auto: "off", placeholder: "Discord server ID" },
        )}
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
  </section>`;
}

function mappingCard() {
  return html`<section class="card sv-discord-settings" id="card-discord-mappings">
    <div class="head">
      <h2>User mappings</h2>
      <p>Discord account links are explicit. A Discord user ID maps to one existing QM email.</p>
    </div>
    <div class="body">
      <div class="discord-mapping-list">
        ${repeat(
          state.rows,
          (row: MappingRow) => row.key,
          (row: MappingRow) =>
            html`<div class="discord-mapping-row">
              <label
                ><span class="form-label">Discord user ID</span
                ><input
                  .value=${row.discordUserId}
                  autocomplete="off"
                  @input=${(e: Event) => state.updateRow(row.key, "discordUserId", (e.target as HTMLInputElement).value)}
              /></label>
              <label
                ><span class="form-label">QM email</span
                ><input
                  type="email"
                  .value=${row.email}
                  autocomplete="off"
                  @input=${(e: Event) => state.updateRow(row.key, "email", (e.target as HTMLInputElement).value)}
              /></label>
              <button
                class="btn danger"
                type="button"
                aria-label="Remove mapping"
                @click=${() => state.removeRow(row.key)}
              >
                Remove
              </button>
            </div>`,
        )}
      </div>
      <button class="btn" type="button" @click=${() => state.addRow()}>+ Add user mapping</button>
    </div>
  </section>`;
}

function rotationCard() {
  return html`<section
    class=${classMap({ card: true, "sv-discord-settings": true, hidden: !state.configured })}
    id="card-discord-token-rotation"
  >
    <div class="head">
      <h2>Token rotation</h2>
      <p>Replace the stored Discord bot token without changing the guild or user mappings.</p>
    </div>
    <div class="body">
      ${textField(
        "New bot token",
        "",
        "discord-rotate-token",
        state.rotateToken,
        (v) => {
          state.rotateToken = v;
        },
        { type: "password", auto: "off", placeholder: "New Discord bot token" },
      )}
      <div class="foot">
        <button class="btn" ?disabled=${!!state.busy} @click=${() => state.rotate()}>Rotate token</button>
      </div>
    </div>
  </section>`;
}

function discordConnectionBadge(d: Pick<Status, "connected" | "configured">) {
  if (d.connected) return badge("Connected", "ok");
  if (d.configured) return badge("Disconnected", "warn");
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
  if (data.connected)
    return "Bot " + (data.botUsername || data.botUserId || "connected") + " is connected for this tenant.";
  if (data.configured) return "Discord is configured but currently not connected.";
  return "Paste a bot token, guild ID, and explicit user mappings to connect Discord.";
}
