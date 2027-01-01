import { reportHandledError } from "./browser-errors";
import { openDesktopBrowser } from "../../chassis/src/desktop-browser";
import {
  isConnectionReturn,
  takeConnectionReturn,
  completeConnectionReturn,
  saveConnectionAttempt,
  clearConnectionAttempt,
  type ConnectionAttempt,
  ACCOUNT_ID,
} from "./connection-return";
import { LitElement, html, nothing, type PropertyValues, type TemplateResult } from "lit";
import { Check, TriangleAlert } from "lucide";
import { icon } from "./icons";
import { mountConnectionPicker, type ConnectionService, type PickerState } from "./connection-picker";
import { connectorLogo } from "./connector-logo";
import { connectionActions, connectionCard, type ConnectionOutcome } from "./connection-card";
import { suggestedActivities } from "./suggested-activities";
import { welcomeActivities } from "./welcome-ideas";
import { errMessage } from "../../chassis/src/errors.ts";
import { captureConnection, captureWelcomeIdea } from "./product-analytics";

interface ConnectedAccount {
  id: string;
  toolkit: string;
  displayName?: string;
  missingScopes?: string[];
}
import { impersonating, type Me } from "./shell-state";
import { returnToHost } from "./host-return";
import type { ActivitySeeds } from "../../chassis/src/suggested-activities.ts";
import "./onboarding-welcome.css";
import "./onboarding-slack";
import "./slack-account";
import "./welcome-about";
import { firstName } from "./welcome-about-scenes";
import { brandName } from "./ui";

async function fetchPages<T>(
  url: (cursor: string) => string,
  signal: AbortSignal,
  failed: string,
  stuck: string,
  onPage?: (items: T[]) => Promise<void>,
): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor = "";
  do {
    if (seen.has(cursor)) throw new Error(stuck);
    seen.add(cursor);
    const response = await fetch(url(cursor), { signal });
    const result = await response.json();
    if (!response.ok || !Array.isArray(result.items)) throw new Error(result.message ?? failed);
    items.push(...result.items);
    cursor = typeof result.nextCursor === "string" ? result.nextCursor : "";
    if (cursor) await onPage?.(items);
  } while (cursor);
  return items;
}

function uniqueServices(items: ConnectionService[]): ConnectionService[] {
  return items.filter((item, at) => item.id !== "slack" && items.findIndex(({ id }) => id === item.id) === at);
}

export class OnboardingWelcome extends LitElement {
  static properties = {
    me: { attribute: false },
    onIdea: { attribute: false },
    animateWelcome: { type: Boolean },
    setupOnly: { type: Boolean },
    widget: {},
    toolkit: {},
    returnKey: {},
    base: {},
    loading: { state: true },
    error: { state: true },
    authorizing: { state: true },
    authorizationError: { state: true },
    connectionOutcome: { state: true },
    connections: { state: true },
    connectionsChecked: { state: true },
    connectionError: { state: true },
    workspaceConnected: { state: true },
    slackLinked: { state: true },
    about: { state: true },
  };
  declare me: Me | null;
  declare onIdea: ((prompt: string) => void) | undefined;
  declare animateWelcome: boolean;
  declare setupOnly: boolean;
  declare widget: "all" | "apps" | "slack" | "slack-account";
  declare toolkit: string;
  declare returnKey: string;
  declare base: string;
  declare loading: boolean;
  declare error: string;
  declare authorizing: string;
  declare authorizationError: string;
  private connections: ConnectedAccount[] = [];
  private connectionsChecked = false;
  private disconnecting = "";
  private connectionError = "";
  private workspaceConnected: boolean | null = null;
  private slackLinked = false;
  private workspaceRetry: ReturnType<typeof setTimeout> | undefined;
  private realReturn: ConnectionAttempt | null = null;
  private connectionsController?: AbortController;
  private restoreScrollTop: number | null = null;
  private returnError = "";
  private returnAccount = "";
  private refreshConnections = () => {
    if (!document.hidden) void this.refreshWorkspace();
    if (!this.slackOnly() && !document.hidden) void this.loadConnections();
  };
  private slackOnly(): boolean {
    return this.widget === "slack" || this.widget === "slack-account";
  }
  private manager(): boolean {
    return Boolean(this.me?.permissions?.includes("admin") || this.me?.permissions?.includes("owner"));
  }
  private pickerState: PickerState = { query: "" };
  private retryService: (ConnectionAttempt["service"] & { replaces?: string }) | null = null;
  declare about: boolean;
  declare connectionOutcome: ConnectionOutcome;
  private controller?: AbortController;
  private services: ConnectionService[] = [];

