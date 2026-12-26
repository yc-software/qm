import type { Attachment } from "@earendil-works/pi-web-ui";
import { LitElement, html, nothing } from "lit";
import { type CoreAttachment } from "./core-bridge";
import { api, withBase } from "./core-fetch";
import { embeddedComposer } from "./embedded-composer";
import type { MentionRow } from "./emoji-completion";
import { reportHandledError } from "./browser-errors.ts";
import { SLACK_CONNECT_PATH } from "./slack-account";
import { ArrowUpRight } from "lucide";
import { icon } from "./icons";
import { speakerAvatar } from "./speaker-avatars";
import { avatarTpl } from "./ui";
import "./slack-reply.css";
import { toSlackWire } from "./mention-wire";
import { slackDraftKey, type SlackDraft, type SlackPost } from "./slack-outbox";

const FOCUS_REFRESH_MS = 60_000;
const KNOWN_KEY = "qm-slack-reply-known";
type Known = { user: string; connected: boolean; label: string };
type Participant = { name: string; id: string };
const SLACK_USER = /^[UW][A-Z0-9]{6,}$/;
const BROADCASTS = ["here", "channel"];

export const reconnectSlackLink = (message: object) =>
  (message as { reconnectSlack?: boolean }).reconnectSlack
    ? html`<a class="btn compact" href=${withBase(SLACK_CONNECT_PATH)} target="_blank" rel="noopener"
        >Reconnect Slack ${icon(ArrowUpRight, 12)}</a
      >`
    : nothing;

function remembered(user: string): Known | null {
  try {
    const known = JSON.parse(localStorage.getItem(KNOWN_KEY) ?? "null") as Known | null;
    return known?.user === user ? known : null;
  } catch {
    return null;
  }
}
function remember(known: Known): void {
  try {
    localStorage.setItem(KNOWN_KEY, JSON.stringify(known));
  } catch {
    return;
  }
}

export class SlackReply extends LitElement {
  static properties = {
    sessionId: {},
    user: {},
    compact: { attribute: false },
    participants: { attribute: false },
    connected: { state: true },
    linkAvailable: { state: true },
    error: { state: true },
    text: { state: true },
    label: { state: true },
  };
  sessionId = "";
  user = "";
  compact = false;
  participants: Participant[] = [];
  private wires = new Map<string, string>();
  private connected: boolean | null = null;
  private linkAvailable = false;
  private checkedAt = 0;
  private error = "";
  private text = "";
  private label = "";

