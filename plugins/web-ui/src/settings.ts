import { settingsSection as titledSection } from "./settings-layout";
import "./onboarding-welcome";
import "./slack-account";
import { openModelConnectManager, type StatusResponse } from "./model-connect";
import {
  alwaysSteer,
  api,
  botRouting,
  fetchUiState,
  pinLatestPrompt,
  putUiState,
  setAlwaysSteer,
  setBotRouting,
  setPinLatestPrompt,
  withBase,
} from "./core-bridge";
import { html, nothing, render, type TemplateResult } from "lit";
import { Download, LogOut, Monitor, Moon, Sun, type IconNode } from "lucide";
import { icon } from "./icons";
import { appState, can, signOut } from "./shell";
import { isPlainLeftClick, UI_BASE } from "./deep-link";
import { brandName } from "./ui";
import { modKey } from "./viewport";
import { personasState } from "./shell-state";
import { notificationsSettingsRow, onNotificationStateChange } from "./notifications";
import { ADMIN_SECTIONS, OWNER_VIEWS, VIEW_TITLE, adminMounter, settingsRoute } from "./admin/sections";
import { sessionsState, setGroupByActivity, setWebOnly } from "./sessions";
import { errMessage, swallowAs } from "../../chassis/src/errors";
import { importTheme, isPalette, themeCss, themeTokens, type Palette } from "./theme-import";
import { answerEmbedder, hasEmbedder, tellEmbedder } from "./embedder";

type ThemeChoice = "light" | "dark" | "system" | "custom";

const THEME_KEY = "theme";
const CUSTOM_THEME_KEY = "theme:custom";
const CUSTOM_THEME_STYLE_ID = "custom-theme";
const THEME_FILE_ACCEPT = ".itermcolors,.plist,.json,.jsonc,application/json,text/xml,application/xml";

const THEME_OPTIONS: Array<{ value: ThemeChoice; label: string; glyph: IconNode }> = [
  { value: "light", label: "Light", glyph: Sun },
  { value: "dark", label: "Dark", glyph: Moon },
  { value: "system", label: "System", glyph: Monitor },
];

let settingsHost: HTMLElement | null = null;
let themeImportError: string | null = null;

function storedTheme(): ThemeChoice {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === "light" || stored === "dark") return stored;
    if (stored === "custom" && storedCustomTheme()) return stored;
  } catch {
    void 0;
  }
  return "system";
}

function storedCustomTheme(): Palette | null {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(CUSTOM_THEME_KEY) ?? "null");
    return isPalette(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function storeCustomTheme(palette: Palette | null): void {
  try {
    if (palette) localStorage.setItem(CUSTOM_THEME_KEY, JSON.stringify(palette));
    else localStorage.removeItem(CUSTOM_THEME_KEY);
  } catch {
    void 0;
  }
}

function publishTheme(): void {
  window.dispatchEvent(new Event("qm:theme-changed"));
  if (!hasEmbedder()) return;
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const colors = Object.fromEntries(
    ["--background", "--foreground", "--secondary", "--muted-foreground", "--border", "--brand-accent"].map((key) => [
      key,
      style.getPropertyValue(key).trim(),
    ]),
  );
  tellEmbedder({ type: "qm:theme", dark: root.classList.contains("dark"), colors });
}

export function applyTheme(): void {
  const choice = storedTheme();
  const custom = choice === "custom" ? storedCustomTheme() : null;
  const root = document.documentElement;
  let styleEl = document.getElementById(CUSTOM_THEME_STYLE_ID);
  if (custom) {
    const tokens = themeTokens(custom);
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = CUSTOM_THEME_STYLE_ID;
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = themeCss(tokens);
    root.classList.toggle("dark", tokens.dark);
    publishTheme();
    return;
  }
  styleEl?.remove();
  const dark = choice === "system" ? window.matchMedia("(prefers-color-scheme: dark)").matches : choice === "dark";
  root.classList.toggle("dark", dark);
  publishTheme();
}

function setTheme(choice: ThemeChoice): void {
  themeImportError = null;
  try {
    if (choice === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, choice);
  } catch {
    void 0;
  }
  applyTheme();
  drawSettings();
}

function installCustomTheme(palette: Palette): void {
  storeCustomTheme(palette);
  setTheme("custom");
}

function removeCustomTheme(): void {
  const wasActive = storedTheme() === "custom";
  storeCustomTheme(null);
  setTheme(wasActive ? "system" : storedTheme());
}

async function onThemeFileChosen(e: Event): Promise<void> {
  const input = e.currentTarget as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  try {
    installCustomTheme(importTheme(file.name, await file.text()));
  } catch (err) {
    themeImportError = errMessage(err, "Couldn't read that theme file.");
    drawSettings();
  }
}

export function watchSystemTheme(): void {
  answerEmbedder("qm:theme-request", publishTheme);
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === THEME_KEY || event.key === CUSTOM_THEME_KEY) applyTheme();
  });
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (storedTheme() === "system") applyTheme();
  });
}

