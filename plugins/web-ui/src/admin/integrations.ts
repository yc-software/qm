import { reviewChange, savedSection, settingStatus, textField, toggleField } from "./setting-controls.ts";
import { settingsChoice, settingsSection } from "../settings-layout.ts";
import { switchTrack } from "../switch.ts";
import { icon } from "../icons.ts";
import { Check } from "lucide";
import { badge, skeletonCards } from "./shared.ts";
import { html, nothing, render } from "lit";
import type { AdminPage } from "./sections.ts";
import { putSetting } from "./setting-state.ts";
import { classMap } from "lit/directives/class-map.js";
import { slackMark } from "../slack-mark.ts";
import { connectorLogo } from "../connector-logo.ts";
import { connectorName } from "../keychain-state.ts";
import { repeat } from "lit/directives/repeat.js";
import {
  states,
  connectors,
  installation,
  emoji,
  context,
  loadScope,
  type SlackSetting,
} from "./integrations-state.ts";

let page: AdminPage;
let failure = "";
let loading = false;
const draw = () => page?.host.isConnected && render(template(), page.host);
for (const owner of [...states.values(), connectors, installation]) owner.render = draw;
for (const s of states.values()) s.save = () => save(s);

export async function mount(next: AdminPage) {
  page = next;
  Object.assign(context, { api: next.api, orgScope: () => next.orgScope });
  failure = "";
  loading = true;
  draw();
  if (next.view === "connectors") {
    await connectors.load();
    if (next.current()) loading = false;
    return draw();
  }
  const [r] = await Promise.all([
    next.api("GET", "/api/scopes/" + encodeURIComponent(next.orgScope) + "?view=slack-settings"),
    installation.load(),
  ]);
  if (!next.current()) return;
  loading = false;
  if (!r.ok) failure = r.status === 403 ? "You don't administer this scope." : r.data?.message || "Failed to load.";
  else loadScope(r.data, next.orgScope);
  if (states.get("ack-emoji")!.available) void emoji.load();
  draw();
}

async function save(s: SlackSetting) {
  const view = page;
  const body = s.collect();
  if (s.key === "external-slack-participants") {
    const before = JSON.parse(s.baseline).on;
    const choice = (on: boolean | null) => audienceChoices.find(({ value }) => value === on)!;
    const proposed = choice(body.on);
    const confirmed = await reviewChange({
      title: proposed.title,
      subtitle: "This organization-wide audience boundary applies to future Slack turns.",
      facts: [
        ["Scope", "Organization · " + view.org],
        ["Current", choice(before).label],
        ["Proposed", proposed.label],
      ],
      warning: proposed.warning,
      confirmLabel: proposed.label,
      danger: !!body.on,
    });
    if (!confirmed || !view.current()) return;
  }
  const r = await putSetting(view, view.orgScope, s, s.key, body);
  if (r?.ok) s.commit(body);
}

function template() {
  if (loading)
    return page.view === "connectors"
      ? html`<div id="view-connectors">${skeletonCards("Loading connectors…")}</div>`
      : html`<div id="view-governance">${skeletonCards("Loading Slack settings…", 4)}</div>`;
  const problem = failure || (installation.data.configured === undefined ? installation.message : "");
  return page.view === "connectors"
    ? html`<div id="view-connectors">${connectorsCard()}${builtIns()}</div>`
    : html`<div id="view-governance">
        <div class="settings-sections">
          ${problem ? html`<p class="hint" role="status">${problem}</p>` : nothing}${slackSections()}
        </div>
      </div>`;
}

function slackSections() {
  const { configured } = installation.data;
  if (configured === undefined) return nothing;
  return configured ? [workspaceSection(), audienceSection(), appearanceSection()] : connectSection();
}

