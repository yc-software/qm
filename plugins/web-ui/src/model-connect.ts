import { LitElement, html, nothing, type TemplateResult } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { ArrowUpRight, Building2, Check } from "lucide";
import "./model-connect.css";
import { api, ApiError } from "./core-fetch";
import { reportHandledError } from "./browser-errors";
import { errMessage } from "../../chassis/src/errors";
import { burstConfetti } from "./effort-confetti";
import { icon, modelMark } from "./icons";
import { appState, can } from "./shell-state";
import { sheenLabel } from "./ui";

type Provider = "anthropic" | "openai";
type Source = "company" | Provider;

interface Status {
  account: Source | "personal";
  individualModelAuth: boolean;
  required: boolean;
  connections: { provider: Provider; kind: "apikey" | "oauth" }[];
  shared: Provider[];
}

interface DevicePrompt {
  deviceAuthId: string;
  userCode: string;
  verificationUrl: string;
  intervalMs: number;
  expiresAt: number;
}

type Flow =
  | { kind: "starting" }
  | { kind: "claude"; authorizeUrl: string; verifier: string; opened: boolean }
  | { kind: "chatgpt"; device: DevicePrompt; opened: boolean }
  | { kind: "apikey" };

interface ProviderMeta {
  id: Provider;
  name: string;
  app: string;
  plan: string;
  keyPrefix: string;
  keyConsole: string;
}

const PROVIDERS: ProviderMeta[] = [
  {
    id: "anthropic",
    name: "Claude",
    app: "Claude",
    plan: "Claude Pro or Max",
    keyPrefix: "sk-ant-",
    keyConsole: "platform.claude.com",
  },
  {
    id: "openai",
    name: "ChatGPT / Codex",
    app: "ChatGPT",
    plan: "ChatGPT Plus or Pro",
    keyPrefix: "sk-",
    keyConsole: "platform.openai.com",
  },
];

export const MODEL_BUDGET_SPENT = "This workspace has used up its included model budget";

const SIGN_IN_FAILED = "Sign-in didn't complete. The code may have expired, so try again.";

const API_ERROR_COPY: Record<string, string> = {
  invalid_api_key: "That API key was rejected. Check it and try again.",
  oauth_start_failed: SIGN_IN_FAILED,
  oauth_poll_failed: SIGN_IN_FAILED,
  oauth_complete_failed: SIGN_IN_FAILED,
};

function friendly(e: unknown): string {
  const code = e instanceof ApiError ? (e.body as { error?: unknown } | null)?.error : undefined;
  const copy = typeof code === "string" ? API_ERROR_COPY[code] : undefined;
  if (!copy) return errMessage(e);
  if ((e as ApiError).status >= 500) reportHandledError("model-connect", e);
  return copy;
}

function connected(status: Status): boolean {
  return status.connections.some((c) => status.account === "personal" || status.account === c.provider);
}

function accountBody(id: Source): { account: "company" } | { account: "personal"; provider: Provider } {
  return id === "company" ? { account: "company" } : { account: "personal", provider: id };
}

class ModelConnect extends LitElement {
  static properties = {
    gate: { type: Boolean },
    card: { type: Boolean },
    status: { state: true },
    loadError: { state: true },
    error: { state: true },
    errorAt: { state: true },
    open: { state: true },
    flow: { state: true },
    draft: { state: true },
    working: { state: true },
    target: { state: true },
    armed: { state: true },
    fresh: { state: true },
    copied: { state: true },
    entering: { state: true },
    shareWithTeam: { state: true },
  };
  gate = false;
  card = false;
  private status: Status | null = null;
  private loadError = "";
  private error = "";
  private errorAt: Source | null = null;
  private open: Provider | null = null;
  private flow: Flow | null = null;
  private draft = "";
  private working: "switch" | "connect" | "disconnect" | "share" | null = null;
  private target: Source | null = null;
  private armed: Provider | null = null;
  private fresh: Provider | null = null;
  private copied = false;
  private entering = false;
  private shareWithTeam = true;
  private epoch = 0;
  private pollingEpoch = 0;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private controller = new AbortController();

  protected createRenderRoot(): HTMLElement {
    return this;
  }