function themeSwatches(palette: Palette): TemplateResult {
  const { vars } = themeTokens(palette);
  const swatches = [vars["--background"], vars["--syntax-tag"], vars["--syntax-string"], vars["--primary"]];
  return html`
    <span class="theme-swatches" aria-hidden="true">
      ${swatches.map((color) => html`<span class="theme-swatch" style="background:${color}"></span>`)}
    </span>
  `;
}

function themeOption(
  value: ThemeChoice,
  current: ThemeChoice,
  label: string,
  glyph: TemplateResult | SVGElement,
): TemplateResult {
  return html`
    <button
      class="settings-choice-option ${current === value ? "selected" : ""}"
      type="button"
      role="radio"
      aria-checked=${current === value ? "true" : "false"}
      @click=${() => setTheme(value)}
    >
      ${glyph}<span>${label}</span>
    </button>
  `;
}

function themeRow(): TemplateResult {
  const current = storedTheme();
  const custom = storedCustomTheme();
  const note = themeImportError
    ? html`<span class="settings-row-error">${themeImportError}</span>`
    : "System follows your device's light or dark setting. Import an iTerm2 .itermcolors or a VS Code color theme .json to paint the app with its palette.";
  return html`
    <div class="settings-row">
      <div class="settings-row-copy">
        <div class="settings-row-title">Theme</div>
        <div class="settings-row-note">${note}</div>
      </div>
      <div class="settings-theme-controls">
        <div class="settings-choice" role="radiogroup" aria-label="Theme">
          ${THEME_OPTIONS.map((option) => themeOption(option.value, current, option.label, icon(option.glyph, 15)))}
          ${custom ? themeOption("custom", current, custom.name, themeSwatches(custom)) : nothing}
        </div>
        <div class="settings-theme-import">
          <input
            class="theme-file-input"
            type="file"
            hidden
            accept=${THEME_FILE_ACCEPT}
            @change=${(e: Event) => void onThemeFileChosen(e)}
          />
          <button
            class="settings-theme-link"
            type="button"
            @click=${(e: Event) =>
              (e.currentTarget as HTMLElement).parentElement
                ?.querySelector<HTMLInputElement>(".theme-file-input")
                ?.click()}
          >
            ${custom ? "Replace theme file" : "Import theme file"}
          </button>
          ${
            custom
              ? html`
                  <button
                    class="settings-theme-link"
                    type="button"
                    aria-label="Remove imported theme"
                    @click=${() => removeCustomTheme()}
                  >
                    Remove
                  </button>
                `
              : nothing
          }
        </div>
      </div>
    </div>
  `;
}

const OPEN_NEW_CHAT_KEY = "open-new-chat";
let openNewChat = false;
let openNewChatTouched = false;

