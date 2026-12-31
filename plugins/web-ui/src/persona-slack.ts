import { html, nothing, type TemplateResult } from "lit";
import { api } from "./core-fetch";
import { errMessage, swallow } from "../../chassis/src/errors";
import { can } from "./shell-state";

interface PersonaSlackStatus {
  workspaceRequired?: true;
  inactive?: true;
  status: "unconnected" | "pending_install" | "connected";
  appId?: string;
  botUserId?: string;
  teamId?: string;
  teamName?: string;
  oauthAuthorizeUrl?: string;
  hasOrgConfigToken: boolean;
  publicUrlConfigured: boolean;
  manifestCreateUrl: string;
  slackIconWarning?: string;
}

interface PersonaSlackUiState {
  personaId: string;
  loading: boolean;
  busy: boolean;
  status: PersonaSlackStatus | null;
  showSetup: boolean;
  showManual: boolean;
  error: string;
  notice: string | TemplateResult;
}

let state: PersonaSlackUiState | null = null;
let loadSeq = 0;
let installFailure: { personaId: string; message: string } | null = null;
const INSTALL_FAILURES = new Map([
  ["access_denied", "The install was cancelled in Slack."],
  ["ratelimited", "Slack is limiting requests. Wait a minute, then install again."],
  ["wrong_workspace", "Install this app in your organization's Slack workspace."],
]);

export function noteSlackInstallResult(personaId: string, search: string): void {
  const code = new URLSearchParams(search).get("slack_error");
  const message = INSTALL_FAILURES.get(code ?? "") ?? "Slack wasn't connected. Try installing again.";
  installFailure = code ? { personaId, message } : null;
}

export function resetPersonaSlack(): void {
  loadSeq++;
  state = null;
}

export async function loadPersonaSlack(personaId: string, redraw: () => void): Promise<void> {
  const seq = ++loadSeq;
  const failure = installFailure?.personaId === personaId ? installFailure.message : "";
  installFailure = null;
  state = {
    personaId,
    loading: true,
    busy: false,
    status: null,
    showSetup: false,
    showManual: false,
    error: failure,
    notice: "",
  };
  redraw();
  try {
    const status = await api<PersonaSlackStatus>(`/api/personas/${encodeURIComponent(personaId)}/slack`);
    if (seq !== loadSeq || !state || state.personaId !== personaId) return;
    state.status = status;
    state.loading = false;
  } catch (e) {
    if (seq !== loadSeq || !state || state.personaId !== personaId) return;
    state.loading = false;
    if (state.error) swallow("persona slack: load status", e);
    else state.error = errMessage(e, "Couldn't load Slack app status.");
  }
  redraw();
}