  connectedCallback(): void {
    super.connectedCallback();
    this.controller = new AbortController();
    this.working = null;
    this.target = null;
    document.addEventListener("visibilitychange", this.pollOnReturn);
    void this.load();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    document.removeEventListener("visibilitychange", this.pollOnReturn);
    this.draft = "";
    if (!this.working) this.close();
    this.controller.abort();
  }

  private pollOnReturn = (): void => {
    if (!document.hidden) void this.poll();
  };

  private begin(): () => boolean {
    const epoch = ++this.epoch;
    return () => epoch === this.epoch;
  }

  private call<T>(path: string, body?: unknown): Promise<T> {
    if (body === undefined) return api<T>(`/api/user-model-auth/${path}`, { signal: this.controller.signal });
    return api<T>(`/api/user-model-auth/${path}`, { method: "POST", body: JSON.stringify(body) });
  }

  private apply(status: Status): void {
    this.status = status;
    if (!appState.me) return;
    appState.me.individualModelAuth = status.individualModelAuth;
    appState.me.modelAuthConnected = connected(status);
  }

  private commit(status: Status): void {
    this.apply(status);
    window.dispatchEvent(new CustomEvent("model-account-changed"));
  }

  private fail(at: Source, message: string): void {
    this.error = message;
    this.errorAt = at;
  }

  private close(): void {
    clearTimeout(this.pollTimer);
    this.epoch++;
    this.open = null;
    this.flow = null;
    this.draft = "";
    this.error = "";
    this.armed = null;
    this.fresh = null;
    this.copied = false;
  }

  private async load(): Promise<void> {
    const live = this.begin();
    this.loadError = "";
    try {
      const status = await this.call<Status>("status");
      if (live()) this.apply(status);
    } catch (e) {
      if (!live()) return;
      this.status = null;
      this.loadError = friendly(e);
    }
  }

  private canShare(): boolean {
    return can("admin") || can("owner");
  }

  private sharesOnConnect(): boolean {
    return this.card && this.shareWithTeam && this.canShare();
  }

  private isShared(id: Source): boolean {
    return id !== "company" && !!this.status?.shared.includes(id);
  }

  private async share(id: Provider): Promise<Status> {
    await api(`/api/admin/model-providers/${id}`, { method: "PUT", body: JSON.stringify({ share: true }) });
    return this.call<Status>("status");
  }

  private async setShared(id: Provider, on: boolean): Promise<void> {
    if (this.working) return;
    this.close();
    const live = this.begin();
    this.working = "share";
    this.target = id;
    try {
      const status = on ? await this.share(id) : await this.call<Status>("unshare", { provider: id });
      if (live()) this.commit(status);
    } catch (e) {
      if (live()) this.fail(id, friendly(e));
    }
    if (!live()) return;
    this.working = null;
    this.target = null;
  }

  private kindOf(id: Source): "apikey" | "oauth" | undefined {
    return this.status?.connections.find((c) => c.provider === id)?.kind;
  }

  private isActive(id: Source): boolean {
    if (this.working === "switch") return this.target === id;
    const account = this.status?.account;
    if (id === "company") return account === "company";
    if (this.card && this.isShared(id)) return true;
    return !!this.kindOf(id) && (account === id || account === "personal");
  }

  private pick(id: Source): void {
    if (this.working || this.entering) return;
    if (id !== "company" && !this.kindOf(id)) {
      if (this.open === id) this.close();
      else void this.connectWith(id, "subscription");
      return;
    }
    if (id !== "company" && this.sharesOnConnect()) {
      if (this.kindOf(id) === "oauth") void this.activate(id);
      else void this.connectWith(id, "apikey");
    } else if (this.status?.account !== id) void this.use(id);
    else if (this.gate || this.card) void this.settle(id);
  }

  private async use(id: Source): Promise<void> {
    this.close();
    const live = this.begin();
    this.working = "switch";
    this.target = id;
    try {
      const status = await this.call<Status>("account", accountBody(id));
      if (!live()) return;
      this.commit(status);
      await this.settle(id);
    } catch (e) {
      if (live()) this.fail(id, friendly(e));
    }
    if (!live()) return;
    this.working = null;
    this.target = null;
  }