export async function loadOpenNewChat(timeoutMs = 2000): Promise<boolean> {
  const fetched = fetchUiState(OPEN_NEW_CHAT_KEY).then(
    (rec) => {
      if (!openNewChatTouched) {
        openNewChat = rec.value === true;
        drawSettings();
      }
      return openNewChat;
    },
    () => null,
  );
  let timer = 0;
  const value = await Promise.race([
    fetched,
    new Promise<null>((resolve) => {
      timer = window.setTimeout(() => resolve(null), timeoutMs);
    }),
  ]);
  window.clearTimeout(timer);
  return value ?? false;
}

function setOpenNewChat(value: boolean): void {
  openNewChatTouched = true;
  openNewChat = value;
  drawSettings();
  void putUiState(OPEN_NEW_CHAT_KEY, value, Date.now()).catch(
    swallowAs("web-ui: save open-new-chat setting", undefined),
  );
}

const OPEN_OPTIONS: Array<{ newChat: boolean; label: string }> = [
  { newChat: false, label: "Last session" },
  { newChat: true, label: "New chat" },
];

function openBehaviorRow(): TemplateResult {
  return html`
    <div class="settings-row">
      <div class="settings-row-copy">
        <div class="settings-row-title">When QM opens</div>
        <div class="settings-row-note">Reopen the conversations you had open last time, or start on a new chat.</div>
      </div>
      <div class="settings-choice" role="radiogroup" aria-label="When QM opens">
        ${OPEN_OPTIONS.map(
          (option) => html`
            <button
              class="settings-choice-option ${openNewChat === option.newChat ? "selected" : ""}"
              type="button"
              role="radio"
              aria-checked=${openNewChat === option.newChat ? "true" : "false"}
              @click=${() => setOpenNewChat(option.newChat)}
            >
              <span>${option.label}</span>
            </button>
          `,
        )}
      </div>
    </div>
  `;
}

function choiceRow(
  title: string,
  note: string,
  options: Array<{ value: boolean; label: string }>,
  current: boolean,
  choose: (value: boolean) => void,
): TemplateResult {
  return html`
    <div class="settings-row">
      <div class="settings-row-copy">
        <div class="settings-row-title">${title}</div>
        <div class="settings-row-note">${note}</div>
      </div>
      <div class="settings-choice" role="radiogroup" aria-label=${title}>
        ${options.map(
          (option) => html`
            <button
              class="settings-choice-option ${current === option.value ? "selected" : ""}"
              type="button"
              role="radio"
              aria-checked=${current === option.value ? "true" : "false"}
              @click=${() => {
                choose(option.value);
                drawSettings();
              }}
            >
              <span>${option.label}</span>
            </button>
          `,
        )}
      </div>
    </div>
  `;
}

function pinPromptRow(): TemplateResult {
  return choiceRow(
    "Pin my last message",
    "Keeps your latest message at the top of the chat while you scroll its reply.",
    [
      { value: true, label: "Pinned" },
      { value: false, label: "Off" },
    ],
    pinLatestPrompt(),
    setPinLatestPrompt,
  );
}

function sendWhileWorkingRow(): TemplateResult {
  return choiceRow(
    "Sending while QM is working",
    `Steer folds your message into the running task instead of waiting for it to finish. Press ${modKey}↵ to do the other one for a single message.`,
    [
      { value: false, label: "Queue" },
      { value: true, label: "Steer" },
    ],
    alwaysSteer(),
    setAlwaysSteer,
  );
}

function botRoutingRow(): TemplateResult | typeof nothing {
  if (!personasState.enabled) return nothing;
  return choiceRow(
    "Suggest a bot as I type",
    `In a new chat, picks the bot your message is for and shows it next to Send. Click the bot to send to ${brandName()} instead.`,
    [
      { value: true, label: "On" },
      { value: false, label: "Off" },
    ],
    botRouting(),
    setBotRouting,
  );
}

const SURFACE_OPTIONS: Array<{ webOnly: boolean; label: string }> = [
  { webOnly: false, label: "All conversations" },
  { webOnly: true, label: "Web only" },
];