  constructor() {
    super();
    this.me = null;
    this.animateWelcome = true;
    this.setupOnly = false;
    this.widget = "all";
    this.toolkit = "";
    this.returnKey = "welcome";
    this.base = "/";
    this.loading = true;
    this.error = "";
    this.authorizing = "";
    this.authorizationError = "";
    this.connectionOutcome = "";
    this.about = false;
  }
  protected createRenderRoot(): HTMLElement {
    return this;
  }
  private connectionUser(): string {
    return `${this.me?.org}:${this.me?.user}`;
  }
  private async refreshWorkspace(): Promise<void> {
    if (this.widget === "apps" || (this.widget !== "slack-account" && this.manager() && !this.seeded)) return;
    try {
      const response = await fetch(`${this.base}api/composio/slack`, {
        cache: "no-store",
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw Error("Slack status unavailable");
      const status = await response.json();
      this.workspaceConnected = status.workspaceInstalled === true;
      this.slackLinked = status.connected === true;
    } catch (error) {
      reportHandledError("slack_workspace_status", error);
      if (this.isConnected) this.workspaceRetry = setTimeout(() => void this.refreshWorkspace(), 3000);
    }
  }
  protected updated(changed: PropertyValues): void {
    const moved = changed.get("toolkit") && this.widget === "apps" && this.toolkit;
    if (moved && !this.services.some((service) => service.id === this.toolkit)) void this.loadCatalog();
  }
  protected firstUpdated(): void {
    void this.refreshWorkspace();
    const returnUrl =
      this.slackOnly() || impersonating() ? null : takeConnectionReturn(this.connectionUser(), this.returnKey);
    const realParams = returnUrl?.url.searchParams;
    const returning = isConnectionReturn();
    if (realParams) {
      const attempt = returnUrl!.attempt;
      this.realReturn = returnUrl!.verified ? null : attempt;
      this.returnError = realParams.get("error") ?? "";
      this.returnAccount = realParams.get("connectedAccountId") ?? "";
      if (attempt) {
        this.pickerState = { ...attempt.picker };
        this.restoreScrollTop = attempt.scrollTop;
        this.retryService = { ...attempt.service, replaces: attempt.replaces };
        this.connectionOutcome = returnUrl!.verified ? "" : "checking";
      } else this.connectionOutcome = "expired";
      const clean = new URL(location.href);
      for (const key of ["composioReturn", "status", "error", "connectedAccountId"]) clean.searchParams.delete(key);
      history.replaceState(history.state, "", clean);
    }
    window.addEventListener("focus", this.refreshConnections);
    document.addEventListener("visibilitychange", this.refreshConnections);
    if (!this.slackOnly()) void this.loadConnections();
    if (
      !returning &&
      !this.setupOnly &&
      this.animateWelcome &&
      globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches === false
    ) {
      this.classList.add("welcome-rolling");
    }
    if (!this.slackOnly()) void this.loadCatalog().then(() => this.connectRequested());
  }
  private connectRequested(): void {
    if (impersonating()) return;
    const url = new URL(location.href);
    const service = this.services.find((item) => item.id === url.searchParams.get("connect"));
    if (!service) return;
    const replaces = url.searchParams.get("replaces") ?? undefined;
    url.searchParams.delete("connect");
    url.searchParams.delete("replaces");
    history.replaceState(history.state, "", url);
    void this.authorize(service, replaces);
  }
  private drawPicker(): void {
    const target = this.querySelector<HTMLElement>(".welcome-picker");
    const connected = this.connections.map((account) => account.toolkit);
    const stale = this.staleToolkits();
    const services = this.services.map((service) => ({
      ...service,
      connected: connected.includes(service.id),
      stale: stale.has(service.id),
    }));
    if (target && !this.error && !this.loading)
      mountConnectionPicker(
        target,
        services,
        (service) => this.authorize(service, this.staleAccount(service.id)),
        this.pickerState,
        !this.seeded,
        this.seeded ? 15 : 6,
      );
  }
  disconnectedCallback(): void {
    super.disconnectedCallback();
    clearTimeout(this.workspaceRetry);
    this.controller?.abort();
    this.connectionsController?.abort();
    window.removeEventListener("focus", this.refreshConnections);
    document.removeEventListener("visibilitychange", this.refreshConnections);
  }
  private staleToolkits(): Set<string> {
    const toolkits = new Set(this.connections.map((account) => account.toolkit));
    return new Set(
      [...toolkits].filter((toolkit) =>
        this.connections.every((account) => account.toolkit !== toolkit || account.missingScopes?.length),
      ),
    );
  }
  private staleAccount(toolkit: string): string | undefined {
    return this.staleToolkits().has(toolkit)
      ? this.connections.find((account) => account.toolkit === toolkit)?.id
      : undefined;
  }
  private async disconnect(account: ConnectedAccount, name: string): Promise<boolean> {
    this.disconnecting = account.id;
    this.connectionError = "";
    this.requestUpdate();
    try {
      const response = await fetch(`${this.base}api/composio/disconnect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: account.id }),
      });
      if (!response.ok && response.status !== 404) throw new Error(`Could not disconnect ${name}. Please try again.`);
      this.connections = this.connections.filter((candidate) => candidate.id !== account.id);
      return true;
    } catch (error) {
      this.connectionError = errMessage(error, `Could not disconnect ${name}.`);
      return false;
    } finally {
      this.disconnecting = "";
      this.requestUpdate();
      await this.updateComplete;
      this.drawPicker();
    }
  }
  private confirmDisconnect(account: ConnectedAccount, name: string): void {
    if (window.confirm(`Disconnect ${name}? ${brandName()} will lose access to it until you connect it again.`))
      void this.disconnect(account, name);
  }
  private accountRows(accounts: ConnectedAccount[]): TemplateResult {
    return html`<ul class="connection-connected" role="status" aria-live="polite" aria-label="Connected apps">
      ${accounts.map((account) => {
        const service = this.services.find((item) => item.id === account.toolkit) ?? {
          id: account.toolkit,
          name: account.toolkit,
          description: "",
        };
        const stale = Boolean(account.missingScopes?.length);
        return html`<li class=${stale ? "stale" : ""}>
          ${connectorLogo(service.id, service.logoUrl)}
          <span class="connection-connected-name"
            ><strong>${service.name}</strong
            >${account.displayName ? html`<small>${account.displayName}</small>` : nothing}</span
          >
          <span class="connection-connected-state"
            >${icon(stale ? TriangleAlert : Check, 13)}${stale ? "Needs new permissions" : "Connected"}</span
          >
          ${
            account.id && !impersonating()
              ? html`<span class="connection-connected-actions"
                  >${connectionActions(
                    service.name,
                    Boolean(this.authorizing || this.disconnecting),
                    stale ? () => void this.authorize(service, account.id) : undefined,
                    () => this.confirmDisconnect(account, service.name),
                  )}</span
                >`
              : nothing
          }
        </li>`;
      })}
    </ul>`;
  }
  private card(notice: string): TemplateResult | undefined {
    if (this.widget !== "apps" || !this.toolkit || this.error) return undefined;
    const service = this.services.find((item) => item.id === this.toolkit);
    if (!service) return this.loading ? connectionCard({ id: this.toolkit }) : undefined;
    const accounts = this.connections.filter((account) => account.toolkit === service.id);
    const removable = accounts.filter((account) => account.id);
    const sole = removable.length === 1 ? removable[0] : undefined;
    const stale = this.staleToolkits().has(service.id);
    const checked = this.connectionsChecked;
    const problem = this.connectionError || this.authorizationError;
    const retry = this.connectionOutcome === "failed" && this.retryService?.id === service.id;
    const connect = () => void this.authorize(service, retry ? this.retryService!.replaces : sole?.id);
    let working = "";
    if (this.authorizing) working = `Opening ${service.name}…`;
    else if (this.disconnecting) working = "Disconnecting…";
    return html`${connectionCard(service, {
      outcome: this.connectionOutcome,
      notice,
      checked,
      connected: accounts.length > 0,
      stale,
      working,
      problem,
      connect,
      reconnect: sole && connect,
      disconnect: sole && (() => this.confirmDisconnect(sole, service.name)),
      add: removable.length ? () => void this.authorize(service) : undefined,
      recheck:
        (!checked && problem) || this.connectionOutcome === "failed" ? () => void this.loadConnections() : undefined,
    })}${removable.length > 1 && !this.disconnecting ? this.accountRows(removable) : nothing}`;
  }
  private async loadConnections(): Promise<void> {
    this.connectionsController?.abort();
    const controller = (this.connectionsController = new AbortController());
    this.connectionError = "";
    try {
      const accounts = await fetchPages<ConnectedAccount>(
        (cursor) => `${this.base}api/composio/connections?${new URLSearchParams({ cursor })}`,
        controller.signal,
        "Could not check connected apps. Please try again.",
        "Could not finish checking connected apps.",
      );
      if (!this.isConnected || controller.signal.aborted) return;
      this.connections = accounts;
      this.connectionsChecked = true;
      if (this.realReturn) {
        const attempt = this.realReturn;
        const verified = accounts.some(
          (account) => account.id === attempt.accountId && account.toolkit === attempt.service.id,
        );
        if (verified && (!this.returnAccount || this.returnAccount === attempt.accountId))
          this.connectionOutcome = "success";
        else this.connectionOutcome = this.returnError === "access_denied" ? "cancelled" : "failed";
        if (this.connectionOutcome === "success") captureConnection("connect_completed", attempt);
        else
          captureConnection(
            "connect_failed",
            attempt,
            this.connectionOutcome === "cancelled" ? "cancelled" : "unverified",
          );
        clearConnectionAttempt(this.connectionUser());
        if (this.connectionOutcome === "success") {
          completeConnectionReturn(this.connectionUser(), attempt.state);
          this.realReturn = null;
          const replaced = accounts.find(
            (account) => account.id === attempt.replaces && account.id !== attempt.accountId,
          );
          if (replaced && !(await this.disconnect(replaced, attempt.service.name)))
            this.connectionError = `${attempt.service.name} is reconnected, but the old connection is still there. Disconnect it below.`;
          else returnToHost("apps");
        }
      }
      await this.updateComplete;
      this.drawPicker();
    } catch (error) {
      if (controller.signal.aborted || !this.isConnected) return;
      this.connections = [];
      this.connectionsChecked = false;
      this.connectionOutcome = "";
      this.connectionError = errMessage(error, "Could not check connected apps.");
      await this.updateComplete;
      this.drawPicker();
    }
  }
  private async loadCatalog(): Promise<void> {
    this.controller?.abort();
    const controller = (this.controller = new AbortController());
    this.loading = true;
    this.error = "";
    const show = async (services: ConnectionService[]): Promise<void> => {
      if (!this.isConnected || controller.signal.aborted) return;
      this.services = [...services];
      this.loading = false;
      await this.updateComplete;
      this.drawPicker();
    };
    const load = async (toolkit: string): Promise<ConnectionService[]> =>
      uniqueServices(
        await fetchPages<ConnectionService>(
          (cursor) =>
            `${this.base}api/composio/toolkits?${new URLSearchParams({ cursor, ...(toolkit ? { toolkit } : {}) })}`,
          controller.signal,
          "App connections are unavailable right now. Please try again.",
          "Could not finish loading apps. Please try again.",
          toolkit ? undefined : (items) => show(uniqueServices(items)),
        ),
      );
    try {
      const asked = this.widget === "apps" ? this.toolkit : "";
      let services = asked ? await load(asked) : [];
      if (services.length === 1) this.toolkit = services[0]!.id;
      else if (!services.some((service) => service.id === asked)) services = await load("");
      await show(services);
    } catch (error) {
      if (controller.signal.aborted) return;
      this.error = errMessage(error, "Could not load apps. Please try again.");
      this.loading = false;
    }
    if (!this.isConnected || controller.signal.aborted) return;
    const restoreTop = this.restoreScrollTop;
    if (restoreTop !== null && restoreTop !== undefined) {
      await this.updateComplete;
      requestAnimationFrame(() => {
        const scroller = this.closest(".chat-scroll");
        if (scroller && this.isConnected) scroller.scrollTop = restoreTop;
        this.restoreScrollTop = null;
      });
    }
  }
  private async authorize(service: ConnectionService, replaces?: string): Promise<void> {
    if (this.authorizing) return;
    if (service.connectUrl) {
      if (!(await openDesktopBrowser(service.connectUrl))) window.open(service.connectUrl, "_blank", "noopener");
      return;
    }
    this.authorizing = service.name;
    this.authorizationError = "";
    let attempt: ConnectionAttempt | undefined;
    try {
      const handoff = new URLSearchParams({ connect: service.id, ...(replaces ? { replaces } : {}) });
      if (await openDesktopBrowser(`${this.base}settings/connections?${handoff}`)) return;
      const state = crypto.randomUUID();
      attempt = {
        state,
        user: this.connectionUser(),
        service: { id: service.id, name: service.name },
        accountId: "",
        ...(replaces ? { replaces } : {}),
        widget: this.returnKey,
        expiresAt: Date.now() + 20 * 60_000,
        path: location.pathname,
        picker: { ...this.pickerState },
        scrollTop: this.closest(".chat-scroll")?.scrollTop ?? 0,
      };
      saveConnectionAttempt(attempt);
      captureConnection("connect_started", attempt);
      const response = await fetch(`${this.base}api/composio/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          toolkit: service.id,
          returnTo: location.pathname + location.search,
          state,
          ...(replaces ? { replaces } : {}),
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message ?? "Could not open authorization. Please try again.");
      if (typeof result.accountId !== "string" || !ACCOUNT_ID.test(result.accountId))
        throw new Error("Could not start authorization. Please try again.");
      saveConnectionAttempt({ ...attempt, accountId: result.accountId });
      window.location.assign(result.url);
    } catch (error) {
      if (attempt) captureConnection("connect_failed", attempt, "authorize_error");
      this.authorizationError = errMessage(error, "Could not open authorization. Please try again.");
    } finally {
      this.authorizing = "";
    }
  }
  private get seeded(): ActivitySeeds | undefined {
    return this.setupOnly ? undefined : this.me?.welcome;
  }
  private async showAbout(about: boolean): Promise<void> {
    this.about = about;
    const scroller = this.closest(".chat-scroll");
    if (scroller) scroller.scrollTop = 0;
    await this.updateComplete;
    this.drawPicker();
  }
  private intro(greeting: string, toolkits: string[]) {
    const seeds = this.seeded;
    if (!seeds) return this.standardIntro(greeting);
    const names = new Map(this.services.map((service) => [service.id, service.name]));
    const { activities, fresh } = welcomeActivities(
      seeds,
      [
        ...(this.slackLinked ? [{ id: "slack", name: "Slack" }] : []),
        ...[...new Set(toolkits)].map((id) => ({ id, name: names.get(id) ?? id })),
      ],
      ["", "success"].includes(this.connectionOutcome) ? (this.retryService?.id ?? "") : "",
    );
    return html`<div class="welcome-hero welcome-beat" style="--welcome-delay:0ms">
        ${greeting ? html`<p>${greeting}</p>` : nothing}
        <h1>Meet ${brandName()}, your AI coworker</h1>
        <p class="welcome-what">
          <button type="button" class="welcome-more-ideas" @click=${() => void this.showAbout(true)}>
            What is this?
          </button>
        </p>
      </div>
      <div class="welcome-section welcome-beat" style="--welcome-delay:300ms">
        <h2>Where to start</h2>
        ${this.me?.companyName?.trim() ? html`<h3>Ideas for ${this.me.companyName.trim()}</h3>` : nothing}
        ${suggestedActivities(activities, {
          onSelect: (activity) => {
            captureWelcomeIdea(
              activities.indexOf(activity),
              seeds.activities.some((seed) => seed.id === activity.id) ? "seed" : "app",
            );
            this.onIdea?.(activity.prompt);
          },
          redraw: () => this.requestUpdate(),
          count: activities.length,
          fresh,
        })}
      </div>
      <div class="welcome-section welcome-beat" style="--welcome-delay:600ms">
        <h2>Connect your accounts</h2>
        <p>It’s many times more useful with maximal context.</p>
      </div>`;
  }
  private standardIntro(greeting: string) {
    const purpose = `Use it to research customers, build tools, and automate the everyday work of running ${this.me?.companyName?.trim() || "your company"}.`;
    return html`${greeting ? html`<h1 class="welcome-beat" style="--welcome-delay:0ms">${greeting}</h1>` : nothing}
      <p class="welcome-beat" style="--welcome-delay:400ms">
        Welcome to ${brandName()}, your agent harness. ${purpose}
      </p>
      <p class="welcome-beat" style="--welcome-delay:700ms">The easiest way to get up and running:</p>`;
  }
  private viewOnly(): TemplateResult {
    if (this.widget === "slack-account")
      return html`<qm-slack-account .user=${this.connectionUser()}></qm-slack-account>`;
    const shown = this.connections.filter(({ toolkit }) =>
      this.toolkit ? toolkit === this.toolkit : toolkit !== "slack",
    );
    const name = this.services.find((service) => service.id === this.toolkit)?.name ?? this.toolkit;
    const empty = name ? `No ${name} connection to show.` : "No other connected apps to show.";
    let status: TemplateResult | string = empty;
    if (this.connectionError)
      status = html`${this.connectionError}
        <button class="btn" type="button" @click=${() => void this.loadConnections()}>Check again</button>`;
    else if (!this.connectionsChecked || this.loading) status = "Checking connected apps…";
    else if (shown.length) return this.accountRows(shown);
    return html`<div class="welcome-connection-status" role="status">${status}</div>`;
  }
  protected render() {
    if (impersonating()) return html`<section class="welcome-content">${this.viewOnly()}</section>`;
    if (this.about)
      return html`<qm-welcome-about .me=${this.me} .onBack=${() => void this.showAbout(false)}></qm-welcome-about>`;
    const name = firstName(this.me?.displayName);
    const seeds = this.seeded;
    const serviceName = this.retryService?.name ?? "App";
    const connected = this.connections.map((account) => account.toolkit);
    const connectedAccounts = this.loading ? [] : this.connections.filter((account) => account.toolkit !== "slack");
    const outcome = {
      "": { title: "", brief: "", detail: "" },
      checking: {
        title: `Checking ${serviceName} connection…`,
        brief: "Confirming access…",
        detail: "Confirming access before marking it connected.",
      },
      success: {
        title: `${serviceName} connected`,
        brief: "",
        detail: "",
      },
      cancelled: {
        title: `${serviceName} wasn’t connected`,
        brief: "Sign-in cancelled",
        detail: "You cancelled authorization. You can try again whenever you’re ready.",
      },
      expired: {
        title: "This connection attempt has expired",
        brief: "That sign-in expired",
        detail: "Choose an app below to start again.",
      },
      failed: {
        title: `Couldn’t connect ${serviceName}`,
        brief: "Couldn’t confirm the connection",
        detail: "We couldn’t confirm an active connection yet. Try checking again, or restart authorization.",
      },
    }[this.connectionOutcome];
    const card = this.card(outcome.brief);
    return html`<section class="welcome-content ${seeds ? "welcome-seeded" : ""}">
      ${this.setupOnly ? nothing : this.intro(name ? `Hi ${name}!` : "", connected)}
      ${
        !["apps", "slack-account"].includes(this.widget) && this.manager()
          ? html`<qm-onboarding-slack
              class="welcome-beat"
              style="--welcome-delay:900ms"
              @slack-installation-status=${(event: CustomEvent<{ connected: boolean }>) => {
                this.workspaceConnected = event.detail.connected;
              }}
            ></qm-onboarding-slack>`
          : nothing
      }
      <div class="welcome-beat" style="--welcome-delay:1100ms">
        ${
          this.widget === "slack-account" ||
          (this.workspaceConnected && !["apps", "slack"].includes(this.widget) && !this.loading && !this.error)
            ? html`<qm-slack-account
                .user=${this.connectionUser()}
                .pending=${this.workspaceConnected !== true}
                @slack-linked=${() => void this.refreshWorkspace()}
              ></qm-slack-account>`
            : nothing
        }
      </div>
      ${
        card || this.slackOnly()
          ? (card ?? nothing)
          : html`<div class="welcome-beat welcome-apps" style="--welcome-delay:1300ms">
              ${this.loading ? html`<div class="welcome-load" role="status">Loading your available apps…</div>` : nothing}
              ${
                this.error
                  ? html`<div class="welcome-load">
                      ${this.seeded ? nothing : html`<strong>Connect your apps</strong>`}
                      <p role="status">${this.error}</p>
                      <button
                        type="button"
                        class="btn"
                        @click=${() => {
                          void this.loadCatalog();
                          void this.loadConnections();
                          void this.refreshWorkspace();
                        }}
                      >
                        Try again
                      </button>
                    </div>`
                  : nothing
              }
              ${
                this.connectionOutcome && this.connectionOutcome !== "success"
                  ? html`<div
                      class="connection-result"
                      data-outcome=${this.connectionOutcome}
                      role="status"
                      aria-live="polite"
                    >
                      <strong>${outcome.title}</strong>
                      ${outcome.detail ? html`<p>${outcome.detail}</p>` : nothing}
                      ${["cancelled", "failed"].includes(this.connectionOutcome) && this.retryService ? html`<button class="btn" @click=${() => this.authorize({ ...this.retryService!, description: "" }, this.retryService!.replaces)}>Try again</button>` : nothing}
                    </div>`
                  : nothing
              }
              ${this.connectionError && !this.error && !this.loading ? html`<div class="welcome-connection-status" role="status">${this.connectionError} <button class="btn" @click=${() => void this.loadConnections()}>Check again</button></div>` : nothing}
              ${this.connectionOutcome === "failed" ? html`<button class="btn" @click=${() => void this.loadConnections()}>Check again</button>` : nothing}
              ${connectedAccounts.length ? this.accountRows(connectedAccounts) : nothing}
              <div class="welcome-picker" ?inert=${Boolean(this.authorizing)}></div>
              ${this.authorizing ? html`<p class="welcome-connection-status" role="status">Opening ${this.authorizing}…</p>` : nothing}
              ${this.authorizationError ? html`<p class="welcome-connection-status" role="alert">${this.authorizationError}</p>` : nothing}
            </div>`
      }
    </section>`;
  }
}
if (!customElements.get("qm-onboarding-welcome")) customElements.define("qm-onboarding-welcome", OnboardingWelcome);