  private async settle(id: Source): Promise<void> {
    await this.updateComplete;
    const row = this.querySelector<HTMLElement>(`[data-source="${id}"]`);
    const glyph = row?.querySelector<HTMLElement>(".mc-glyph");
    if (glyph && this.fresh === id) burstConfetti(glyph);
    if (!(this.gate || this.card) || !this.status || (this.status.individualModelAuth && !connected(this.status)))
      return;
    this.entering = this.gate;
    await Promise.allSettled((row?.getAnimations?.({ subtree: true }) ?? []).map((animation) => animation.finished));
    this.dispatchEvent(new CustomEvent("model-connect-ready"));
  }

  private async connectWith(id: Provider, method: "subscription" | "apikey"): Promise<void> {
    this.close();
    const live = this.begin();
    this.open = id;
    if (method === "apikey") {
      this.flow = { kind: "apikey" };
      await this.updateComplete;
      this.querySelector<HTMLInputElement>(".mc-field input")?.focus();
      return;
    }
    this.flow = { kind: "starting" };
    try {
      if (id === "anthropic") {
        const start = await this.call<{ authorizeUrl: string; verifier: string }>("claude/start", {});
        if (live()) this.flow = { kind: "claude", ...start, opened: false };
        return;
      }
      const device = await this.call<DevicePrompt>("chatgpt/start", {});
      if (!live()) return;
      this.flow = { kind: "chatgpt", device, opened: false };
      this.schedulePoll(device);
    } catch (e) {
      if (!live()) return;
      this.flow = null;
      this.fail(id, friendly(e));
    }
  }