function sidebarSurfaceRow(): TemplateResult {
  return html`
    <div class="settings-row">
      <div class="settings-row-copy">
        <div class="settings-row-title">Sidebar conversations</div>
        <div class="settings-row-note">Web only hides the Slack channels and DMs the agent also works in.</div>
      </div>
      <div class="settings-choice" role="radiogroup" aria-label="Sidebar conversations">
        ${SURFACE_OPTIONS.map(
          (option) => html`
            <button
              class="settings-choice-option ${sessionsState.webOnly === option.webOnly ? "selected" : ""}"
              type="button"
              role="radio"
              aria-checked=${sessionsState.webOnly === option.webOnly ? "true" : "false"}
              @click=${() => {
                setWebOnly(option.webOnly);
                drawSettings();
              }}
            >
              <span>${option.label}</span>
            </button>
          `,
        )}
      </div>
    </div>
  `;
}

function sidebarGroupingRow(): TemplateResult {
  return choiceRow(
    "Sidebar grouping",
    "By activity lists every conversation newest first instead of under its scope.",
    [
      { value: false, label: "By scope" },
      { value: true, label: "By activity" },
    ],
    sessionsState.groupByActivity,
    setGroupByActivity,
  );
}

let aiStatus: StatusResponse | null = null;
let aiError = "";
let aiBusy = false;
let aiSaving = false;
let aiRevision = 0;

function acceptAiStatus(status: StatusResponse): void {
  aiRevision++;
  aiStatus = status;
  if (appState.me) {
    appState.me.individualModelAuth = status.individualModelAuth;
    appState.me.modelAuthConnected = status.connections.some(
      (c) => status.account === "personal" || status.account === c.provider,
    );
  }
  drawSettings();
}

window.addEventListener("model-account-changed", (event) => {
  const status = (event as CustomEvent<StatusResponse>).detail;
  if (status) {
    aiBusy = false;
    acceptAiStatus(status);
  }
});

async function loadAiStatus(): Promise<void> {
  if (aiSaving) return;
  const revision = ++aiRevision;
  aiBusy = true;
  aiError = "";
  drawSettings();
  try {
    const status = await api<StatusResponse>("/api/user-model-auth/status");
    if (revision !== aiRevision) return;
    acceptAiStatus(status);
  } catch (error) {
    aiError = errMessage(error);
  }
  aiBusy = false;
  drawSettings();
}

async function chooseAiAccount(account: "company" | "anthropic" | "openai"): Promise<void> {
  if (aiBusy || aiSaving) return;
  if (
    account === aiStatus?.account &&
    (account === "company" || aiStatus.connections.some((c) => c.provider === account))
  )
    return;
  if (account !== "company" && !aiStatus?.connections.some((c) => c.provider === account)) {
    openModelConnectManager(account);
    return;
  }
  aiSaving = true;
  aiError = "";
  drawSettings();
  try {
    const status = await api<StatusResponse>("/api/user-model-auth/account", {
      method: "POST",
      body: JSON.stringify({
        account: account === "company" ? "company" : "personal",
        provider: account === "company" ? undefined : account,
      }),
    });
    acceptAiStatus(status);
    window.dispatchEvent(new CustomEvent("model-account-changed", { detail: status }));
  } catch (error) {
    aiError = errMessage(error);
  }
  aiSaving = false;
  drawSettings();
}