const audienceChoices: { value: boolean | null; label: string; title: string; warning: string }[] = [
  {
    value: false,
    label: "Internal only",
    title: "Return Slack to internal-only?",
    warning:
      "Mixed-audience Slack rooms will stop receiving agent replies after this change, including rooms an owner or admin trusted.",
  },
  {
    value: null,
    label: "Ask in each room",
    title: "Ask before answering in mixed Slack rooms?",
    warning:
      "The agent answers in a mixed Slack room only once the outside people there are trusted. An owner or admin can do that from the room. External users still cannot drive the agent.",
  },
  {
    value: true,
    label: "Allow mixed rooms",
    title: "Allow external Slack audiences?",
    warning:
      "Agent replies and anything read in a mixed Slack room can be visible to guests or Slack Connect participants. External users still cannot drive the agent.",
  },
];
function audienceSection() {
  const s = states.get("external-slack-participants")!;
  return savedSection(
    "Audience",
    "audience",
    "Whether the agent answers in Slack rooms that include people from outside the organization.",
    [s],
    { [s.key]: "External Slack audience" },
    html`<div class="settings-row">
      <div class="settings-row-copy">
        <div class="settings-row-title">External Slack audience</div>
        <div class="settings-row-note">
          Whether internal members may chat with the agent in Slack rooms that include an external user (Connect member
          or guest). By default it asks: an owner or admin can trust the people in a room from Slack. Its replies, and
          anything it reads there, are visible to those externals. Externals themselves still can't interact.
        </div>
      </div>
      ${settingsChoice("External Slack audience", audienceChoices, s.draft.on, (on) => s.change({ on }))}
    </div>`,
  );
}
function appearanceSection() {
  const pin = states.get("channel-header-pin-default")!,
    ack = states.get("ack-emoji")!;
  return savedSection(
    "How QM shows up",
    "how-qm-shows-up",
    "What the bot posts and reacts with in Slack.",
    [pin, ack],
    { [pin.key]: "Pinned channel message", [ack.key]: "Acknowledgment emoji" },
    html`${pin.available ? pinRow(pin) : nothing}${ack.available ? ackRow(ack) : nothing}`,
  );
}
function pinRow(s: SlackSetting) {
  return html`<div class="settings-row">
    <div class="settings-row-copy">
      <div class="settings-row-title">Pinned channel message</div>
      <div class="settings-row-note">
        When QM joins an internal Slack channel, it can post and pin a message showing the active model and a link to
        that channel’s settings. Turn this off to remove QM’s pinned message from channels using this default.
        Individual channels can override it on their settings page.
      </div>
    </div>
    <label class="setting-toggle"
      ><input
        type="checkbox"
        role="switch"
        id="channel-header-pin-default"
        aria-label="Post and pin this message by default"
        .checked=${!!s.draft.on}
        @change=${(e: Event) => s.change({ on: (e.target as HTMLInputElement).checked })}
      />${switchTrack(!!s.draft.on)}</label
    >
    <figure class="slack-message-example">
      <figcaption>Example · pinned in #product</figcaption>
      <div class="slack-example-message">
        <span class="slack-example-avatar" aria-hidden="true">Q</span>
        <div>
          <strong>QM</strong> <span class="muted">APP</span>
          <p>Using Sonnet here. <span class="slack-example-link">More settings</span></p>
        </div>
      </div>
      <p class="hint">
        “More settings” opens this channel’s settings page. The model name follows the channel’s selected model.
      </p>
    </figure>
  </div>`;
}
function ackRow(s: SlackSetting) {
  return html`<div class="settings-row">
    <div class="settings-row-copy">
      <div class="settings-row-title">Acknowledgment emoji</div>
      <div class="settings-row-note">
        The emoji the bot may react with to acknowledge a Slack message, org-wide. Add names from the workspace's emoji
        (custom and standard). Remove every chip to restore the built-in rotation.
      </div>
    </div>
    <div id="ack-emoji-chips" class="ack-emoji-control">
      ${s.draft.names?.length ? emojiChips(s) : html`<span class="muted">Built-in rotation</span>`}<span
        class="ack-emoji-add"
      >
        <button type="button" id="ack-emoji-open" @click=${() => toggleEmoji(s)} class="btn ghost" aria-haspopup="true">
          + Add emoji
        </button>
        <div class=${classMap({ "emoji-picker": true, hidden: !emoji.open })} id="ack-emoji-picker">
          <input
            type="text"
            id="ack-emoji-search"
            .value=${emoji.query}
            @input=${(e: Event) => {
              emoji.query = (e.target as HTMLInputElement).value;
              s.render();
            }}
            @keydown=${(e: KeyboardEvent) => emojiKey(e, s)}
            placeholder="Search emoji"
            autocomplete="off"
          />
          <div class="emoji-picker-scroll" id="ack-emoji-results">${emojiResults(s)}</div>
        </div>
      </span>
    </div>
  </div>`;
}
function connectorsCard() {
  const s = connectors;
  return html`<section class="card" id="card-connectors">
    <div class="head">
      <h2>OAuth apps</h2>
      <p>
        Each connector needs its own OAuth app's client ID and secret before anyone can link it. A connector stays
        hidden in everyone's web UI until you set its client here. The secret is write-only and never displayed. Applies
        org-wide.
      </p>
    </div>
    <div class="body">
      <div id="conn-list" class=${connectors.displayed.length ? "" : "hint"}>${connectorRows()}</div>
    </div>
    <div
      class=${classMap({ body: true, hidden: !s.editor })}
      id="conn-editor"
      style="border-top: 1px solid var(--border, #2a2a2a); padding-top: 12px"
    >
      <div class="sc-form-head">
        <p class="hint" id="conn-form-title">
          ${s.editing ? "Editing " + connectorName(s.editing) : "Add a connector"}
        </p>
        <span class=${"badge " + (s.editing ? "info" : "muted")} id="conn-form-mode"
          >${s.editing ? "Editing" : "New"}</span
        >
      </div>
      <label style="display: block; margin-bottom: 8px"
        >Connector
        <select
          id="conn-provider"
          style="width: 100%"
          ?disabled=${Boolean(s.editing)}
          @change=${(e: Event) => s.change("provider", (e.target as HTMLSelectElement).value)}
        >
          ${repeat(
            s.catalog,
            (c) => c.provider,
            (c) =>
              html`<option value=${c.provider} .selected=${c.provider === s.draft.provider}>
                ${connectorName(c.provider) + (c.configured ? " (configured)" : "")}
              </option>`,
          )}
        </select></label
      >
      <div id="conn-guide" class="hint" style="margin: 0 0 12px">${connectorGuide()}</div>
      ${textField("Client ID", 8, "conn-client-id", s.draft.clientId, (v) => s.change("clientId", v), { placeholder: "OAuth client ID", auto: "off" })}
      ${textField("Client secret", 8, "conn-client-secret", s.draft.clientSecret, (v) => s.change("clientSecret", v), { type: "password", auto: "off", placeholder: s.editing && s.list.find((c) => c.provider === s.editing)?.hasSecret ? "•••• set (re-enter to replace)" : "(write-only)" })}
      <p class="field-hint" id="conn-secret-hint">
        ${s.editing ? "Saving requires the client secret. Re-enter it to keep this connector working." : "Secret values are write-only and will not be displayed after saving."}
      </p>
      ${toggleField("Enabled", 8, s.draft.enabled, (on) => s.change("enabled", on), { id: "conn-enabled" })}
    </div>
    <div class="foot">
      <button type="button" id="add-oauth-app" class=${s.editor ? "btn hidden" : "btn"} @click=${() => openConnector()}>
        + Add OAuth app</button
      ><button
        class=${classMap({ btn: true, primary: true, hidden: !s.editor })}
        id="conn-save"
        ?disabled=${s.saving}
        @click=${() => s.save()}
      >
        ${s.editing ? "Save changes" : "Save connector"}</button
      ><button class=${s.editor ? "btn" : "btn hidden"} id="conn-reset" @click=${() => s.reset()}>Cancel</button
      >${settingStatus(s, "st-connectors")}
    </div>
  </section>`;
}
function workspaceSection() {
  const s = installation,
    d = s.data;
  return settingsSection(
    "Workspace",
    html`<div class="settings-card" id="card-slack-installation">
        <div class="settings-row">
          <div class="settings-row-copy">
            <div class="settings-row-title slack-workspace-name">
              <span id="slack-installation-state">${installationTitle(d)}</span
              >${s.connected ? badge(html`${icon(Check, 12)}Connected`, "ok slack-connected-badge") : nothing}
            </div>
            <div class="settings-row-note" id="slack-installation-description">${installationDescription(d)}</div>
          </div>
          <div class="slack-connection-actions">
            ${
              d.installAvailable
                ? html`<button
                    class="btn"
                    id="slack-installation-start"
                    ?disabled=${!!s.busy || d.source === "admin"}
                    title=${d.source === "admin" ? "Remove your current connection before switching to the hosted app." : ""}
                    @click=${() => s.start()}
                  >
                    ${slackMark(20)}<span>Re-add to Slack</span>
                  </button>`
                : nothing
            }
            <button class="btn danger" id="slack-installation-delete" ?disabled=${!!s.busy} @click=${() => s.remove()}>
              Disconnect
            </button>
          </div>
        </div>
        ${ownAppGuide(
          d.source === "service" ? "Use your own Slack app" : "Replace this Slack app",
          html`<p class="slack-own-app-note">
              Replacing a connected app changes the bot identity. Invite the new bot to your channels and start a new DM
              with it. The old app stays installed until a workspace admin removes
              it.${
                d.installAvailable && d.source !== "service"
                  ? " To switch back to the QM app, disconnect here first, then choose Connect Slack."
                  : ""
              }
            </p>
            ${ownAppSteps()}`,
        )}
      </div>
      ${installationStatus()}`,
    { id: "workspace", card: false, note: "Where QM’s bot lives." },
  );
}
function connectSection() {
  const s = installation,
    d = s.data;
  return html`<section class="settings-section" id="workspace">
    <div class="settings-card slack-connect" id="card-slack-installation">
      <div class="slack-connect-hero">
        ${slackMark(40)}
        <div class="slack-connect-copy">
          <h3 id="slack-installation-state">${installationTitle(d)}</h3>
          <p id="slack-installation-description">${installationDescription(d)}</p>
        </div>
        ${
          d.installAvailable
            ? html`<button
                class="btn primary slack-connect-btn"
                id="slack-installation-start"
                ?disabled=${!!s.busy}
                @click=${() => s.start()}
              >
                ${slackMark(18)}Connect Slack
              </button>`
            : nothing
        }
      </div>
      ${d.installAvailable ? ownAppGuide("Use your own Slack app instead", ownAppSteps()) : ownAppSteps()}
    </div>
    ${installationStatus()}
  </section>`;
}
function ownAppGuide(label: string, body: unknown) {
  return html`<details
    class="slack-own-app"
    id="slack-own-app-guide"
    .open=${installation.guide}
    @toggle=${(e: Event) => {
      installation.guide = (e.target as HTMLDetailsElement).open;
    }}
  >
    <summary>
      <span id="slack-own-app-label">${label}</span><span class="slack-guide-arrow" aria-hidden="true">›</span>
    </summary>
    ${body}
  </details>`;
}
function ownAppSteps() {
  const s = installation,
    d = s.data,
    ready = !!(s.botToken.trim() && s.appToken.trim());
  return html`<ol class="slack-steps">
    <li>
      ${step(
        "Create the app from QM’s manifest",
        html`Choose your company workspace, review the permissions and click <strong>Create</strong>. The manifest sets
          up the bot, message events, buttons and Socket Mode.`,
      )}
      <a
        class="btn"
        id="slack-installation-create"
        href=${d.createUrl || "https://api.slack.com/apps?new_app=1"}
        target="_blank"
        rel="noopener noreferrer"
        >Create Slack app ↗</a
      >
    </li>
    <li>
      ${step(
        "Install it to your workspace",
        html`In <strong>OAuth &amp; Permissions</strong>, click <strong>Install to Workspace</strong> and approve
          access. Copy the <strong>Bot User OAuth Token</strong>, which starts with <code>xoxb-</code>.`,
      )}
    </li>
    <li>
      ${step(
        "Make an app-level token",
        html`In <strong>Basic Information → App-Level Tokens</strong>, click <strong>Generate Token and Scopes</strong>.
          Name it <strong>QM connection</strong>, add <code>connections:write</code> and copy the token, which starts
          with <code>xapp-</code>.`,
      )}
    </li>
    <li>
      ${step(
        "Paste both tokens",
        "They must come from the same app. QM checks them before it connects.",
        html`<div class="slack-token-fields">
          ${tokenField(s, "botToken", "Bot User OAuth Token", "slack-bot-token", "xoxb-…")}
          ${tokenField(s, "appToken", "App-Level Token", "slack-app-token", "xapp-…")}
        </div>`,
      )}
      <button class="btn primary" id="slack-installation-save" ?disabled=${!ready || !!s.busy} @click=${() => s.save()}>
        Validate and connect
      </button>
    </li>
  </ol>`;
}
function step(title: string, note: unknown, extra: unknown = nothing) {
  return html`<div class="slack-step-copy">
    <div class="settings-row-title">${title}</div>
    <div class="settings-row-note">${note}</div>
    ${extra}
  </div>`;
}
function installationStatus() {
  return html`<span class=${"status " + installation.tone} role="status" id="st-slack-installation"
    >${installation.message}</span
  >`;
}
function tokenField(
  s: typeof installation,
  key: "botToken" | "appToken",
  label: string,
  id: string,
  placeholder: string,
) {
  const set = (value: string) => {
    s[key] = value;
    s.revision++;
    s.render();
  };
  return textField(label, 12, id, s[key], set, { type: "password", auto: "off", placeholder });
}
function openConnector(connector?: Parameters<typeof connectors.edit>[0]) {
  connectors.edit(connector);
  document.getElementById("conn-client-id")?.focus();
  document
    .getElementById("card-connectors")
    ?.scrollIntoView({ behavior: "smooth", block: connector ? "nearest" : "start" });
}
function connectorRows() {
  if (!connectors.displayed.length) return "No connectors configured. Add one below to make it linkable in the web UI.";
  return html`<div class="settings-card oauth-app-list">
    ${repeat(
      connectors.displayed,
      (c) => c.provider,
      (c) =>
        html`<div class=${classMap({ "oauth-app-row": true, "is-editing": c.provider === connectors.editing })}>
          ${connectorLogo(c.provider)}
          <div class="credential-main">
            <div class="credential-title">
              <strong>${connectorName(c.provider)}</strong><span class="credential-slug">${c.provider}</span>
            </div>
            <div class="hint">
              ${c.inherited ? "Configured by deployment secrets" : "client " + (c.clientId || "None") + (c.updatedBy ? " · by " + c.updatedBy : "") + (c.updatedAt ? " · " + new Date(c.updatedAt).toLocaleString() : "")}
            </div>
            <div class="credential-badges">
              ${badge(c.enabled === false ? "Disabled" : "Enabled", c.enabled === false ? "warn" : "ok")}${badge(c.inherited || c.hasSecret ? "Secret set" : "Secret missing", c.inherited || c.hasSecret ? "ok" : "err")}
            </div>
          </div>
          <div class="credential-actions">
            ${c.inherited ? html`<button class="btn" type="button" @click=${() => openConnector(c)}>Override here</button>` : html`<button class="btn" type="button" @click=${() => openConnector(c)}>Edit</button><button type="button" class="btn compact rowbtn danger" title="Delete connector" aria-label=${"Delete " + connectorName(c.provider)} @click=${() => connectors.remove(c.provider)}>Delete</button>`}
          </div>
        </div>`,
    )}
  </div>`;
}
function connectorGuide() {
  const c = connectors.catalog.find((c) => c.provider === connectors.draft.provider);
  if (!c?.setupGuide) return nothing;
  return html`<a href=${c.setupGuide.url} target="_blank" rel="noopener noreferrer"
      >${"Open " + c.setupGuide.console + " ↗"}</a
    >
    <div>${"Callback URL: " + location.origin + "/v1/connectors/oauth/" + c.redirectPath}</div>
    <div>${c.scopes?.length ? "Scopes: " + c.scopes.join(", ") : "Scopes are selected in the provider."}</div>
    <ol>
      ${c.setupGuide.steps.map((step) => html`<li>${step}</li>`)}
    </ol>`;
}
function builtIns() {
  return html`<section class="card" id="card-built-in-connectors">
    <div class="head"><h2>Built-in connectors</h2></div>
    <div class=${connectors.catalog.length ? "" : "hint"} id="built-in-connectors">
      ${
        connectors.catalog.length
          ? repeat(
              connectors.catalog,
              (c) => c.provider,
              (c) =>
                html`<div class="credential-row">
                  <div class="credential-main">
                    <strong>${connectorName(c.provider)}</strong>
                    <div class="hint">${c.configured ? "Available to users" : "Requires an OAuth app"}</div>
                  </div>
                  ${badge(c.configured ? "Configured" : "Not configured", c.configured ? "ok" : "muted")}
                </div>`,
            )
          : "No built-in connectors are available."
      }
    </div>
  </section>`;
}
function emojiChips(s: SlackSetting) {
  return repeat(
    s.draft.names || [],
    (name: string) => name,
    (name: string) =>
      html`<span
        data-chip=${name}
        style="display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border:1px solid var(--border, #d4d4d4);border-radius:999px;font-size:13px"
        ><span
          >${emoji.catalog[name] ? html`<img src=${emoji.catalog[name]} alt=${name} class="ack-emoji-img" style="margin-right:4px" />` : (emoji.standard.find((e) => e[0] === name)?.[1] || "") + " "}${":" + name + ":"}</span
        ><button
          class="btn"
          type="button"
          aria-label=${"Remove " + name}
          style="border:0;background:none;cursor:pointer;padding:0;font-size:14px;line-height:1"
          @click=${() => s.change({ names: s.draft.names.filter((v: string) => v !== name) })}
        >
          ×
        </button></span
      >`,
  );
}
function emojiResults(s: SlackSetting) {
  if (emoji.error) return html`<div class="emoji-picker-empty">${emoji.error}</div>`;
  const q = emoji.query.trim().toLowerCase().replace(/:/g, ""),
    taken = new Set(s.draft.names || []),
    sections = new Map<string, string[][]>();
  const custom = Object.keys(emoji.catalog)
    .filter((n) => !taken.has(n) && (!q || n.includes(q)))
    .sort();
  if (custom.length)
    sections.set(
      "Custom",
      custom.map((n) => [n, ""]),
    );
  for (const entry of emoji.standard) {
    if (taken.has(entry[0]) || emoji.catalog[entry[0]] || (q && !entry[0].includes(q))) continue;
    if (!sections.has(entry[2])) sections.set(entry[2], []);
    sections.get(entry[2])!.push(entry);
  }
  if (!sections.size)
    return html`<div class="emoji-picker-empty">${"No emoji match “" + emoji.query.trim() + "”"}</div>`;
  return [...sections].map(
    ([title, entries]) =>
      html`<div class="emoji-picker-section">${title}</div>
        <div class="emoji-picker-grid">
          ${entries.map(
            ([name, glyph]) =>
              html`<button
                class="btn"
                type="button"
                title=${":" + name + ":"}
                aria-label=${name}
                @click=${() => {
                  emoji.open = false;
                  s.change({ names: [...s.draft.names, name] });
                }}
              >
                ${emoji.catalog[name] ? html`<img src=${emoji.catalog[name]} alt=${name} loading="lazy" />` : glyph}
              </button>`,
          )}
        </div>`,
  );
}
function toggleEmoji(s: SlackSetting) {
  emoji.open = !emoji.open;
  emoji.query = "";
  s.render();
  if (emoji.open) document.getElementById("ack-emoji-search")?.focus();
}
function emojiKey(event: KeyboardEvent, s: SlackSetting) {
  if (event.key === "Escape") {
    event.preventDefault();
    emoji.open = false;
    s.render();
  }
  if (event.key === "Enter") {
    event.preventDefault();
    (document.querySelector("#ack-emoji-results button") as HTMLButtonElement | null)?.click();
  }
}
document.addEventListener("mousedown", (event) => {
  if (emoji.open && !(event.target as Element).closest("#ack-emoji-picker, #ack-emoji-open")) {
    emoji.open = false;
    draw();
  }
});

function installationTitle(data: Record<string, any>) {
  if (data.configured) return data.teamName || data.teamId || "Slack workspace";
  return data.source === "invalid_environment" ? "Finish connecting your app" : "Connect Slack";
}
function installationDescription(data: Record<string, any>) {
  if (data.configured) return data.source === "service" ? "QM app" : "Custom app";
  return data.installAvailable
    ? "Add QM to your workspace so people can mention it in channels and message it directly."
    : "Create a Slack app from QM’s manifest and paste its two tokens. People can then mention QM in channels and message it directly.";
}