  private schedulePoll(device: DevicePrompt): void {
    clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => void this.poll(), Math.max(1000, device.intervalMs || 5000));
  }

  private async poll(): Promise<void> {
    const flow = this.flow;
    const epoch = this.epoch;
    if (flow?.kind !== "chatgpt" || this.working || this.pollingEpoch === epoch) return;
    const { device } = flow;
    if (Date.now() > device.expiresAt) {
      this.flow = null;
      this.fail("openai", "That code expired.");
      return;
    }
    this.pollingEpoch = epoch;
    const live = () => epoch === this.epoch;
    try {
      const result = await this.call<{ status: string }>("chatgpt/poll", {
        deviceAuthId: device.deviceAuthId,
        userCode: device.userCode,
      });
      if (!live()) return;
      this.pollingEpoch = 0;
      if (result.status === "connected") await this.activate("openai");
      else this.schedulePoll(device);
    } catch (e) {
      if (!live()) return;
      this.pollingEpoch = 0;
      this.flow = null;
      this.fail("openai", friendly(e));
    }
  }

  private async submit(): Promise<void> {
    const id = this.open;
    const flow = this.flow;
    const value = this.draft.trim();
    if (!id || !value || this.working || (flow?.kind !== "claude" && flow?.kind !== "apikey")) return;
    const live = this.begin();
    this.working = "connect";
    this.error = "";
    try {
      if (flow.kind === "apikey" && this.sharesOnConnect()) {
        await api(`/api/admin/model-providers/${id}`, { method: "PUT", body: JSON.stringify({ apiKey: value }) });
        const status = await this.call<Status>("status");
        if (!live()) return;
        await this.connected(id, status);
        this.working = null;
        return;
      }
      if (flow.kind === "claude") await this.call("claude/complete", { code: value, verifier: flow.verifier });
      else await this.call("api-key", { provider: id, apiKey: value });
      if (live()) await this.activate(id);
    } catch (e) {
      if (!live()) return;
      this.working = null;
      this.fail(id, friendly(e));
      await this.updateComplete;
      this.querySelector<HTMLInputElement>(".mc-field input")?.focus();
    }
  }

  private async activate(id: Provider): Promise<void> {
    clearTimeout(this.pollTimer);
    const live = this.begin();
    this.working = "connect";
    let status: Status | null = null;
    let failure = "";
    try {
      status = this.sharesOnConnect() ? await this.share(id) : await this.call<Status>("account", accountBody(id));
    } catch (e) {
      failure = friendly(e);
    }
    if (!live()) return;
    if (status) await this.connected(id, status);
    else {
      this.close();
      this.fail(id, failure);
      void this.load();
    }
    this.working = null;
  }

  private async connected(id: Provider, status: Status): Promise<void> {
    this.close();
    this.fresh = id;
    this.commit(status);
    await this.settle(id);
  }

  private async disconnect(id: Provider): Promise<void> {
    if (this.working) return;
    if (this.armed !== id) {
      this.armed = id;
      return;
    }
    this.close();
    const live = this.begin();
    this.working = "disconnect";
    this.target = id;
    try {
      const status = await this.call<Status>("disconnect", { provider: id });
      if (live()) this.commit(status);
    } catch (e) {
      if (live()) this.fail(id, friendly(e));
    }
    if (!live()) return;
    this.working = null;
    this.target = null;
  }

  private async copy(code: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(code);
      this.copied = true;
    } catch (e) {
      reportHandledError("model-connect.copy", e);
      this.fail("openai", "Couldn't copy the code. Type it into ChatGPT instead.");
    }
  }

  private async markOpened(): Promise<void> {
    const flow = this.flow;
    if (flow?.kind !== "claude" && flow?.kind !== "chatgpt") return;
    this.flow = { ...flow, opened: true };
    await this.updateComplete;
    this.querySelector<HTMLInputElement>(".mc-field input")?.focus();
  }

  private field(o: { placeholder: string; secret: boolean; locked?: boolean; complete: (text: string) => boolean }) {
    const busy = this.working === "connect";
    return html`<div class="mc-field">
      <input
        id="mc-input"
        type=${o.secret ? "password" : "text"}
        aria-invalid=${this.error ? "true" : nothing}
        placeholder=${o.placeholder}
        autocomplete="off"
        spellcheck="false"
        .value=${this.draft}
        ?disabled=${o.locked === true}
        ?readonly=${busy}
        @input=${(e: Event) => {
          this.draft = (e.target as HTMLInputElement).value;
          this.error = "";
        }}
        @paste=${(e: ClipboardEvent) => {
          const text = e.clipboardData?.getData("text").trim() ?? "";
          if (this.working || !o.complete(text)) return;
          e.preventDefault();
          this.draft = text;
          void this.submit();
        }}
        @keydown=${(e: KeyboardEvent) => {
          if (e.key === "Enter") void this.submit();
        }}
      />
      <button
        class="btn primary"
        type="button"
        ?disabled=${busy || o.locked === true || !this.draft.trim()}
        @click=${() => void this.submit()}
      >
        ${busy ? "Connecting…" : "Connect"}
      </button>
    </div>`;
  }

  private claudeSteps(flow: Extract<Flow, { kind: "claude" }> | null): TemplateResult {
    return html`<label class="mc-step" for="mc-input"
        >Approve access in Claude, then paste the code it gives you.</label
      >
      <a
        class="btn ${flow?.opened || this.draft ? "" : "primary"}"
        href=${flow?.authorizeUrl ?? nothing}
        aria-disabled=${flow ? nothing : "true"}
        target="_blank"
        rel="noopener"
        @click=${() => void this.markOpened()}
        >Open Claude ${icon(ArrowUpRight, 14)}</a
      >
      ${this.field({
        placeholder: "Paste the code",
        secret: false,
        locked: !flow,
        complete: (text) => text.includes("#") && !text.includes(" "),
      })}`;
  }

  private chatgptSteps(flow: Extract<Flow, { kind: "chatgpt" }> | null): TemplateResult {
    const code = flow?.device.userCode ?? "    -     ";
    return html`<p class="mc-step">${sheenLabel("Enter this one-time code in ChatGPT to approve access.", !flow)}</p>
      <button
        class="mc-code ${this.copied ? "copied" : ""} ${flow ? "" : "pending"}"
        type="button"
        aria-label=${flow ? `Copy code ${code}` : "Getting your code"}
        ?disabled=${!flow}
        @click=${() => void this.copy(code)}
      >
        ${keyed(
          code,
          html`<span class="mc-code-chars" aria-hidden="true"
            >${[...code].map(
              (char, index) =>
                html`<span class=${char === "-" ? "mc-code-dash" : "mc-code-char"} style=${`--i:${index}`}
                  >${char}</span
                >`,
            )}</span
          >`,
        )}
        ${this.copied ? html`<span class="mc-code-hint">${icon(Check, 12)} Copied</span>` : nothing}
      </button>
      <a
        class="btn ${flow?.opened ? "" : "primary"}"
        href=${flow?.device.verificationUrl ?? nothing}
        aria-disabled=${flow ? nothing : "true"}
        target="_blank"
        rel="noopener"
        @click=${() => {
          if (!flow) return;
          void this.copy(code);
          void this.markOpened();
        }}
        >Copy code and open ChatGPT ${icon(ArrowUpRight, 14)}</a
      >
      ${
        flow?.opened
          ? html`<p class="mc-step" role="status">${sheenLabel("Waiting for your approval in ChatGPT", true)}</p>`
          : nothing
      }`;
  }

  private panel(p: ProviderMeta, error: unknown): TemplateResult {
    const flow = this.flow;
    const viaKey = flow?.kind === "apikey";
    let body: TemplateResult;
    if (!flow)
      body = html`<button class="btn" type="button" @click=${() => void this.connectWith(p.id, "subscription")}>
        Try again
      </button>`;
    else if (flow.kind === "apikey")
      body = html`<label class="mc-step" for="mc-input"
          >Paste an API key from
          <a href=${`https://${p.keyConsole}`} target="_blank" rel="noopener">${p.keyConsole}</a>. Usage is billed to
          the key.</label
        >
        ${this.field({
          placeholder: `${p.keyPrefix}…`,
          secret: true,
          complete: (text) =>
            text.startsWith(p.keyPrefix) &&
            !text.includes(" ") &&
            !PROVIDERS.some((o) => o.keyPrefix.length > p.keyPrefix.length && text.startsWith(o.keyPrefix)),
        })}`;
    else if (p.id === "anthropic") body = this.claudeSteps(flow.kind === "claude" ? flow : null);
    else body = this.chatgptSteps(flow.kind === "chatgpt" ? flow : null);
    return html`<div class="mc-panel">
      ${body} ${error}
      <button
        class="settings-theme-link mc-alt"
        type="button"
        ?disabled=${this.working !== null}
        @click=${() => void this.connectWith(p.id, viaKey ? "subscription" : "apikey")}
      >
        ${viaKey ? `Sign in with ${p.app} instead` : "Use an API key instead"}
      </button>
    </div>`;
  }

  private source(id: Source): TemplateResult {
    const provider = PROVIDERS.find((p) => p.id === id);
    const kind = this.kindOf(id);
    const selectable = !provider || !!kind;
    const active = this.isActive(id);
    const open = this.open === id;
    const armed = this.armed === id;
    const orgName = appState.me?.companyName?.trim() || "your organization";
    let detail = `Provided by ${orgName}`;
    if (kind === "oauth") detail = "Connected to your subscription";
    else if (kind === "apikey") detail = "Connected with your API key";
    else if (provider) detail = `${provider.plan}, or an API key`;
    const shared = this.isShared(id);
    if (kind && shared) detail += ", shared with your team";
    const shareAction =
      provider && kind === "oauth" && !this.card && !this.gate && (shared || this.canShare())
        ? html`<button
            class="kc-text-action mc-share-action"
            type="button"
            ?disabled=${this.working !== null}
            @click=${() => void this.setShared(provider.id, !shared)}
          >
            ${shared ? "Stop sharing" : "Share with team"}
          </button>`
        : nothing;
    const leaving = this.working === "disconnect" && this.target === id;
    const error =
      this.error && this.errorAt === id ? html`<p class="mc-error" role="alert">${this.error}</p>` : nothing;
    return html`<div
      class="mc-source ${active ? "active" : ""} ${open ? "open" : ""} ${this.fresh === id ? "fresh" : ""} ${leaving ? "leaving" : ""}"
      data-source=${id}
    >
      <div
        class="mc-row"
        @mouseleave=${() => {
          this.armed = null;
        }}
      >
        <span class="connector-logo mc-glyph" aria-hidden="true"
          >${provider ? modelMark(id, 16) : icon(Building2, 16)}</span
        >
        <button
          class="mc-pick"
          type="button"
          role=${selectable ? "radio" : nothing}
          aria-label=${selectable ? nothing : `Connect ${provider.name}`}
          aria-checked=${selectable ? String(active) : nothing}
          aria-expanded=${selectable ? nothing : String(open)}
          ?disabled=${this.working !== null}
          @click=${() => this.pick(id)}
        >
          <span class="mc-name">${provider?.name ?? "Company access"}</span>
          <span class="mc-detail">${detail}</span>
        </button>
        ${shareAction}
        ${
          provider && kind
            ? html`<button
                class="kc-text-action danger mc-disconnect ${armed ? "armed" : ""}"
                type="button"
                ?disabled=${this.working !== null}
                @blur=${() => {
                  this.armed = null;
                }}
                @click=${(e: MouseEvent) => {
                  if (e.detail <= 1) void this.disconnect(provider.id);
                }}
              >
                ${armed ? "Yes, disconnect" : "Disconnect"}
              </button>`
            : nothing
        }
        ${
          selectable
            ? html`<span class="mc-radio ${active ? "on" : ""}" aria-hidden="true"
                >${active ? icon(Check, 12) : nothing}</span
              >`
            : html`<span class="btn ${open ? "" : "primary"} mc-action" aria-hidden="true"
                >${open ? "Cancel" : "Connect"}</span
              >`
        }
      </div>
      ${open && provider ? this.panel(provider, error) : error}
    </div>`;
  }

  private head(): TemplateResult {
    const status = this.status;
    if (this.card) {
      const help = appState.me?.supportSlackUrl;
      const share = this.canShare()
        ? html`<label class="mc-share">
            <input
              type="checkbox"
              .checked=${this.shareWithTeam}
              ?disabled=${this.working !== null}
              @change=${(e: Event) => {
                this.shareWithTeam = (e.target as HTMLInputElement).checked;
              }}
            />
            <span
              >Share with my team
              <span class="hint"
                >Everyone here and scheduled tasks will run on the account or API key you connect.</span
              ></span
            >
          </label>`
        : nothing;
      return html`<div class="mc-head">
        <div class="settings-row-title" id="mc-title">${MODEL_BUDGET_SPENT}</div>
        <div class="settings-row-note">
          Connect your own account or API key to keep going.
          ${help ? html`Need help? <a href=${help} target="_blank" rel="noopener">Message us on Slack</a>.` : nothing}
        </div>
        ${share}
      </div>`;
    }
    if (this.gate) {
      let copy: unknown = "Chats here run on your own Claude or ChatGPT account. Choose one to get started.";
      if (this.entering) copy = sheenLabel("All set. Opening your chats", true);
      else if (status?.required === false)
        copy = "The account your chats were using is no longer connected. Choose another way to run them.";
      return html`<h1 id="mc-title">Connect your AI account</h1>
        <p class="signin-body">${copy}</p>`;
    }
    let note: unknown =
      "Choose what your chats run on, on the web and in Slack. Background tasks keep using company access.";
    if (status?.individualModelAuth && !connected(status) && !this.working)
      note = html`<span class="mc-warning">No account is connected, so chats can't run. Connect one below.</span>`;
    else if (status?.account === "personal" && status.connections.length > 1)
      note = "Both of your accounts are in use, each for its own models. Choose one to use only that account.";
    return html`<div class="mc-head">
      <div class="settings-row-title" id="mc-title">AI access</div>
      <div class="settings-row-note">
        ${note} ${status?.required ? "Your organization requires a personal account." : nothing}
      </div>
    </div>`;
  }

  private list(): TemplateResult {
    if (this.loadError)
      return html`<div class="mc-load-error" role="alert">
        <span>${this.loadError}</span>
        <button class="btn" type="button" @click=${() => void this.load()}>Retry</button>
      </div>`;
    if (!this.status)
      return html`<div class="mc-list" aria-busy="true">
        ${(this.card ? PROVIDERS : [0, ...PROVIDERS]).map(() => html`<div class="mc-skeleton"><span class="bone"></span><span class="bone"></span><span class="bone"></span></div>`)}
      </div>`;
    return html`<div class="mc-list ${this.working ? "busy" : ""}" role="radiogroup" aria-labelledby="mc-title">
      ${this.status.required || this.card ? nothing : this.source("company")} ${PROVIDERS.map((p) => this.source(p.id))}
    </div>`;
  }

  protected render(): TemplateResult {
    return html`<section
      class="mc ${this.gate ? "mc-gate" : ""}"
      aria-labelledby="mc-title"
      @keydown=${(e: KeyboardEvent) => {
        if (e.key !== "Escape" || !this.open || this.working) return;
        const row = this.querySelector<HTMLElement>(`[data-source="${this.open}"] .mc-pick`);
        this.close();
        row?.focus();
      }}
    >
      ${this.head()} ${this.list()}
    </section>`;
  }
}

if (!customElements.get("qm-model-connect")) customElements.define("qm-model-connect", ModelConnect);