function aiAccountsRow(): TemplateResult {
  return html`
    <div class="settings-row">
      <div class="settings-row-copy">
        <div class="settings-row-title">AI access</div>
        <div class="settings-row-note">Use company access or your own subscription.</div>
        ${aiError ? html`<div class="settings-row-error" role="alert">${aiError} <button class="settings-theme-link" ?disabled=${aiSaving} @click=${loadAiStatus}>Retry</button></div>` : nothing}
      </div>
      <div class="settings-ai-controls">
        <div class="settings-choice" role="group" aria-label="AI access">
          ${(
            [
              ["company", "Company"],
              ["anthropic", "Claude"],
              ["openai", "ChatGPT / Codex"],
            ] as const
          ).map(
            ([value, label]) => html`
              <button
                type="button"
                class="settings-choice-option ${aiStatus?.account === value ? "selected" : ""}"
                aria-pressed=${aiStatus?.account === value}
                ?disabled=${aiBusy || aiSaving || !aiStatus || (value === "company" && aiStatus.required)}
                @click=${() => void chooseAiAccount(value)}
              >
                ${label}
              </button>
            `,
          )}
        </div>
        ${aiStatus?.account === "anthropic" || aiStatus?.account === "openai" ? html`<button class="settings-theme-link" ?disabled=${aiBusy || aiSaving} @click=${() => openModelConnectManager(aiStatus!.account as "anthropic" | "openai")}>Connection settings</button>` : nothing}
      </div>
    </div>
  `;
}

function desktopRow(): TemplateResult {
  return html`
    <div class="settings-row">
      <div class="settings-row-copy">
        <div class="settings-row-title">Desktop app</div>
        <div class="settings-row-note">QM for Mac. Requires Apple Silicon and macOS 13 or later.</div>
      </div>
      <a
        class="btn settings-row-action"
        href=${withBase("/api/desktop/download")}
        target="_blank"
        rel="noreferrer noopener"
      >
        ${icon(Download, 15)}<span>Download for Mac</span>
      </a>
    </div>
  `;
}

function accountRow(): TemplateResult {
  const me = appState.me;
  return html`
    <div class="settings-row">
      <div class="settings-row-copy">
        <div class="settings-row-title">Account</div>
        <div class="settings-row-note">
          ${me?.displayName?.trim() || me?.user || "Not signed in"}${me?.workspace || me?.org ? ` · ${me?.workspace || me?.org}` : ""}
        </div>
      </div>
      <button class="btn settings-row-action" type="button" @click=${() => void signOut()}>
        ${icon(LogOut, 15)}<span>Sign out</span>
      </button>
    </div>
  `;
}

const SETTINGS_BASE = `${UI_BASE}/settings`;

let adminHost: HTMLElement | null = null;
let adminView = "";

const PERSONAL_SECTIONS = ["general", "my-spend"];
const NAV_VIEWS = new Set([...PERSONAL_SECTIONS, ...ADMIN_SECTIONS.flatMap((group) => group.views)]);

function settingsSection(): string {
  const { view, params, pathScope } = settingsRoute(SETTINGS_BASE);
  if (PERSONAL_SECTIONS.includes(view) || can("admin")) return view;
  const unlockable =
    can("developer") && view === "history" && !(pathScope || params.get("scope") || "org:").startsWith("org:");
  return can("owner") && (OWNER_VIEWS.has(view) || unlockable) ? view : "general";
}

function settingsGo(url: string, replace = false): void {
  history[replace ? "replaceState" : "pushState"](null, "", url);
  renderSettings();
}

function followSettingsLink(e: MouseEvent): void {
  const link = (e.target as Element).closest?.("a[href]") as HTMLAnchorElement | null;
  if (!link || link.target || !isPlainLeftClick(e) || link.origin !== location.origin) return;
  if (!link.pathname.startsWith(SETTINGS_BASE)) return;
  e.preventDefault();
  settingsGo(link.pathname + link.search);
}

const mountAdmin = adminMounter({
  base: SETTINGS_BASE,
  apiBase: withBase("/api/admin"),
  org: () => appState.me?.org ?? "",
  fullAdmin: () => can("admin"),
  developer: () => can("developer"),
  go: settingsGo,
  host: (view) => {
    if (view !== adminView || !adminHost) {
      adminView = view;
      adminHost = Object.assign(document.createElement("div"), { id: "app-view", className: "admin-app" });
      adminHost.dataset.subview = view;
      adminHost.innerHTML = '<div class="admin-main"><div class="admin-inner"></div></div>';
      drawSettings();
    }
    return adminHost.querySelector<HTMLElement>(".admin-inner")!;
  },
});

