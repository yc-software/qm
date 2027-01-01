import { openDesktopBrowser } from "../../chassis/src/desktop-browser";
import { LitElement, html, nothing } from "lit";
import { ArrowUpRight, Check, Link2, UserRound } from "lucide";
import { slackMark } from "./slack-mark";
import { icon } from "./icons";
import "./slack-account.css";
import { withBase } from "./core-fetch";
import { errMessage } from "../../chassis/src/errors";
import { reportHandledError } from "./browser-errors";
import { returnToHost } from "./host-return";
import { impersonating } from "./shell-state";

interface SlackAttempt {
  user: string;
  state: string;
  ticket: string;
  expiresAt: number;
}

let returnUrl: URL | null = null;

const LINK_ERRORS: Record<string, string> = {
  not_user: "Connect your personal Slack account, not a bot account.",
  wrong_workspace: "Connect the Slack workspace where your company uses QM.",
  workspace_unavailable:
    "Slack access is authorized. Ask an administrator to finish installing the company bot, then check the connection again.",
  member_unavailable:
    "QM could not find your company Slack membership. Message the bot and try again, or ask your administrator for help.",
  inactive_account: "An account is inactive. Ask your administrator for help.",
  established_account:
    "Your Slack identity already has connected services. Ask your administrator to combine these accounts so those connections are preserved.",
  already_linked: "This Slack identity is connected to another QM account. Ask your administrator for help.",
  link_unavailable: "QM could not check your Slack account just now. Try again in a moment.",
  slack_link_failed: "These accounts need an administrator's help to connect. Your existing data has not been moved.",
};

export function captureSlackReturn(url: string): void {
  const parsed = new URL(url);
  returnUrl = parsed.searchParams.has("slackReturn") || parsed.searchParams.has("slackLink") ? parsed : null;
}

export const SLACK_CONNECT_PATH = "/settings/connections?connect=slack";

export class SlackAccount extends LitElement {
  static properties = {
    user: {},
    reply: { type: Boolean },
    busy: { state: true },
    error: { state: true },
    connected: { state: true },
    label: { state: true },
    checked: { state: true },
    pending: { type: Boolean },
  };
  user = "";
  reply = false;
  pending = false;
  private checked = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private busy = false;
  private error = "";
  private connected = false;
  private label = "";
  private nativeOAuth = false;
  private attempt: SlackAttempt | null = null;

  protected createRenderRoot(): HTMLElement {
    return this;
  }

  connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener("focus", this.refreshStatus);
    document.addEventListener("visibilitychange", this.refreshStatus);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    clearTimeout(this.retry);
    window.removeEventListener("focus", this.refreshStatus);
    document.removeEventListener("visibilitychange", this.refreshStatus);
  }

  private refreshStatus = (): void => {
    if (!document.hidden) void this.status();
  };

  protected firstUpdated(): void {
    const url = returnUrl ?? new URL(location.href);
    returnUrl = null;
    if (impersonating()) return void this.status();
    const state = url.searchParams.get("slackReturn");
    try {
      const saved = JSON.parse(sessionStorage.getItem("qm-slack-account") ?? "null") as SlackAttempt | null;
      if (saved?.user === this.user && saved.expiresAt > Date.now()) this.attempt = saved;
    } catch {
      this.attempt = null;
    }
    this.checked = Boolean(state) || url.searchParams.get("connect") === "slack";
    const refused = url.searchParams.get("slackLink");
    if (refused) {
      url.searchParams.delete("slackLink");
      history.replaceState(history.state, "", url);
      this.error = `Slack authorized, but your QM account was not linked. ${LINK_ERRORS[refused] ?? "Try again."}`;
    }
    if (state) {
      const cancelled = url.searchParams.has("error");
      for (const key of ["slackReturn", "status", "error", "connectedAccountId"]) url.searchParams.delete(key);
      history.replaceState(history.state, "", url);
      if (!this.attempt || this.attempt.state !== state) {
        this.error =
          "This connection expired or was started in another QM account. Sign in to the account you want to connect and try again.";
        return;
      }
      if (cancelled) {
        this.clearAttempt();
        this.error = "Slack authorization was cancelled. Your QM account has not been linked.";
        return;
      }
      void this.complete();
    } else if (url.searchParams.get("connect") === "slack") {
      url.searchParams.delete("connect");
      history.replaceState(history.state, "", url);
      void this.connect();
    } else void this.status().then(() => this.returnLinked());
  }

  private returnLinked(): boolean {
    return this.connected && returnToHost("slack-account");
  }

  private clearAttempt(): void {
    this.attempt = null;
    sessionStorage.removeItem("qm-slack-account");
  }

  private async status(): Promise<void> {
    try {
      const response = await fetch(withBase("/api/composio/slack"), {
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error("Slack status unavailable");
      const result = await response.json();
      this.nativeOAuth = result.nativeOAuth === true;
      this.connected = result.connected === true;
      this.label = [result.user, result.workspace].filter(Boolean).join(" · ");
      this.checked = true;
    } catch (error) {
      reportHandledError("slack_account_status", error);
      if (this.isConnected && !this.checked) this.retry = setTimeout(this.refreshStatus, 3000);
    }
  }

  private async connect(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    try {
      if (await openDesktopBrowser(withBase(SLACK_CONNECT_PATH))) return;
      await this.status();
      if (this.returnLinked()) return;
      if (this.nativeOAuth) {
        const response = await fetch(withBase("/api/connectors/slack/start"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ returnTo: `${location.pathname}${location.search}` }),
          signal: AbortSignal.timeout(30_000),
        });
        const result = await response.json();
        if (!response.ok) throw Error(result.message ?? "Could not start Slack authorization.");
        const url = new URL(result.authorizeUrl);
        if (
          url.origin !== "https://slack.com" ||
          url.pathname !== "/oauth/v2/authorize" ||
          url.username ||
          url.password
        )
          throw Error("Could not verify the Slack authorization link.");
        location.assign(url.href);
        return;
      }
      const state = crypto.randomUUID();
      const response = await fetch(withBase("/api/composio/slack/authorize"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state, returnTo: `${location.pathname}${location.search}` }),
        signal: AbortSignal.timeout(30_000),
      });
      const result = await response.json();
      if (!response.ok) throw Error(result.message ?? "Could not start Slack authorization. Please try again.");
      const url = new URL(result.url);
      if (
        url.protocol !== "https:" ||
        !["connect.composio.dev", "app.composio.dev"].includes(url.hostname) ||
        url.username ||
        url.password ||
        typeof result.ticket !== "string"
      )
        throw Error("Could not verify the Slack authorization link.");
      this.attempt = { user: this.user, state, ticket: result.ticket, expiresAt: Date.now() + 20 * 60_000 };
      sessionStorage.setItem("qm-slack-account", JSON.stringify(this.attempt));
      location.assign(url.href);
    } catch (error) {
      this.error = errMessage(error, "Could not connect Slack.");
    } finally {
      this.busy = false;
    }
  }

  private async complete(): Promise<void> {
    if (this.busy || !this.attempt) return;
    this.busy = true;
    this.error = "";
    try {
      const response = await fetch(withBase("/api/composio/slack/complete"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket: this.attempt.ticket }),
        signal: AbortSignal.timeout(45_000),
      });
      const result = await response.json();
      if (!response.ok)
        throw Error(result.message ?? LINK_ERRORS[result.error] ?? "Could not verify your Slack account. Try again.");
      this.connected = true;
      this.label = [result.user, result.workspace].filter(Boolean).join(" · ");
      this.clearAttempt();
      this.dispatchEvent(new CustomEvent("slack-linked", { bubbles: true }));
      this.returnLinked();
    } catch (error) {
      this.error = errMessage(error, "Could not verify your Slack account.");
    } finally {
      this.busy = false;
    }
  }

  protected render() {
    const waiting = this.pending || !this.checked;
    const viewOnly = impersonating();
    let shown = this.label;
    if (!this.connected) shown = this.checked ? "Not connected" : "Checking…";
    const [title, detail] = this.reply
      ? [
          "Connect your Slack account to reply",
          "QM is in your Slack workspace, but your own account isn’t linked yet. Link it to send replies here as yourself.",
        ]
      : ["Link your Slack account", "Let QM search Slack and take action on your behalf."];
    return html`<section class="slack-account" aria-label="Your Slack account">
      ${
        (this.connected && !this.reply) || viewOnly
          ? html`<ul class="connection-connected" role="status" aria-label="Your Slack account">
              <li>
                <span class="connector-logo">${slackMark(20)}</span>
                <span class="connection-connected-name"
                  ><strong>Slack</strong>${shown ? html`<small>${shown}</small>` : nothing}</span
                >
                ${this.connected ? html`<span class="connection-connected-state">${icon(Check, 13)}Connected</span>` : nothing}
              </li>
            </ul>`
          : html`<button
              class=${waiting ? "welcome-slack pending" : "welcome-slack"}
              type="button"
              aria-busy=${waiting ? "true" : "false"}
              ?disabled=${this.busy || waiting}
              @click=${() => void this.connect()}
            >
              <div class="slack-link-icon" aria-hidden="true">
                <span class="slack-link-person">${icon(UserRound, 17)}</span>
                <span class="slack-link-service">${slackMark(18)}</span>
                <span class="slack-link-chain">${icon(Link2, 13)}</span>
              </div>
              <span><strong>${this.busy ? "Linking Slack…" : title}</strong><small>${detail}</small></span>
              ${icon(ArrowUpRight, 16)}
            </button>`
      }
      ${this.error ? html`<p class="slack-account-error" role="alert">${this.error}</p>` : nothing}
    </section>`;
  }
}

if (!customElements.get("qm-slack-account")) customElements.define("qm-slack-account", SlackAccount);
