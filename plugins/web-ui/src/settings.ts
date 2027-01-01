import { settingsChoice, settingsSection as titledSection } from "./settings-layout";
import "./onboarding-welcome";
import "./slack-account";
import "./model-connect";
import "./personal-tokens";
import {
  alwaysSteer,
  fetchUiState,
  onChatPrefsChange,
  pinLatestPrompt,
  putUiState,
  setAlwaysSteer,
  setPinLatestPrompt,
} from "./core-bridge";
import { api, desktopDownloadUrl, withBase } from "./core-fetch";
import { approvalGrantRows, loadApprovalGrants } from "./approval-grants";
import { html, nothing, render, type TemplateResult } from "lit";
import { Download, LogOut, Monitor, Moon, Sun, type IconNode } from "lucide";
import { icon } from "./icons";
import { switchTrack } from "./switch";
import { appState, can, signOut } from "./shell";
import { impersonating } from "./shell-state";
import { hashTarget, isPlainLeftClick, UI_BASE } from "./deep-link";
import { brandName, fieldSelect } from "./ui";
import { reportHandledError } from "./browser-errors";
import { modKey } from "./composer-input";
import { notificationsSettingsRow, onNotificationStateChange } from "./notifications";
import { ADMIN_SECTIONS, OWNER_VIEWS, VIEW_TITLE, adminMounter, settingsRoute } from "./admin/sections";
import { sessionsState, setGroupByActivity, setWebOnly } from "./sessions";
import { errMessage, swallow, swallowAs } from "../../chassis/src/errors";
import { importTheme, themeTokens, type Palette } from "./theme-import";
import { answerEmbedder, hasEmbedder, tellEmbedder } from "./embedder";
import {
  applyStoredTheme,
  CUSTOM_THEME_KEY,
  storedCustomTheme,
  storedTheme,
  THEME_KEY,
  type ThemeChoice,
} from "./theme";

const THEME_FILE_ACCEPT = ".itermcolors,.plist,.json,.jsonc,application/json,text/xml,application/xml";

const THEME_OPTIONS: Array<{ value: ThemeChoice; label: string; glyph: IconNode }> = [
  { value: "light", label: "Light", glyph: Sun },
  { value: "dark", label: "Dark", glyph: Moon },
  { value: "system", label: "System", glyph: Monitor },
];

let settingsHost: HTMLElement | null = null;
let themeImportError: string | null = null;

function storeThemeKey(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch (e) {
    swallow(`web-ui: save ${key}`, e);
  }
}

function publishTheme(): void {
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
  applyStoredTheme();
  publishTheme();
}

function setTheme(choice: ThemeChoice): void {
  themeImportError = null;
  storeThemeKey(THEME_KEY, choice === "system" ? null : choice);
  applyTheme();
  drawSettings();
}

function installCustomTheme(palette: Palette): void {
  storeThemeKey(CUSTOM_THEME_KEY, JSON.stringify(palette));
  setTheme("custom");
}