function navItem(view: string, section: string): TemplateResult {
  const href = view === "general" ? SETTINGS_BASE : `${SETTINGS_BASE}/${encodeURIComponent(view)}`;
  const active =
    view === section ||
    (view === "judgments" && section === "ackemoji") ||
    (view === "users" && (section === "user" || section === "keychain" || (section === "history" && !can("admin"))));
  return html`
    <a
      class="settings-nav-item ${active ? "active" : ""}"
      href=${href}
      aria-current=${active ? "page" : nothing}
      @click=${(e: MouseEvent) => {
        if (!isPlainLeftClick(e)) return;
        e.preventDefault();
        settingsGo(href);
      }}
      >${VIEW_TITLE[view] ?? view}</a
    >
  `;
}

function settingsNav(section: string): TemplateResult {
  return html`
    <nav class="settings-nav" aria-label="Settings sections">
      ${PERSONAL_SECTIONS.map((view) => navItem(view, section))}
      ${(can("admin") ? ADMIN_SECTIONS : ADMIN_SECTIONS.slice(0, can("owner") ? 1 : 0)).map(
        (group) => html`
          <div class="settings-nav-label">${group.label}</div>
          ${group.views.map((view) => navItem(view, section))}
        `,
      )}
    </nav>
  `;
}

function generalPane(): TemplateResult {
  return html`
    <div class="settings-general">
      ${titledSection("Plan", aiAccountsRow())} ${titledSection("Appearance", themeRow())}
      ${titledSection("Chat", html`${openBehaviorRow()} ${pinPromptRow()} ${sendWhileWorkingRow()} ${botRoutingRow()}`)}
      ${titledSection("Sidebar", html`${sidebarSurfaceRow()} ${sidebarGroupingRow()}`)}
      ${titledSection("Desktop", html`${notificationsSettingsRow()} ${desktopRow()}`)}
      ${titledSection(
        "Connections",
        html`<div class="settings-connections">
          <div class="settings-slack-account">
            <qm-slack-account .user=${`${appState.me?.org}:${appState.me?.user}`}></qm-slack-account>
          </div>
          <qm-onboarding-welcome
            .me=${appState.me}
            .setupOnly=${true}
            .widget=${"apps"}
            .returnKey=${"settings"}
            .base=${withBase("")}
          ></qm-onboarding-welcome>
        </div>`,
        { card: false },
      )}
      ${titledSection("Account", accountRow())}
    </div>
  `;
}

function settingsPane(): TemplateResult {
  const section = settingsSection();
  const general = section === "general";
  const titled = NAV_VIEWS.has(section) && !settingsRoute(SETTINGS_BASE).session;
  return html`
    <h1 class="settings-page-title">Settings</h1>
    <div class="settings-layout with-nav">
      <div class="settings-side">
        ${settingsNav(section)}
        ${
          can("admin") || can("owner")
            ? html`<p class="settings-tip">
                The easiest way to change settings is usually to ask ${brandName()} in a DM. It can make the edit for
                you and confirm what changed.
              </p>`
            : nothing
        }
      </div>
      <div class="settings-content" @click=${followSettingsLink}>
        ${titled ? html`<h2 class="settings-page-head">${VIEW_TITLE[section]}</h2>` : nothing}
        ${general ? generalPane() : (adminHost ?? nothing)}
      </div>
    </div>
  `;
}

function drawSettings(): void {
  if (appState.currentView !== "settings" || !appState.mainEl) return;
  if (!settingsHost || settingsHost.parentElement !== appState.mainEl) {
    settingsHost = document.createElement("div");
    settingsHost.className = "pane settings-page";
    appState.mainEl.replaceChildren(settingsHost);
  }
  render(settingsPane(), settingsHost);
}

onNotificationStateChange(drawSettings);

export function renderSettings(): void {
  const section = settingsSection();
  if (section !== settingsRoute(SETTINGS_BASE).view) history.replaceState(null, "", SETTINGS_BASE);
  drawSettings();
  if (section !== "general") void mountAdmin();
  void loadAiStatus();
}