  protected createRenderRoot(): HTMLElement {
    return this;
  }
  connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener("focus", this.refreshOnFocus);
    this.requestUpdate();
  }
  disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener("focus", this.refreshOnFocus);
  }
  protected willUpdate(changed: Map<string, unknown>): void {
    if (!changed.has("user") || this.connected !== null) return;
    const known = remembered(this.user);
    if (known) {
      this.connected = known.connected;
      this.linkAvailable = !known.connected;
      this.label = known.label;
    }
  }
  protected firstUpdated(): void {
    void this.check(false);
  }
  private refreshOnFocus = (): void => {
    if (Date.now() - this.checkedAt >= FOCUS_REFRESH_MS) void this.check(false);
  };
  private refresh = (): Promise<void> => this.check(true);
  private async check(explicit: boolean): Promise<void> {
    this.checkedAt = Date.now();
    try {
      const response = await this.request("reply-status");
      const result = await response.json();
      if (response.ok) {
        this.connected = result.connected === true;
        this.linkAvailable = true;
        this.label = result.user ?? "yourself";
        this.error = "";
        remember({ user: this.user, connected: this.connected, label: this.label });
      } else if (result.error === "composio_unavailable") {
        this.connected = false;
        this.linkAvailable = false;
        this.error = "Slack linking isn’t configured for your account on this deployment.";
      } else this.unverified(explicit);
    } catch (error) {
      reportHandledError("web:slack_reply_status", error);
      this.unverified(explicit);
    }
  }
  private unverified(explicit: boolean): void {
    if (this.connected === true && !explicit) return;
    this.connected = false;
    this.linkAvailable = true;
    this.error = "";
  }
  private request(action: string, body: object = { sessionId: this.sessionId }): Promise<Response> {
    return fetch(withBase(`/api/composio/slack/${action}`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
  }
  private mentions = async (query: string): Promise<MentionRow[]> => {
    const q = query.toLowerCase();
    const rows = new Map<string, MentionRow & { wire: string }>();
    const add = (label: string, wire: string, key: string, avatar?: string) => {
      if (!label.toLowerCase().includes(q) || rows.has(label)) return;
      const lead = BROADCASTS.includes(label) ? "📣" : avatarTpl({ key, name: label, avatarUrl: avatar });
      rows.set(label, { key, label, lead, wire });
    };
    for (const p of this.participants) if (SLACK_USER.test(p.id)) add(p.name, `<@${p.id}>`, p.id, speakerAvatar(p.id));
    if (q)
      try {
        const found = await api<{ matches?: Array<{ displayName: string; slackId?: string; avatarUrl?: string }> }>(
          `/api/directory/resolve?q=${encodeURIComponent(q)}`,
        );
        for (const m of found.matches ?? [])
          if (m.slackId) add(m.displayName, `<@${m.slackId}>`, m.slackId, m.avatarUrl);
      } catch (error) {
        reportHandledError("web:slack_mention_search", error);
      }
    for (const b of BROADCASTS) add(b, `<!${b}>`, b);
    for (const row of rows.values()) this.wires.set(row.label, row.wire);
    return [...rows.values()];
  };

  private submit =
    () =>
    async (draft: string, options: { attachments?: CoreAttachment[] }, staged: Attachment[]): Promise<void> => {
      const text = toSlackWire(draft, this.wires);
      const reply = {
        sessionId: this.sessionId,
        text,
        clientMessageId: crypto.randomUUID(),
        ...(options.attachments ? { attachments: options.attachments } : {}),
      };
      const post: SlackPost = {
        sessionId: this.sessionId,
        draft: { text: draft, staged },
        text: text || options.attachments?.map((a) => a.name).join(", ") || "",
        speaker: this.label || this.user,
        speakerId: this.user,
        send: () => this.send(reply),
      };
      this.dispatchEvent(new CustomEvent("slack-post", { bubbles: true, detail: post }));
    };

  get editable(): boolean {
    return this.connected === true;
  }

  restore(draft: SlackDraft = { text: "", staged: [] }): void {
    this.querySelector(".embedded-composer")?.dispatchEvent(new CustomEvent("composer-restore", { detail: draft }));
  }

  private async send(reply: object): Promise<string> {
    let message = "The send outcome is unknown. Check Slack before trying again.";
    let reconnectSlack = false;
    try {
      const response = await this.request("reply", reply);
      const result = await response.json();
      if (result.ts) return result.ts;
      if (result.connected === false) {
        this.connected = false;
        this.linkAvailable = true;
        remember({ user: this.user, connected: false, label: this.label });
      }
      message = result.message ?? "Could not send your Slack message.";
      reconnectSlack = result.reconnect === true;
    } catch (error) {
      reportHandledError("web:slack_reply_send", error);
    }
    throw Object.assign(new Error(message), { reconnectSlack });
  }

  protected render() {
    if (this.connected === true)
      return html`<div class="slack-reply-box">
        ${embeddedComposer(
          slackDraftKey(this.sessionId),
          {
            prepareSubmit: this.submit,
            runtimeAccount: "company",
            placeholder: "Reply…",
            slack: { label: this.label || "yourself", mentions: this.mentions },
          },
          this.compact,
        )}
        ${this.error ? html`<div class="composer-error" role="alert">${this.error}</div>` : nothing}
      </div>`;
    return html`<div class="slack-reply-box">
      ${
        this.linkAvailable || this.connected === null
          ? html`<qm-slack-account
              .user=${this.user}
              .reply=${true}
              .pending=${this.connected === null}
              @slack-linked=${this.refresh}
            ></qm-slack-account>`
          : nothing
      }
      ${
        this.error && !this.linkAvailable
          ? html`<p class="slack-account-error" role="alert">
              ${this.error} <button class="btn" @click=${this.refresh}>Check connection</button>
            </p>`
          : nothing
      }
    </div>`;
  }
}
if (!customElements.get("qm-slack-reply")) customElements.define("qm-slack-reply", SlackReply);