function removeCustomTheme(): void {
  const wasActive = storedTheme() === "custom";
  storeThemeKey(CUSTOM_THEME_KEY, null);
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
        ${settingsChoice(
          "Theme",
          [
            ...THEME_OPTIONS.map((option) => ({ ...option, glyph: icon(option.glyph, 15) })),
            ...(custom ? [{ value: "custom" as ThemeChoice, label: custom.name, glyph: themeSwatches(custom) }] : []),
          ],
          current,
          setTheme,
        )}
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
let openNewChatChosenAt = 0;

export async function loadOpenNewChat(timeoutMs = 2000): Promise<boolean> {
  const fetched = fetchUiState(OPEN_NEW_CHAT_KEY).then(
    (rec) => {
      if (rec.updatedAt >= openNewChatChosenAt) {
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
  openNewChatChosenAt = Date.now();
  openNewChat = value;
  drawSettings();
  void putUiState(OPEN_NEW_CHAT_KEY, value, openNewChatChosenAt).catch(
    swallowAs("web-ui: save open-new-chat setting", undefined),
  );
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
      ${settingsChoice(title, options, current, (value) => {
        choose(value);
        drawSettings();
      })}
    </div>
  `;
}

function openBehaviorRow(): TemplateResult {
  return choiceRow(
    `When ${brandName()} opens`,
    "Reopen the conversations you had open last time, or start on a new chat.",
    [
      { value: false, label: "Last session" },
      { value: true, label: "New chat" },
    ],
    openNewChat,
    setOpenNewChat,
  );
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
    `Sending while ${brandName()} is working`,
    `Steer folds your message into the running task instead of waiting for it to finish. Press ${modKey}↵ to do the other one for a single message.`,
    [
      { value: false, label: "Queue" },
      { value: true, label: "Steer" },
    ],
    alwaysSteer(),
    setAlwaysSteer,
  );
}

const SURFACE_OPTIONS = [
  { value: false, label: "All conversations" },
  { value: true, label: "Web only" },
];

function sidebarSurfaceRow(): TemplateResult {
  return choiceRow(
    "Sidebar conversations",
    "Web only hides the Slack channels and DMs the agent also works in.",
    SURFACE_OPTIONS,
    sessionsState.webOnly,
    setWebOnly,
  );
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

interface VoiceChoice {
  id: string;
  name: string;
  description: string;
}

const voiceSetting = { requested: false, voice: "", voices: [] as VoiceChoice[], error: "" };

async function loadVoiceSetting(): Promise<void> {
  try {
    const settings = await api<{ voice?: string; voices?: VoiceChoice[] }>("/api/voice");
    voiceSetting.voice = settings.voice ?? "";
    voiceSetting.voices = settings.voices ?? [];
  } catch (error) {
    reportHandledError("web:voice_settings", error);
    voiceSetting.error = `Could not load the voices: ${errMessage(error)}`;
  }
  drawSettings();
}

async function chooseVoice(id: string): Promise<void> {
  const previous = voiceSetting.voice;
  voiceSetting.voice = id;
  voiceSetting.error = "";
  drawSettings();
  try {
    voiceSetting.voice = (
      await api<{ voice: string }>("/api/voice", { method: "PUT", body: JSON.stringify({ voice: id }) })
    ).voice;
  } catch (error) {
    reportHandledError("web:voice_choose", error);
    voiceSetting.voice = previous;
    voiceSetting.error = `Could not change the voice: ${errMessage(error)}`;
  }
  drawSettings();
}

function voiceRow(): TemplateResult {
  if (!voiceSetting.requested) {
    voiceSetting.requested = true;
    void loadVoiceSetting();
  }
  return html`
    <div class="settings-row">
      <div class="settings-row-copy">
        <div class="settings-row-title">Talk to ${brandName()} voice</div>
        <div class="settings-row-note">
          ${
            voiceSetting.error
              ? html`<span class="settings-row-error">${voiceSetting.error}</span>`
              : `How ${brandName()} sounds when you talk to it. Applies from your next call.`
          }
        </div>
      </div>
      ${
        voiceSetting.voices.length > 1
          ? fieldSelect({
              ariaLabel: "Voice",
              options: voiceSetting.voices.map(
                (voice) =>
                  html`<option
                    value=${voice.id}
                    title=${voice.description}
                    ?selected=${voice.id === voiceSetting.voice}
                  >
                    ${voice.name}
                  </option>`,
              ),
              onChange: (id) => void chooseVoice(id),
            })
          : nothing
      }
    </div>
  `;
}

function desktopRow(): TemplateResult {
  return html`
    <div class="settings-row">
      <div class="settings-row-copy">
        <div class="settings-row-title">Desktop app</div>
        <div class="settings-row-note">${brandName()} for Mac. Requires Apple Silicon and macOS 13 or later.</div>
      </div>
      <a class="btn settings-row-action" href=${desktopDownloadUrl()} target="_blank" rel="noreferrer noopener">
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

const fullAutonomy = { requested: false, busy: true, on: false, error: "" };

async function syncFullAutonomy(on?: boolean): Promise<void> {
  fullAutonomy.busy = true;
  fullAutonomy.error = "";
  drawSettings();
  try {
    const change = on === undefined ? {} : { method: "PUT", body: JSON.stringify({ on }) };
    fullAutonomy.on = (await api<{ on: boolean }>("/api/full-autonomy", change)).on;
  } catch (error) {
    reportHandledError("web:full_autonomy", error);
    fullAutonomy.error = `Could not ${on === undefined ? "load" : "change"} this setting: ${errMessage(error)}`;
  }
  fullAutonomy.busy = false;
  drawSettings();
}

function fullAutonomyRow(): TemplateResult {
  if (!fullAutonomy.requested) {
    fullAutonomy.requested = true;
    queueMicrotask(() => void syncFullAutonomy());
  }
  return html`
    <div class="settings-row">
      <div class="settings-row-copy">
        <div class="settings-row-title">Full autonomy</div>
        <div class="settings-row-note">
          ${
            fullAutonomy.error
              ? html`<span class="settings-row-error">${fullAutonomy.error}</span>`
              : `${brandName()} stops asking for your approval and works until the task is done. In your private chats it can send, buy, share, merge and run commands on your Mac without checking, and something it reads could lead it to. Turn this off and it asks again from its next step.`
          }
        </div>
      </div>
      <button
        class="settings-switch"
        type="button"
        role="switch"
        aria-label="Full autonomy"
        aria-checked=${fullAutonomy.on ? "true" : "false"}
        ?disabled=${fullAutonomy.busy}
        @click=${() => void syncFullAutonomy(!fullAutonomy.on)}
      >
        ${switchTrack(fullAutonomy.on)}
      </button>
    </div>
  `;
}

const SETTINGS_BASE = `${UI_BASE}/settings`;

let adminHost: HTMLElement | null = null;
let adminView = "";

const PERSONAL_SECTIONS = ["general", "connections", "my-spend"];
const LOCAL_SECTIONS = new Set(["general", "connections"]);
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
          ${group.views
            .filter((view) => can("admin") || OWNER_VIEWS.has(view))
            .filter((view) => view !== "connectors" || !appState.me?.appConnections)
            .map((view) => navItem(view, section))}
        `,
      )}
    </nav>
  `;
}

function generalPane(): TemplateResult {
  return html`
    <div class="settings-general">
      ${titledSection("Plan", html`<qm-model-connect></qm-model-connect>`)}
      ${titledSection("Desktop", html`${notificationsSettingsRow()} ${desktopRow()}`)}
      ${titledSection("Appearance", themeRow())}
      ${titledSection("Chat", html`${openBehaviorRow()} ${pinPromptRow()} ${sendWhileWorkingRow()}`)}
      ${can("voice") ? titledSection("Voice", voiceRow()) : nothing}
      ${titledSection("Sidebar", html`${sidebarSurfaceRow()} ${sidebarGroupingRow()}`)}
      ${can("auto-pilot") ? titledSection("Auto-pilot", fullAutonomyRow()) : nothing}
      ${titledSection("Approvals", approvalGrantRows(drawSettings), { id: "approvals" })}
      ${titledSection("Account", accountRow())}
      <qm-personal-tokens></qm-personal-tokens>
    </div>
  `;
}

function connectionsPane(): TemplateResult {
  if (impersonating())
    return html`<div class="settings-card">
      <div class="settings-row">
        <div class="settings-row-note">Connections are unavailable while impersonating.</div>
      </div>
    </div>`;
  return html`
    <div class="settings-general">
      <div class="settings-connections">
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
      </div>
    </div>
  `;
}

function localPane(section: string): TemplateResult | HTMLElement | typeof nothing {
  if (section === "general") return generalPane();
  if (section === "connections") return connectionsPane();
  return adminHost ?? nothing;
}

function settingsPane(): TemplateResult {
  const section = settingsSection();
  const titled = NAV_VIEWS.has(section) && !settingsRoute(SETTINGS_BASE).session;
  return html`
    <h1 class="sr-only">Settings</h1>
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
        ${titled ? html`<h2 class="settings-page-head">${VIEW_TITLE[section]}</h2>` : nothing} ${localPane(section)}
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
onChatPrefsChange(drawSettings);
window.addEventListener("ui-state-changed", (event) => {
  const key = (event as CustomEvent<string>).detail;
  if (key === OPEN_NEW_CHAT_KEY) void loadOpenNewChat();
  if (key === "live-voice" && voiceSetting.requested) void loadVoiceSetting();
});

function revealLinkedSection(): void {
  const id = hashTarget(location.hash);
  if (id) document.getElementById(id)?.scrollIntoView({ block: "start" });
}

export function renderSettings(): void {
  const section = settingsSection();
  if (section !== settingsRoute(SETTINGS_BASE).view) history.replaceState(null, "", SETTINGS_BASE);
  drawSettings();
  if (section === "general") void loadApprovalGrants(drawSettings).then(revealLinkedSection);
  if (!LOCAL_SECTIONS.has(section)) void mountAdmin();
}