export function personaSlackSection(
  personaId: string,
  redraw: () => void,
  iconNotice: (done: string, warning?: string) => string | TemplateResult,
): TemplateResult | typeof nothing {
  if (!state || state.personaId !== personaId) return nothing;
  const current = state;
  const isOrgAdmin = can("admin");

  const act = async (fallback: string, work: () => Promise<void>) => {
    current.busy = true;
    current.error = "";
    current.notice = "";
    redraw();
    try {
      await work();
    } catch (e) {
      current.error = errMessage(e, fallback);
    }
    current.busy = false;
    redraw();
  };

  const runCreate = (body: Record<string, unknown> = {}) =>
    act("Couldn't create Slack app.", async () => {
      const next = await api<PersonaSlackStatus>(`/api/personas/${encodeURIComponent(personaId)}/slack/create`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      current.status = next;
      current.showSetup = false;
      current.notice = iconNotice(
        "Slack app created. Click Install in Slack to finish connecting.",
        next.slackIconWarning,
      );
      if (next.oauthAuthorizeUrl) window.open(next.oauthAuthorizeUrl, "_blank", "noopener");
    });

  const onAddClick = () => {
    if (!current.showSetup && current.status?.hasOrgConfigToken && current.status.publicUrlConfigured) {
      void runCreate();
    } else {
      current.showSetup = !current.showSetup;
      current.showManual = false;
      current.error = "";
      redraw();
    }
  };

  const submitted = (e: SubmitEvent): FormData | null => {
    e.preventDefault();
    return current.busy || !(e.currentTarget instanceof HTMLFormElement) ? null : new FormData(e.currentTarget);
  };
  const text = (form: FormData, name: string): string => String(form.get(name) ?? "").trim();

  const submitConfigToken = async (e: SubmitEvent) => {
    const form = submitted(e);
    if (!form) return;
    const raw = text(form, "token");
    if (!raw) {
      current.error = "Paste a Slack App Configuration refresh token (xoxe-1-…) or access token (xoxe.xoxp-…).";
      redraw();
      return;
    }
    const tokenBody = raw.startsWith("xoxe.") ? { accessToken: raw } : { refreshToken: raw };
    const createBody = raw.startsWith("xoxe.") ? { configToken: raw } : { refreshToken: raw };
    await act("Couldn't save config token.", async () => {
      if (isOrgAdmin && form.has("saveOrg")) {
        const saved = await api<{ warning?: string }>("/api/admin/slack-config-token", {
          method: "PUT",
          body: JSON.stringify(tokenBody),
        });
        if (saved.warning) throw new Error(`No bot app was created. ${saved.warning}`);
        await runCreate({});
      } else {
        await runCreate(createBody);
      }
    });
  };

  const submitManual = async (e: SubmitEvent) => {
    const form = submitted(e);
    if (!form) return;
    await act("Couldn't connect Slack app.", async () => {
      current.status = await api<PersonaSlackStatus>(`/api/personas/${encodeURIComponent(personaId)}/slack`, {
        method: "PUT",
        body: JSON.stringify({ botToken: text(form, "botToken"), signingSecret: text(form, "signingSecret") }),
      });
      current.showSetup = false;
      current.showManual = false;
      current.notice = "Slack app connected.";
    });
  };

  const disconnect = async (deleteRemote: boolean) => {
    if (current.busy) return;
    const prompt = deleteRemote
      ? "Disconnect and delete this Slack app from Slack?"
      : "Disconnect this Slack app from the bot?";
    if (!window.confirm(prompt)) return;
    await act("Couldn't disconnect Slack app.", async () => {
      current.status = await api<PersonaSlackStatus>(`/api/personas/${encodeURIComponent(personaId)}/slack`, {
        method: "DELETE",
        body: JSON.stringify({ deleteRemote }),
      });
      current.notice = "Slack app disconnected.";
    });
  };

  const status = current.status;
  const canAdd =
    !status?.workspaceRequired && (isOrgAdmin || (status?.hasOrgConfigToken && status.publicUrlConfigured));
  if (status?.status === "unconnected" && !status.inactive && !canAdd && !current.notice && !current.error)
    return nothing;

  const bodyTpl = (): TemplateResult => {
    if (current.loading) return html`<div class="hint">Loading…</div>`;
    if (!status)
      return html`<button class="btn small" type="button" @click=${() => void loadPersonaSlack(personaId, redraw)}>
        Reload Slack status
      </button>`;
    if (status?.status === "connected") {
      return html`<div class="persona-slack-connected">
        <div class="hint">
          Connected${status.teamName ? ` to ${status.teamName}` : ""}${status.appId ? ` · App ${status.appId}` : ""}
        </div>
        <div class="actions">
          <button class="btn small" type="button" ?disabled=${current.busy} @click=${() => void disconnect(false)}>
            Disconnect
          </button>
          ${
            status.hasOrgConfigToken && status.appId
              ? html`<button
                  class="btn small"
                  type="button"
                  ?disabled=${current.busy}
                  @click=${() => void disconnect(true)}
                >
                  Disconnect &amp; delete in Slack
                </button>`
              : nothing
          }
        </div>
      </div>`;
    }
    if (status?.status === "pending_install") {
      return html`<div class="persona-slack-pending">
        <div class="hint">App created (${status.appId ?? "pending"}). Finish installing it in Slack:</div>
        <div class="actions">
          ${
            status.oauthAuthorizeUrl
              ? html`<a
                  class="btn primary small"
                  href=${status.oauthAuthorizeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  >Install in Slack</a
                >`
              : nothing
          }
          <button class="btn small" type="button" ?disabled=${current.busy} @click=${() => void disconnect(false)}>
            Cancel
          </button>
        </div>
      </div>`;
    }
    if (status?.inactive && !current.showSetup) {
      let hint = "Ask an org admin to reconnect this Slack app.";
      if (status.workspaceRequired)
        hint = isOrgAdmin
          ? "Connect the organization's Slack workspace first."
          : "Ask an org admin to connect Slack first.";
      else if (isOrgAdmin) hint = "Reconnect this app in your organization's Slack workspace.";
      else if (canAdd) hint = "Create a new app, or ask an org admin to reconnect the existing one.";
      return html`<div class="hint">${hint}</div>
        ${
          isOrgAdmin && !status.workspaceRequired
            ? html`<button class="btn primary small" type="button" ?disabled=${current.busy} @click=${reconnect}>
                Reconnect
              </button>`
            : nothing
        }
        <button class="btn small" type="button" ?disabled=${current.busy} @click=${() => void disconnect(false)}>
          Disconnect
        </button>`;
    }
    if (!current.showSetup) return html`<div class="hint">Give this bot its own Slack bot user and @handle.</div>`;
    if (current.showManual)
      return html`<form class="bot-setup" @submit=${submitManual}>
        <p class="bot-setup-lead">
          Paste the Bot Token and Signing Secret from your app. Need one?
          <a href=${status.manifestCreateUrl} target="_blank" rel="noopener noreferrer">Create it from our manifest</a>.
        </p>
        <label class="bot-setup-field"
          ><span>Bot token</span
          ><input name="botToken" type="password" autocomplete="off" placeholder="xoxb-…" required
        /></label>
        <label class="bot-setup-field"
          ><span>Signing secret</span><input name="signingSecret" type="password" autocomplete="off" required
        /></label>
        <div class="bot-setup-actions">
          <button class="btn primary small" type="submit" ?disabled=${current.busy}>
            ${current.busy ? "Connecting…" : "Connect app"}
          </button>
          <button class="bot-setup-alt" type="button" @click=${() => toggleManual(false)}>Back</button>
        </div>
      </form>`;
    if (!status.publicUrlConfigured)
      return html`<div class="bot-setup">
        <p class="bot-setup-lead">Automatic app creation needs <code>PUBLIC_WEB_URL</code> set on this instance.</p>
        <button class="bot-setup-alt" type="button" @click=${() => toggleManual(true)}>
          Connect an existing Slack app
        </button>
      </div>`;
    return html`<form class="bot-setup" @submit=${submitConfigToken}>
      <ol class="bot-setup-steps">
        <li>
          Open <a href="https://api.slack.com/apps" target="_blank" rel="noopener noreferrer">api.slack.com/apps</a> and
          choose <strong>Generate Token</strong> under App Configuration Tokens.
        </li>
        <li>Paste the refresh token here.</li>
      </ol>
      <div class="bot-setup-row">
        <input
          name="token"
          type="password"
          autocomplete="off"
          aria-label="App configuration refresh token"
          placeholder="xoxe-1-…"
          ?disabled=${current.busy}
        />
        <button class="btn primary small" type="submit" ?disabled=${current.busy}>
          ${current.busy ? "Creating…" : "Create app"}
        </button>
      </div>
      ${
        isOrgAdmin
          ? html`<label class="bot-setup-check">
              <input name="saveOrg" type="checkbox" checked ?disabled=${current.busy} />
              <span>Remember for this workspace so the next bot is one click</span>
            </label>`
          : nothing
      }
      <button class="bot-setup-alt" type="button" @click=${() => toggleManual(true)}>
        Use an existing Slack app instead
      </button>
    </form>`;
  };
  const reconnect = () => {
    current.showSetup = true;
    current.error = "";
    toggleManual(true);
  };
  const toggleManual = (on: boolean) => {
    current.showManual = on;
    redraw();
  };

  return html`<section class="persona-section persona-slack-section">
    <div class="persona-section-head">
      <h3>Slack app</h3>
      ${
        status?.status === "unconnected" && canAdd
          ? html`<button class="btn persona-action" type="button" ?disabled=${current.busy} @click=${onAddClick}>
              ${current.showSetup ? "Cancel" : "Add Slack app"}
            </button>`
          : nothing
      }
    </div>
    ${current.notice ? html`<div class="action-notice" role="status">${current.notice}</div>` : nothing}
    ${current.error ? html`<div class="form-error" role="alert">${current.error}</div>` : nothing} ${bodyTpl()}
  </section>`;
}
