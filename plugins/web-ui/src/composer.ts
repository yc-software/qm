import { sideChatExcerpt } from "./side-chat-excerpt";
import { emojiCompletion } from "./emoji-completion";
import { customEmojiRows } from "./project-icon";
import { composerInput, imeComposing, modKey, onModifierHeld, resizeComposerInput } from "./composer-input";
import { composerVoice } from "./composer-voice";
import { createVoiceCall } from "./voice/call";
import { slackHint, slackInput, type SlackSkin } from "./composer-slack";
import { reportHandledError } from "./browser-errors.ts";
import { appEditSlug } from "../../chassis/src/app-edit";
import { runtimeConfigKey, loadRuntimeConfig, saveRuntimeConfig, subscribeRuntimeConfig } from "./runtime-config-store";
import { getRuntimeConfig, type ModelAccount, type RuntimeConfig } from "./runtime-config-cache.ts";
import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import { createFileDragState } from "./file-drag";
import type { Attachment } from "@earendil-works/pi-web-ui";
import { carriesFiles, dropContents, folderDropMessage, folderToZipFile, type DropEntryLike } from "./folder-drop";
import { html, nothing, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import {
  ArrowUp,
  Box,
  ChevronsUp,
  CornerDownRight,
  FileText,
  Ghost,
  ListEnd,
  Paperclip,
  Square,
  X,
  type IconNode,
} from "lucide";
import {
  editQueuedRun,
  MAX_ATTACHMENT_BYTES,
  MAX_FILES_PER_MESSAGE,
  mintSendKey,
  oversizeAttachmentNote,
  PENDING_APPROVAL_REASON,
  queueTurn,
  tooManyFilesNote,
  fireTurn,
  uploadAttachments,
  userSendMessage,
  withdrawRun,
  type ApprovalAnswer,
  type AssistantWork,
  type CoreAttachment,
  type CoreSession,
  type PendingApproval,
  type QueuedRun,
  alwaysSteer,
  switchedDefault,
} from "./core-bridge";
import { api, ApiError } from "./core-fetch";
import { approvalCall, approvalHeading, approveLabel, offeredScopes, type GrantScope } from "./approval-call";
import { approvalCard, approvalReceipt, type ApprovalReceipt } from "./approval-card";
import { errMessage } from "../../chassis/src/errors";
import { fieldSelect } from "./ui";
import { icon } from "./icons";
import {
  defaultEffortForModel,
  defaultModelValue,
  getModelOptions,
  modelOptionAccount,
  modelOptionFor,
  modelPickValue,
  type EffortLevel,
  type ModelOption,
  type ModelOptionValue,
} from "./model-options";
import { modelSupportsFastMode } from "./pi-models";
import type { ComposerSurface, ConvCtx, SteeringRun } from "./conv-types";
import { isLinkedRootConversation } from "./session-list.ts";
import { bumpSessionActivity, dropPendingSession, refreshSessions, renderList } from "./sessions";
import { appState, freshThreadRef, impersonating, personasState } from "./shell-state";
import {
  base64ToBytes,
  base64ToText,
  bytesToBase64,
  insertIntoDraft,
  insertSpoken,
  pasteChipLabel,
} from "./paste-text";
import { dataUrl, mediaKind, openMediaViewer, videoThumb, type MediaItem } from "./media";
import { clearDraft, draftAhead, newChatDraftKey, saveDraft } from "./drafts";
import { canFire, FIRE_AND_FORGET, nextPaint, sentFrom } from "./fire-and-forget";
import { tip } from "./tooltip";
import { isCompactLayout } from "./viewport";
import {
  isUltrafastModel,
  presetModelId,
  ultrafastChoice,
  loadLoadout,
  saveLoadout,
  reconcileLoadout,
  upsertLoadout,
  effortLevelsForModel,
  offeredEffort,
  modelLoadoutOptions,
  type LoadoutEntry,
} from "./composer-loadout";

import { createModelPicker } from "./model-picker";
import { createMentionAdds } from "./mention-add";
import { addToChat, peopleNames, type ChatMember } from "./members";
import { sendInStartedChat } from "./new-chat";
import { nextPromptSuggestion } from "./next-prompt";
import { createBotRoute } from "./bot-route";
import { sendToNewChat } from "./bot-chat";

export type ComposerMenu = "effort" | "model" | "settings" | "loadout";

const THREAD_PICKS_STORAGE_KEY = "web-ui:model-picks";
function loadThreadPicks(): Map<string, ModelOptionValue> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(THREAD_PICKS_STORAGE_KEY) ?? "[]");
    if (Array.isArray(raw))
      return new Map(
        raw.filter(
          (p): p is [string, string] => Array.isArray(p) && typeof p[0] === "string" && typeof p[1] === "string",
        ),
      );
  } catch (error) {
    reportHandledError("web:thread_picks", error);
  }
  return new Map();
}

let threadModelPicks = loadThreadPicks();
function runtimeScopeKey(scopeId: string | null): string | null {
  if (scopeId) return scopeId;
  return appState.me?.personalScope ?? null;
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === THREAD_PICKS_STORAGE_KEY) threadModelPicks = loadThreadPicks();
  });
}

export function rememberThreadPick(threadRef: string, value: ModelOptionValue): void {
  const merged = loadThreadPicks();
  merged.set(threadRef, value);
  threadModelPicks = merged;
  persistPreference(THREAD_PICKS_STORAGE_KEY, JSON.stringify([...merged]));
}

function forgetThreadPick(threadRef: string): void {
  threadModelPicks = loadThreadPicks();
  threadModelPicks.delete(threadRef);
  persistPreference(THREAD_PICKS_STORAGE_KEY, JSON.stringify([...threadModelPicks]));
}

function carryModelPick(fromThreadRef: string | null, toThreadRef: string): void {
  const pick = fromThreadRef ? threadModelPicks.get(fromThreadRef) : undefined;
  if (pick) rememberThreadPick(toThreadRef, pick);
}

function persistPreference(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch (error) {
    reportHandledError("web:save_preference", error);
  }
}

export interface SkillItem {
  id?: string;
  name: string;
  description: string;
  body?: string;
  scope: string;
  shadowed?: boolean;
  editable?: boolean;
  scopeId?: string;
  status?: string;
  version?: number;
  source?: "native" | "pack";
  pack?: { packId: string; commit: string; upstreamName: string };
  assetCount?: number;
  requiredCapabilities?: string[];
  createdBy?: string;
  files?: Array<{ path: string; executable?: boolean }>;
}
interface SkillMatch {
  skill: SkillItem;
  start: number;
  end: number;
}

let skillsCache: SkillItem[] | null = null;

export function clearSkillsCache(): void {
  skillsCache = null;
}

const SLASH_TOKEN = /(^|\s)\/([a-zA-Z0-9_-]*)$/;

function slashQuery(draft: string): string | null {
  const m = SLASH_TOKEN.exec(draft);
  return m ? (m[2] ?? "") : null;
}

export interface ComposerSubmission {
  model: string;
  thinkingLevel?: string;
  fastMode?: boolean;
  modelAccount?: ModelAccount;
  attachments?: CoreAttachment[];
}

export interface ComposerOptions {
  prepareSubmit?: () => (text: string, options: ComposerSubmission, staged: Attachment[]) => Promise<void>;
  includeSideChatExcerpt?: () => boolean;
  placeholder?: string;
  preferenceKey?: string;
  runtimeAccount?: "company";
  slack?: SlackSkin;
  fire?: boolean;
}

export function createComposerSurface(ctx: ConvCtx, options: ComposerOptions = {}): ComposerSurface {
  let submitting = false;
  const loadoutKey = options.preferenceKey ? `web-ui:loadout:${options.preferenceKey}` : undefined;
  const refreshAccount = () => {
    loadoutRestored = false;
    void refreshRuntimeSelection(ctx.chat.state.scopeId, ctx.chat.state.agent ?? undefined, true);
  };
  window.addEventListener("model-account-changed", refreshAccount);
  const revalidateRuntime = () => {
    if (document.visibilityState === "visible")
      void refreshRuntimeSelection(ctx.chat.state.scopeId, ctx.chat.state.agent ?? undefined, true);
  };
  document.addEventListener("visibilitychange", revalidateRuntime);
  window.addEventListener("online", revalidateRuntime);
  let runtimeRequest = 0;
  let runtimeIdentity = "";
  let unsubscribeRuntime: (() => void) | undefined;
  let effortOverride: EffortLevel | undefined;
  let fastModeOverride: boolean | undefined;
  let restoredLoadout: LoadoutEntry | undefined;
  let loadoutRestored = false;
  let modelSelectionRevision = 0;
  let effortSelectionRevision = 0;
  let fastSelectionRevision = 0;

  function isUnsentNewChat(): boolean {
    return !options.prepareSubmit && ctx.chat.state.sessionId === null && !ctx.chat.state.agent?.state.messages.length;
  }

  function isPlainPersonalChat(): boolean {
    return (
      !options.slack &&
      !ctx.inbox &&
      !ctx.chat.state.ephemeral &&
      (ctx.chat.state.scopeId ?? "personal:").startsWith("personal:") &&
      !appEditSlug(ctx.chat.state.threadRef, appState.me?.user)
    );
  }

  function canFireAndForget(): boolean {
    return canFire() && isUnsentNewChat() && !ctx.chat.state.forkSession && isPlainPersonalChat();
  }

  function willFire(): boolean {
    return Boolean(options.fire) || fireArmed();
  }

  const botRoute = createBotRoute(
    () => {
      const agent = ctx.chat.state.agent;
      if (agent) ctx.chat.drawActiveChat(agent);
    },
    () => closeMenus(),
  );

  function canPickBot(): boolean {
    return (
      personasState.list.length > 0 &&
      isUnsentNewChat() &&
      !ctx.chat.state.forkSession &&
      isPlainPersonalChat() &&
      !willFire()
    );
  }

  function fireArmed(): boolean {
    return ctx.chat.state.fireAndForget && canFireAndForget();
  }

  const mentionAdds = createMentionAdds(
    () => ctx.chat.state,
    () => focusComposerEnd(),
  );

  function mentionsOn(): boolean {
    return (
      !options.slack &&
      !options.prepareSubmit &&
      !ctx.chat.state.ephemeral &&
      !ctx.chat.state.forkSession?.sideChat &&
      !fireArmed() &&
      !appEditSlug(ctx.chat.state.threadRef, appState.me?.user)
    );
  }

  function wired(text: string): string {
    return mentionsOn() ? mentionAdds.wire(text) : text;
  }

  function pendingAdds(): ChatMember[] {
    return mentionsOn() ? mentionAdds.pending(composerState.draft) : [];
  }

  function persistDraft(): void {
    if (!ctx.chat.state.threadRef) return;
    if (ctx.chat.state.ephemeral) return;
    saveDraft(ctx.chat.state.threadRef, composerState.draft);
    if (isUnsentNewChat()) saveDraft(newChatDraftKey(appState.me?.user), composerState.draft);
  }

  function clearActiveDraft(): void {
    if (ctx.chat.state.threadRef) clearDraft(ctx.chat.state.threadRef);
    if (!options.prepareSubmit && ctx.chat.state.sessionId === null) clearDraft(newChatDraftKey(appState.me?.user));
  }

  const composerState = {
    draft: "",
    attachments: [] as Attachment[],
    error: "",
    note: "",
    processingFiles: false,
    dragging: false,
    openMenu: null as ComposerMenu | null,
    menuQuery: "",
    slashDismissed: false,
    get effortLevel(): EffortLevel {
      const selected = currentModelOption();
      const effort =
        effortOverride ??
        (restoredLoadout?.value === selected?.value ? restoredLoadout?.effort : undefined) ??
        (defaultRuntime()?.effortLevel as EffortLevel | undefined) ??
        defaultEffortForModel(selected?.model);
      return offeredEffort(selected?.model, effort);
    },
    set effortLevel(value: EffortLevel) {
      ++effortSelectionRevision;
      effortOverride = value;
    },
    get fastMode(): boolean | undefined {
      const selected = currentModelOption();
      const fast =
        fastModeOverride ??
        (restoredLoadout?.value === selected?.value ? restoredLoadout?.fast : undefined) ??
        defaultRuntime()?.fastMode === true;
      return fast && modelSupportsFastMode(scopeKey(), selected?.model.id);
    },
    set fastMode(value: boolean | undefined) {
      ++fastSelectionRevision;
      fastModeOverride = value;
    },
    pasteView: null as { id: string; text: string; initial: string; dirty: boolean } | null,
  };

  const pastedTextIds = new Set<string>();

  const queuedRuns = new Map<string, SteeringRun[]>();
  let queuedEdit: { runId: string; threadRef: string; original: string; text: string; saving: boolean } | null = null;

  function queuedRunsFor(threadRef: string | null): SteeringRun[] {
    return (threadRef ? queuedRuns.get(threadRef) : undefined) ?? [];
  }

  function setQueuedRuns(threadRef: string, runs: SteeringRun[]): void {
    const staged = new Map(queuedRunsFor(threadRef).map((run) => [run.runId, run.attachments]));
    const kept = runs.map((run) => {
      const attachments = run.attachments ?? staged.get(run.runId);
      return attachments ? { ...run, attachments } : run;
    });
    if (kept.length) queuedRuns.set(threadRef, kept);
    else queuedRuns.delete(threadRef);
  }

  function forgetQueuedRun(threadRef: string, runId: string): void {
    setQueuedRuns(
      threadRef,
      queuedRunsFor(threadRef).filter((r) => r.runId !== runId),
    );
  }

  const steeringRuns = new Map<string, Array<SteeringRun & { ts: string }>>();

  function steeringRunsFor(threadRef: string | null, agent: Agent): SteeringRun[] {
    const steering = threadRef ? steeringRuns.get(threadRef) : undefined;
    if (!threadRef || !steering) return [];
    const settled = !agent.state.isStreaming && !ctx.chat.hasLiveRun();
    const intakes = new Set(
      agent.state.messages.flatMap((m) => {
        const { steered, ts } = m as { steered?: boolean; ts?: string };
        return steered && ts ? [ts] : [];
      }),
    );
    const waiting = settled ? [] : steering.filter((run) => !intakes.has(run.ts));
    if (waiting.length) steeringRuns.set(threadRef, waiting);
    else steeringRuns.delete(threadRef);
    return waiting;
  }

  const fileDrag = createFileDragState((dragging) => {
    composerState.dragging = dragging;
    ctx.chat.drawActiveChat();
  });
  let skillsLoading = false;
  let slashActiveIndex = 0;
  function effectiveFastMode(): boolean {
    return composerState.fastMode === true;
  }

  const formId = `composer-${crypto.randomUUID()}`;
  const form = () => ctx.chat.state.host?.querySelector<HTMLElement>(`#${formId}`) ?? null;
  const composerTextarea = () => form()?.querySelector<HTMLTextAreaElement>(".composer-input");

  function focusComposerAt(cursor?: number): void {
    requestAnimationFrame(() => {
      const input = composerTextarea();
      input?.focus({ preventScroll: true });
      if (cursor !== undefined) input?.setSelectionRange(cursor, cursor);
    });
  }

  function insertDictation(text: string): void {
    const input = composerTextarea();
    const { draft, cursor } = insertSpoken(composerState.draft, text, input ? input.selectionStart : null);
    composerState.draft = draft;
    persistDraft();
    ctx.chat.drawActiveChat();
    resizeComposer();
    focusComposerAt(cursor);
  }

  const voice = composerVoice({
    redraw: () => ctx.chat.drawActiveChat(),
    insert: insertDictation,
    focus: () => focusComposerAt(),
    restingHeight: () => {
      const rows = [".composer-input", ".composer-toolbar"].flatMap((part) => {
        const row = form()?.querySelector(part)?.getBoundingClientRect();
        return row ? [row] : [];
      });
      if (!rows.length) return 0;
      return Math.max(...rows.map((row) => row.bottom)) - Math.min(...rows.map((row) => row.top));
    },
    talkable: () => !options.prepareSubmit && !ctx.chat.state.ephemeral && Boolean(ctx.chat.state.threadRef),
    call: (onChange) =>
      createVoiceCall({
        threadRef: ctx.chat.state.threadRef!,
        scopeId: ctx.chat.state.scopeId,
        sessionId: () => ctx.chat.state.sessionId,
        modelAccount: pickedAccount,
        onChange,
      }),
  });

  function resetComposer(): void {
    composerState.draft = "";
    composerState.attachments = [];
    composerState.pasteView = null;
    pastedTextIds.clear();
    composerState.error = "";
    composerState.note = "";
    composerState.processingFiles = false;
    composerState.openMenu = null;
    slashActiveIndex = 0;
    composerState.slashDismissed = false;
    botRoute.reset();
  }

  function scopeKey(): string | null {
    return runtimeConfigKey(runtimeScopeKey(ctx.chat.state.scopeId), options.runtimeAccount);
  }

  function appEditRuntime(key = scopeKey()): RuntimeConfig["appEditRuntime"] {
    return appEditSlug(ctx.chat.state.threadRef, appState.me?.user) ? getRuntimeConfig(key)?.appEditRuntime : undefined;
  }

  function defaultRuntime(key = scopeKey()): RuntimeConfig["effective"] | undefined {
    const effective = getRuntimeConfig(key)?.effective;
    const appEdit = appEditRuntime(key);
    return appEdit && effective ? { ...effective, ...appEdit } : effective;
  }

  function defaultModelId(): ModelOptionValue {
    return appEditRuntime()?.modelId ?? defaultModelValue(scopeKey());
  }

  function currentModelOption(): ModelOption | undefined {
    const picked = ctx.chat.state.threadRef ? threadModelPicks.get(ctx.chat.state.threadRef) : undefined;
    return modelOptionFor(picked ?? defaultModelId(), scopeKey());
  }

  function pickedAccount(): ModelAccount | undefined {
    const selected = currentModelOption();
    return selected && !followsDefault() ? modelOptionAccount(selected, scopeKey()) : undefined;
  }

  function followsDefault(): boolean {
    const selected = currentModelOption();
    const threadRef = ctx.chat.state.threadRef;
    return (
      !!selected &&
      !appEditRuntime() &&
      !(threadRef && threadModelPicks.has(threadRef)) &&
      effortOverride === undefined &&
      fastModeOverride === undefined &&
      restoredLoadout?.value !== selected.value
    );
  }

  const RUNTIME_LOAD_ERROR = "Could not load runtime settings.";

  async function refreshRuntimeSelection(scopeId: string | null, agent?: Agent, refresh = false): Promise<void> {
    const request = ++runtimeRequest;
    const actualScope = runtimeScopeKey(scopeId);
    const key = runtimeConfigKey(actualScope, options.runtimeAccount);
    const identity = `${key}:${ctx.chat.state.threadRef}`;
    const changedIdentity = identity !== runtimeIdentity;
    if (changedIdentity) {
      effortOverride = undefined;
      fastModeOverride = undefined;
      restoredLoadout = undefined;
      loadoutRestored = false;
      runtimeIdentity = identity;
    }
    unsubscribeRuntime?.();
    let defaults = defaultRuntime(key);
    unsubscribeRuntime =
      key === null
        ? undefined
        : subscribeRuntimeConfig(key, () => {
            if (key !== scopeKey()) return;
            const next = defaultRuntime(key);
            if (
              (["modelId", "effortLevel", "fastMode"] as const).some((field) => defaults?.[field] !== next?.[field])
            ) {
              restoredLoadout = undefined;
              followDefault(defaults);
            }
            defaults = next;
            syncRuntimeSelection(ctx.chat.state.agent ?? undefined);
          });
    if (composerState.error === RUNTIME_LOAD_ERROR) composerState.error = "";
    syncRuntimeSelection(agent);
    const config = actualScope === null ? null : await loadRuntimeConfig(actualScope, refresh, options.runtimeAccount);
    if (request !== runtimeRequest) return;
    if (!config) composerState.error = RUNTIME_LOAD_ERROR;
    if (config && !loadoutRestored) {
      restoreLoadoutSelection();
      loadoutRestored = true;
    }
    syncRuntimeSelection(agent);
  }

  function followDefault(previous: { modelId: string } | undefined): void {
    const threadRef = ctx.chat.state.threadRef;
    const pick = threadRef ? threadModelPicks.get(threadRef) : undefined;
    const picked = pick ? modelOptionFor(pick, scopeKey()) : undefined;
    if (!threadRef || !previous || !picked) return;
    if (picked.value !== previous.modelId) return;
    forgetThreadPick(threadRef);
    effortOverride = undefined;
    fastModeOverride = undefined;
    loadoutRestored = false;
  }

  function restoreLoadoutSelection(): void {
    loadout = loadLoadout(loadoutKey);
    let selected = currentModelOption();
    const threadRef = ctx.chat.state.threadRef;
    if (selected && threadRef && !threadModelPicks.has(threadRef) && !appEditRuntime()) {
      const preferred = modelLoadoutOptions(getModelOptions(scopeKey()), loadout).find(
        (option) => presetModelId(option.value) === presetModelId(selected!.value),
      );
      if (preferred && preferred.value !== selected.value) {
        rememberThreadPick(threadRef, modelPickValue(preferred, scopeKey()));
        selected = preferred;
      }
    }
    if (!selected) return;
    const saved = loadout.find((entry) => entry.value === selected.value);
    if (!saved) return;
    const normalized = normalizeLoadoutEntry(saved, selected);
    if (threadRef && threadModelPicks.has(threadRef)) {
      effortOverride ??= normalized.effort;
      fastModeOverride ??= normalized.fast;
    } else {
      restoredLoadout = normalized;
    }
  }

  function syncRuntimeSelection(agent?: Agent): void {
    const selected = currentModelOption();
    if (agent && selected) agent.state.model = selected.model;
    ctx.chat.drawActiveChat(agent);
    if (pendingComposerFocus) focusComposerEnd();
  }

  async function changeScopeRuntime(
    change: {
      modelId?: string;
      effortLevel?: string;
      fastMode?: boolean;
      inherit?: boolean;
      keep?: boolean;
    },
    agent: Agent,
    preserveSelection = false,
  ): Promise<void> {
    if (options.prepareSubmit) {
      if (change.modelId) selectModel(change.modelId, agent);
      return;
    }
    const request = ++runtimeRequest;
    const scopeId = scopeKey();
    if (!scopeId) return;
    composerState.error = "";
    const current = preserveSelection ? currentModelOption() : undefined;
    const settings = current ? activeLoadoutEntry(current) : undefined;
    const modelRevision = modelSelectionRevision;
    const effortRevision = effortSelectionRevision;
    const fastRevision = fastSelectionRevision;
    try {
      await saveRuntimeConfig(scopeId, change);
      if (request !== runtimeRequest || scopeId !== scopeKey()) return;
      if (modelSelectionRevision === modelRevision) {
        if (current && settings) {
          if (effortSelectionRevision === effortRevision) effortOverride = settings.effort;
          if (fastSelectionRevision === fastRevision) fastModeOverride = settings.fast;
          if (ctx.chat.state.threadRef)
            rememberThreadPick(ctx.chat.state.threadRef, modelPickValue(current, scopeKey()));
          rememberActiveTweaks(current);
        } else if (
          !change.keep &&
          effortSelectionRevision === effortRevision &&
          fastSelectionRevision === fastRevision
        ) {
          clearChatSelection();
        }
      }
      syncRuntimeSelection(agent);
      placeLoadout();
    } catch (e) {
      if (request !== runtimeRequest || scopeId !== scopeKey()) return;
      composerState.error = errMessage(e, "Could not update the scope default.");
      ctx.chat.drawActiveChat(agent);
    }
  }

  function attachmentStrip(agent: Agent): TemplateResult | typeof nothing {
    return composerState.attachments.length
      ? html`
          <div class="attachment-strip">
            ${repeat(
              composerState.attachments,
              (a) => a.id,
              (a) => html`
                <span class=${stagedMedia(a) ? "file-chip composer-image" : "file-chip"}>
                  ${stagedThumb(a)}
                  ${
                    pastedTextIds.has(a.id)
                      ? html`
                          <button
                            type="button"
                            class="chip-open"
                            aria-label="View pasted text"
                            ${tip("View pasted text")}
                            @click=${() => openPasteView(a.id, agent)}
                          >
                            ${icon(FileText, 14)}
                            <span>${pasteChipLabel(a.extractedText?.length ?? 0)}</span>
                          </button>
                        `
                      : html`${stagedMedia(a) ? nothing : icon(Paperclip, 14)}<span dir="auto" title=${a.fileName}
                            >${a.fileName}</span
                          >`
                  }
                  <button
                    type="button"
                    class="chip-x"
                    aria-label="Remove attachment"
                    ${tip("Remove")}
                    @click=${() => removeAttachment(a.id, agent)}
                  >
                    ${icon(X, 13)}
                  </button>
                </span>
              `,
            )}
          </div>
        `
      : nothing;
  }

  function allowsFileAttachments(): boolean {
    return !impersonating() && !isLinkedRootConversation(ctx.chat.state.forkSession);
  }

  function composerForm(agent: Agent, header: TemplateResult | typeof nothing = nothing): TemplateResult {
    if (impersonating()) {
      const approvals = ctx.chat.activePendingApprovals();
      return html`<div class="composer-wrap">
        ${header} ${approvals.length ? composerApprovalPanel(approvals) : nothing}
        ${composerState.error ? html`<div class="composer-error inline">${composerState.error}</div>` : nothing}
        <div class="composer-note inline" role="status">You can’t send messages while impersonating.</div>
      </div>`;
    }
    const slack = options.slack;
    const activeRuntimeConfig = getRuntimeConfig(scopeKey());
    const selectedModel = currentModelOption();
    if (!selectedModel && !slack) {
      const pausedApprovals = ctx.chat.activePendingApprovals();
      const selected =
        (ctx.chat.state.threadRef ? threadModelPicks.get(ctx.chat.state.threadRef) : undefined) ?? defaultModelId();
      return html`<div class="composer-wrap">
        ${header} ${pausedApprovals.length ? composerApprovalPanel(pausedApprovals) : nothing}
        <p role="status">
          ${composerState.error || activeRuntimeConfig?.unavailableReason || "Selected model is unavailable. Choose a replacement to continue."}
          ${selected}
        </p>
        <label
          >Replacement model
          ${fieldSelect({
            ariaLabel: "Replacement model",
            value: "",
            options: html`<option value="" selected>Select a model…</option>
              ${getModelOptions(scopeKey()).map((option) => html`<option value=${option.value}>${option.label}${option.source ? ` · ${option.source}` : ""}</option>`)}`,
            onChange: async (value) => {
              const option = modelOptionFor(value, scopeKey());
              if (!option) return;
              if (option.account) return selectModel(value, agent);
              await changeScopeRuntime({ modelId: option.model.id }, agent);
              if (getRuntimeConfig(scopeKey())?.effective.modelId === option.model.id) selectModel(value, agent);
            },
          })}
        </label>
        <button type="button" @click=${() => void refreshRuntimeSelection(ctx.chat.state.scopeId, agent, true)}>
          Refresh models
        </button>
      </div>`;
    }
    const approvalPauses = ctx.chat.activePendingApprovals().filter((a) => !settling.has(a.requestId));
    const docked = dockedApprovals(agent);
    const runtimePending = !slack && activeRuntimeConfig === null;
    const inputBlocked = runtimePending || ctx.chat.state.resolvingApprovals.size > 0;
    const attachingDisabled = inputBlocked;
    const label =
      options.placeholder ??
      (appEditSlug(ctx.chat.state.threadRef, appState.me?.user) ? "Describe a change…" : "Ask anything");
    let placeholder = label;
    if (inputBlocked) placeholder = runtimePending ? "Loading runtime…" : "Sending your decision…";
    else if (declinedByReply(docked).length) placeholder = "Or say what to change";
    else if (agent.state.isStreaming) placeholder = workingPlaceholder(agent);
    suggestedNext = inputBlocked || docked.length ? null : nextPromptFor(agent);
    if (suggestedNext) placeholder = suggestedNext;
    let composerNotice: TemplateResult | typeof nothing = nothing;
    if (composerState.processingFiles) {
      composerNotice = html`<div class="composer-note">Preparing files...</div>`;
    } else if (!approvalPauses.length && runtimePending) {
      composerNotice = composerState.error
        ? html`<div class="composer-error">
            ${composerState.error}
            <button type="button" @click=${() => void refreshRuntimeSelection(ctx.chat.state.scopeId, agent, true)}>
              Retry
            </button>
          </div>`
        : html`<div class="composer-note">Loading runtime settings…</div>`;
    } else if (composerState.error) {
      composerNotice = html`<div class="composer-error">${composerState.error}</div>`;
    } else if (composerState.note) {
      composerNotice = html`<div class="composer-note">${composerState.note}</div>`;
    }

    const compact = Boolean(ctx.pane) || isCompactLayout();
    let runtimeControls: TemplateResult | typeof nothing = nothing;
    if (selectedModel && !slack) {
      const turnRuntime = ctx.chat.turnRuntime();
      const routed =
        turnRuntime?.change && !switchedDefault(turnRuntime) && turnRuntime.modelId !== selectedModel.model.id
          ? turnRuntime
          : undefined;
      runtimeControls = modelPicker.render(agent, selectedModel, inputBlocked, routed);
    }
    return html`
      <form
        id=${formId}
        class="composer-wrap ${compact ? "compact" : ""} ${docked.length ? "has-approval" : ""} ${voice.active() ? "voice-active" : ""}"
        @submit=${(e: Event) => submitComposer(e, agent)}
        @keydown=${(e: KeyboardEvent) => composerShortcut(e, agent, inputBlocked)}
      >
        ${header} ${slack ? slackHint(slack) : nothing} ${slashMenu(agent)}
        ${
          !options.prepareSubmit && activeRuntimeConfig?.upgradeAvailable
            ? html`<div class="runtime-upgrade">
                <span
                  >The org now recommends
                  ${modelOptionFor(activeRuntimeConfig.orgDefault.modelId, scopeKey())?.buttonLabel ?? activeRuntimeConfig.orgDefault.modelId}.</span
                >
                <button
                  type="button"
                  @click=${() => changeScopeRuntime({ modelId: activeRuntimeConfig!.orgDefault.modelId }, agent)}
                >
                  Upgrade
                </button>
                <button type="button" @click=${() => changeScopeRuntime({ keep: true }, agent)}>Keep mine</button>
                <button type="button" @click=${() => changeScopeRuntime({ inherit: true }, agent)}>
                  Inherit future defaults
                </button>
              </div>`
            : nothing
        }
        ${attachmentStrip(agent)}
        ${approvalPauses.length ? composerApprovalPanel(approvalPauses, docked.length > 0) : nothing}
        ${!approvalPauses.length && receipt ? approvalReceipt(receipt) : nothing}
        ${composerInput({
          value: composerState.draft,
          placeholder,
          disabled: inputBlocked,
          ...(slack
            ? slackInput(slack)
            : {
                label,
                description: placeholder === label ? undefined : placeholder,
                mentions: mentionsOn() ? mentionAdds.source : undefined,
              }),
          onInput: (e) => onDraftInput(e, agent),
          onKeydown: (e) => onComposerKeydown(e, agent),
          onPaste: (e) => void onComposerPaste(e, agent),
        })}
        <div class="composer-toolbar">
          <div class="composer-left">
            ${
              allowsFileAttachments()
                ? html`
                    <input
                      class="file-input"
                      type="file"
                      multiple
                      hidden
                      ?disabled=${attachingDisabled}
                      @change=${(e: Event) => void onFilesSelected(e, agent)}
                    />
                    <button
                      class="icon-btn composer-attach"
                      type="button"
                      aria-label="Attach files"
                      ${tip("Attach files")}
                      ?disabled=${attachingDisabled}
                      @click=${() => pickFiles()}
                    >
                      ${icon(Paperclip, 18)}
                    </button>
                  `
                : nothing
            }
            ${runtimeControls}
          </div>
          <div class="composer-right">${voice.buttons(inputBlocked)}${sendControls(agent)}</div>
        </div>
        ${voice.panel()} ${composerNotice} ${voice.notice()} ${canPickBot() ? botRoute.notice() : nothing}
      </form>
      ${pasteViewDialog(agent)}
    `;
  }

  function pasteViewDialog(agent: Agent): TemplateResult | typeof nothing {
    const view = composerState.pasteView;
    if (!view) return nothing;
    return html`
      <div
        class="project-dialog-backdrop"
        @click=${(e: MouseEvent) => e.target === e.currentTarget && closePasteView(agent)}
        @keydown=${(e: KeyboardEvent) => {
          if (e.key !== "Escape") return;
          e.preventDefault();
          closePasteView(agent);
        }}
      >
        <div class="project-dialog paste-dialog" role="dialog" aria-modal="true" aria-labelledby="paste-dialog-title">
          <div class="project-dialog-head">
            <div><h2 id="paste-dialog-title">Pasted text</h2></div>
            <button
              class="chip-x"
              type="button"
              aria-label="Close"
              ${tip("Close")}
              @click=${() => closePasteView(agent)}
            >
              ${icon(X, 16)}
            </button>
          </div>
          <textarea
            class="paste-dialog-text"
            dir="auto"
            @input=${(e: InputEvent) => {
              view.text = (e.currentTarget as HTMLTextAreaElement).value;
              view.dirty = true;
            }}
          >
  ${view.initial}</textarea>
          <div class="project-dialog-actions">
            <button class="btn" type="button" @click=${() => removeAttachment(view.id, agent)}>Remove</button>
            <button class="btn" type="button" @click=${() => insertPasteIntoDraft(agent)}>Insert into message</button>
            <button class="btn primary" type="button" @click=${() => closePasteView(agent)}>Done</button>
          </div>
        </div>
      </div>
    `;
  }

  function openPasteView(id: string, agent: Agent): void {
    const attachment = composerState.attachments.find((a) => a.id === id);
    if (!attachment) return;
    const text = attachment.extractedText ?? base64ToText(attachment.content);
    composerState.pasteView = { id, text, initial: text, dirty: false };
    ctx.chat.drawActiveChat(agent);
    requestAnimationFrame(() => ctx.chat.state.host?.querySelector<HTMLTextAreaElement>(".paste-dialog-text")?.focus());
  }

  function closePasteView(agent: Agent): void {
    const view = composerState.pasteView;
    if (!view) return;
    const attachment = composerState.attachments.find((a) => a.id === view.id);
    if (attachment && view.dirty) {
      const bytes = new TextEncoder().encode(view.text);
      attachment.content = bytesToBase64(bytes);
      attachment.size = bytes.length;
      attachment.extractedText = view.text;
    }
    composerState.pasteView = null;
    ctx.chat.drawActiveChat(agent);
  }

  function insertPasteIntoDraft(agent: Agent): void {
    const view = composerState.pasteView;
    if (!view) return;
    const ta = composerTextarea();
    const { draft, cursor } = insertIntoDraft(composerState.draft, view.text, ta ? ta.selectionStart : null);
    composerState.draft = draft;
    persistDraft();
    composerState.pasteView = null;
    removeAttachment(view.id, agent);
    resizeComposer();
    focusComposerAt(cursor);
  }

  function sendButton(label: string, glyph: IconNode = ctx.chat.state.ephemeral ? Ghost : ArrowUp): TemplateResult {
    if (willFire()) return fireButton();
    return html`<button
      class="send-btn"
      type="submit"
      aria-label=${label}
      ${tip(label)}
      ?disabled=${live(!composerCanSend())}
    >
      ${icon(glyph, 16)}
    </button>`;
  }

  function fireButton(): TemplateResult {
    return html`<button
      class="send-btn fire-btn"
      type="submit"
      aria-label=${FIRE_AND_FORGET}
      ${tip(FIRE_AND_FORGET)}
      ?disabled=${!composerCanSend()}
    >
      ${icon(ChevronsUp, 16)}
    </button>`;
  }

  function sendControls(agent: Agent): TemplateResult {
    const docked = dockedApprovals(agent);
    if (docked.length && !composerState.draft.trim() && !composerState.attachments.length) {
      const scope = scopeFor(docked);
      const label = approveLabel(docked.length, scope);
      return html`<button class="send-btn ac-confirm" type="submit" ?disabled=${!readyToSend()} aria-label=${label}>
        <span class="ac-confirm-full">${label}</span
        ><span class="ac-confirm-short">${approveLabel(docked.length, scope, true)}</span
        ><kbd aria-hidden="true">${approveKey}</kbd>
      </button>`;
    }
    const declining = declinedByReply(docked);
    if (declining.length)
      return html`<button class="send-btn ac-confirm ac-decline" type="submit" ?disabled=${!composerCanSend()}>
        <span>${declining.length > 1 ? `Decline all ${declining.length}, send reply` : "Decline, send reply"}</span
        ><kbd aria-hidden="true">↵</kbd>
      </button>`;
    if (!agent.state.isStreaming) {
      const picking = canPickBot();
      const bot = picking ? botRoute.target() : null;
      const send = options.slack ? "Send to Slack" : "Send";
      return html`${picking ? botRoute.button() : nothing}${sendButton(bot ? `Send to ${bot.name}` : send)}`;
    }
    if (ctx.chat.isStopping())
      return html`
        <button class="stop-btn" type="button" aria-label="Stopping…" disabled>${icon(Square, 16)}</button>
        ${sendButton("Send")}
      `;
    const steer = willSteer(agent, flipHeld);
    return html`
      <button class="stop-btn" type="button" aria-label="Stop" ${tip("Stop")} @click=${() => stopStreaming(agent)}>
        ${icon(Square, 16)}
      </button>
      ${sendButton(sendWhileWorkingLabel(agent, steer), steer ? CornerDownRight : ListEnd)}
    `;
  }

  function willSteer(agent: Agent, flip: boolean): boolean {
    return alwaysSteer() !== flip && canSteer(agent);
  }

  const approveKey = `${modKey}↵`;

  function sendWhileWorkingLabel(agent: Agent, steer: boolean): string {
    const action = steer ? "Steer the running task" : "Queue for after this turn";
    if (!canSteer(agent) || flipHeld) return action;
    return `${action} ${flipHint(steer)}`;
  }

  function flipHint(steer: boolean): string {
    return `(${modKey}↵ to ${steer ? "queue" : "steer"})`;
  }

  function workingPlaceholder(agent: Agent): string {
    if (!canSteer(agent)) return "Queue a message for after this turn…";
    const steer = willSteer(agent, flipHeld);
    const action = steer ? "Steer the running task…" : "Queue a message for after this turn…";
    return flipHeld ? action : `${action} ${flipHint(steer)}`;
  }

  let flipHeld = false;
  const stopTrackingFlip = onModifierHeld((held) => {
    flipHeld = held;
    const agent = ctx.chat.state.agent;
    if (agent && canSteer(agent)) ctx.chat.drawActiveChat(agent);
  });

  function canSteer(agent: Agent): boolean {
    return (
      !isLinkedRootConversation(ctx.chat.state.forkSession) &&
      agent.state.isStreaming &&
      !ctx.chat.isStopping() &&
      ctx.chat.hasLiveRun()
    );
  }

  function queuedStrip(agent: Agent): TemplateResult | typeof nothing {
    const threadRef = ctx.chat.state.threadRef;
    const queued = queuedRunsFor(threadRef).filter((q) => !pendingSteers.has(q.runId));
    if (queuedEdit?.threadRef === ctx.chat.state.threadRef && !queued.some((q) => q.runId === queuedEdit?.runId))
      queued.push({ runId: queuedEdit.runId, text: queuedEdit.original });
    if (!queued.length) return nothing;
    const steerable = canSteer(agent);
    const steerTip = (): string => {
      if (steerable) return "Steer the running task with this instead of waiting";
      return "Nothing running can take this. It will go out as its own turn";
    };
    return html`
      <div class="queued-strip" role="list" aria-label="Queued messages">
        ${queued.map((q) =>
          queuedEdit?.runId === q.runId && queuedEdit.threadRef === ctx.chat.state.threadRef
            ? html` <div class="queued-chip queued-editing" role="listitem">
                <textarea
                  class="queued-edit-input"
                  ${emojiCompletion(queuedEdit.text, undefined, customEmojiRows)}
                  aria-label="Edit queued message"
                  rows="3"
                  .value=${live(queuedEdit.text)}
                  ?disabled=${queuedEdit.saving}
                  @input=${(event: Event) => {
                    if (queuedEdit) queuedEdit.text = (event.target as HTMLTextAreaElement).value;
                  }}
                  @keydown=${(event: KeyboardEvent) => {
                    if (event.isComposing || queuedEdit?.saving) return;
                    if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      cancelQueuedEdit(agent);
                    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                      event.preventDefault();
                      event.stopPropagation();
                      void saveQueuedEdit(agent);
                    }
                  }}
                ></textarea>
                <button
                  type="button"
                  class="queued-steer"
                  aria-keyshortcuts="Control+Enter Meta+Enter"
                  ?disabled=${queuedEdit.saving}
                  @click=${() => void saveQueuedEdit(agent)}
                >
                  Save
                </button>
                <button
                  type="button"
                  class="queued-steer"
                  ?disabled=${queuedEdit.saving}
                  @click=${() => cancelQueuedEdit(agent)}
                >
                  Cancel
                </button>
              </div>`
            : html`
                <div class="queued-chip" role="listitem">
                  <span class="queued-tag">Queued</span>
                  <span class="queued-text" dir="auto" ${tip(q.text || "Files, no text")}
                    >${q.text || (q.hasAttachments ? "(files)" : "")}</span
                  >
                  ${
                    impersonating()
                      ? nothing
                      : html`${
                            isLinkedRootConversation(ctx.chat.state.forkSession)
                              ? nothing
                              : html`<button
                                  type="button"
                                  class="queued-steer"
                                  ?disabled=${!steerable}
                                  ${tip(steerTip())}
                                  @click=${() => void steerQueued(agent, q)}
                                >
                                  ${icon(CornerDownRight, 13)}<span>Steer</span>
                                </button>`
                          }
                          <button
                            type="button"
                            class="queued-steer"
                            aria-label="Edit queued message"
                            @click=${() => {
                              const edit = (queuedEdit = {
                                runId: q.runId,
                                threadRef: ctx.chat.state.threadRef!,
                                original: q.text,
                                text: q.text,
                                saving: false,
                              });
                              ctx.chat.drawActiveChat(agent);
                              requestAnimationFrame(() => {
                                if (
                                  queuedEdit !== edit ||
                                  ctx.chat.state.threadRef !== edit.threadRef ||
                                  ctx.chat.state.agent !== agent
                                )
                                  return;
                                const input =
                                  ctx.chat.state.host?.querySelector<HTMLTextAreaElement>(".queued-edit-input");
                                input?.focus();
                                input?.setSelectionRange(input.value.length, input.value.length);
                              });
                            }}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            class="chip-x"
                            aria-label="Remove queued message"
                            ${tip("Remove")}
                            @click=${() => void removeQueued(agent, q)}
                          >
                            ${icon(X, 13)}
                          </button>`
                  }
                </div>
              `,
        )}
      </div>
    `;
  }

  let receipt: ApprovalReceipt | null = null;
  let receiptTimer: ReturnType<typeof setTimeout> | undefined;
  const settling = new Set<string>();

  const widened = new Map<string, GrantScope>();
  const cardKey = (approvals: PendingApproval[]): string => approvals.map((a) => a.requestId).join(" ");

  function scopeFor(approvals: PendingApproval[]): GrantScope {
    const scope = widened.get(cardKey(approvals));
    return scope && offeredScopes(approvals).includes(scope) ? scope : "once";
  }

  function showReceipt(
    verdict: ApprovalReceipt["verdict"],
    approvals: PendingApproval[],
    scope: GrantScope = "once",
  ): void {
    const first = approvals[0];
    const text =
      approvals.length === 1 && first ? approvalHeading(first, approvalCall(first)) : `${approvals.length} calls`;
    receipt = { key: Date.now(), verdict, scope, text };
    clearTimeout(receiptTimer);
    receiptTimer = setTimeout(() => {
      receipt = null;
      ctx.chat.drawActiveChat();
    }, 2600);
  }

  function dockedApprovals(agent: Agent | null = ctx.chat.state.agent): PendingApproval[] {
    if (!agent || agent.state.isStreaming || options.prepareSubmit || voice.active()) return [];
    return ctx.chat.activePendingApprovals().filter((a) => !settling.has(a.requestId));
  }

  async function decideEach(
    approvals: PendingApproval[],
    approved: boolean,
    scope: GrantScope = "once",
  ): Promise<void> {
    const resolving = ctx.chat.state.resolvingApprovals;
    widened.delete(cardKey(approvals));
    for (const a of approvals) settling.add(a.requestId);
    composerState.error = "";
    try {
      let left = [...approvals.filter((a) => a.subagent), ...approvals.filter((a) => !a.subagent)];
      for (let first = left.shift(); first; first = left.shift()) {
        if (resolving.has(first.requestId)) continue;
        const together = ctx.chat.decidedTogether;
        const also = together(first) ? left.filter(together).map((a) => a.requestId) : [];
        left = left.filter((a) => !also.includes(a.requestId));
        const submitted = ctx.chat.resolveCommandApproval({
          requestId: first.requestId,
          approved,
          ...(approved ? { scope } : {}),
          ...(also.length ? { also } : {}),
        });
        for (const id of [first.requestId, ...also]) settling.delete(id);
        await submitted;
      }
    } finally {
      for (const a of approvals) settling.delete(a.requestId);
      ctx.chat.drawActiveChat();
    }
  }

  function composerApprovalPanel(approvals: PendingApproval[], docked = false): TemplateResult {
    const resolving = ctx.chat.state.resolvingApprovals;
    const busy = resolving.size > 0;
    const decide = (decision: ApprovalAnswer): void => {
      if (resolving.has(decision.requestId)) return;
      widened.delete(cardKey(approvals));
      const target = approvals.filter((a) => a.requestId === decision.requestId);
      if (docked && approvals.length === 1) showReceipt(decision.approved ? "approved" : "declined", target);
      composerState.error = "";
      void ctx.chat.resolveCommandApproval(decision);
    };
    const scope = scopeFor(approvals);
    return html`<div class="composer-approval-panel ${docked ? "docked" : ""}">
      ${approvalCard(approvals, {
        viewOnly: impersonating(),
        docked,
        typing: docked && !!composerState.draft.trim() && declinedByReply(approvals).length > 0,
        busy,
        scope,
        setScope: (next) => {
          widened.set(cardKey(approvals), next);
          ctx.chat.drawActiveChat();
        },
        decide,
        approveAll: () => {
          if (docked) showReceipt("approved", approvals, scope);
          void decideEach(approvals, true, scope);
        },
        declineAll: () => declineCard(approvals, docked),
      })}
    </div>`;
  }

  function declinedByReply(approvals: PendingApproval[]): PendingApproval[] {
    return approvals.filter((a) => a.blocksInput !== false);
  }

  function approveDocked(approvals: PendingApproval[]): void {
    const scope = scopeFor(approvals);
    showReceipt("approved", approvals, scope);
    void decideEach(approvals, true, scope);
  }

  function declineCard(approvals: PendingApproval[], docked = true): void {
    if (docked) showReceipt("declined", approvals);
    void decideEach(approvals, false).then(focusComposerEnd);
  }

  function declineOnSend(agent: Agent, approvals: PendingApproval[]): void {
    const ids = new Set(approvals.map((a) => a.requestId));
    for (const message of agent.state.messages) {
      const work = (message as AssistantWork).work;
      if (work?.pendingApprovals) work.pendingApprovals = work.pendingApprovals.filter((a) => !ids.has(a.requestId));
    }
    ctx.chat.state.declineApprovalsOnSend = true;
    showReceipt("declined", approvals);
  }

  let loadout = loadLoadout(loadoutKey);
  const modelPicker = createModelPicker<Agent>({
    host: form,
    redraw: () => ctx.chat.drawActiveChat(),
    scopeKey,
    state: composerState,
    presets: {
      entries: seededLoadout,
      save: (entries) => {
        loadout = entries;
        saveLoadout(entries, loadoutKey);
      },
      add: addLoadoutEntry,
      removesSelected: true,
    },
    activeEntry: activeLoadoutEntry,
    apply: applyLoadout,
    selectEffort,
    toggleFastMode,
    effectiveFastMode,
    changeDefault: changeScopeRuntime,
    showDefaultAction: !options.prepareSubmit,
    showInheritAction: !options.prepareSubmit,
  });
  const placeLoadout = modelPicker.place;

  function activeLoadoutEntry(selected: ModelOption): LoadoutEntry {
    return {
      value: selected.value,
      effort: composerState.effortLevel,
      fast: modelSupportsFastMode(scopeKey(), selected.model.id) && effectiveFastMode(),
    };
  }

  function normalizeLoadoutEntry(entry: LoadoutEntry, option: ModelOption): LoadoutEntry {
    return {
      value: option.value,
      effort: offeredEffort(option.model, entry.effort, defaultEffortForModel(option.model)),
      fast: entry.fast && modelSupportsFastMode(scopeKey(), option.model.id),
    };
  }

  function seededLoadout(selected: ModelOption): LoadoutEntry[] {
    const latest = loadLoadout(loadoutKey);
    if (latest.length) loadout = latest;
    const active = activeLoadoutEntry(selected);
    if (!loadout.length) {
      loadout = [active];
      const other = getModelOptions(scopeKey()).find(
        (option) => option.model.id !== selected.model.id && option.model.provider !== selected.model.provider,
      );
      if (other) loadout.push({ value: other.value, effort: defaultEffortForModel(other.model), fast: false });
    }
    const saved = loadout.map((entry) => ({
      ...entry,
      value: modelOptionFor(entry.value, scopeKey())?.value ?? entry.value,
    }));
    return reconcileLoadout(saved, getModelOptions(scopeKey()), active).map((entry) =>
      normalizeLoadoutEntry(entry, modelOptionFor(entry.value, scopeKey())!),
    );
  }

  function rememberActiveTweaks(selected: ModelOption): void {
    loadout = upsertLoadout(seededLoadout(selected), activeLoadoutEntry(selected));
    saveLoadout(loadout, loadoutKey);
  }

  function applyLoadout(entry: LoadoutEntry, agent: Agent): void {
    const option = modelOptionFor(entry.value, scopeKey());
    if (!option) return;
    const previous = currentModelOption();
    if (previous) rememberActiveTweaks(previous);
    const wasOpen = composerState.openMenu === "loadout";
    selectModel(entry.value, agent);
    const normalized = normalizeLoadoutEntry(entry, option);
    composerState.effortLevel = normalized.effort;
    composerState.fastMode = normalized.fast;
    loadout = upsertLoadout(loadout, activeLoadoutEntry(option));
    saveLoadout(loadout, loadoutKey);
    modelPicker.resetSection();
    composerState.openMenu = wasOpen ? "loadout" : null;
    ctx.chat.drawActiveChat(agent);
    placeLoadout();
  }

  function composerShortcut(e: KeyboardEvent, agent: Agent, disabled: boolean): void {
    if (disabled || e.defaultPrevented || !e.metaKey) return;
    if (e.shiftKey && e.code === "KeyE") {
      e.preventDefault();
      toggleFastMode(agent);
    }
  }

  function addLoadoutEntry(option: ModelOption, agent: Agent): void {
    if (!currentModelOption()) return;
    applyLoadout({ value: option.value, effort: defaultEffortForModel(option.model), fast: false }, agent);
    composerState.menuQuery = "";
  }

  function matchSkills(query: string, skills: SkillItem[]): SkillMatch[] {
    const q = query.toLowerCase();
    if (!q) return skills.map((skill) => ({ skill, start: -1, end: -1 }));
    const out: SkillMatch[] = [];
    for (const skill of skills) {
      const at = skill.name.toLowerCase().indexOf(q);
      if (at >= 0) out.push({ skill, start: at, end: at + q.length });
    }
    return out.sort((a, b) => a.start - b.start || a.skill.name.localeCompare(b.skill.name));
  }

  function currentSlashMenu(): { open: boolean; loading: boolean; matches: SkillMatch[] } {
    const query = options.slack ? null : slashQuery(composerState.draft);
    if (query === null || composerState.slashDismissed) return { open: false, loading: false, matches: [] };
    const loading = skillsLoading;
    const matches = skillsCache ? matchSkills(query, skillsCache) : [];
    return { open: loading || matches.length > 0, loading, matches };
  }

  function clampedActive(matchCount: number): number {
    return Math.max(0, Math.min(slashActiveIndex, matchCount - 1));
  }

  async function loadSkills(agent: Agent): Promise<void> {
    if (skillsLoading || skillsCache !== null) return;
    skillsLoading = true;
    ctx.chat.drawActiveChat(agent);
    try {
      const r = await api<{ skills: SkillItem[] }>("/api/skills");
      skillsCache = r.skills ?? [];
    } catch (error) {
      reportHandledError("web:skills_fetch", error);
    } finally {
      skillsLoading = false;
      if (agent === ctx.chat.state.agent) ctx.chat.drawActiveChat(agent);
    }
  }

  function acceptSkill(skill: SkillItem, agent: Agent): void {
    composerState.draft = composerState.draft.replace(SLASH_TOKEN, (_m, pre: string) => `${pre}/${skill.name} `);
    persistDraft();
    slashActiveIndex = 0;
    composerState.slashDismissed = false;
    ctx.chat.drawActiveChat(agent);
    focusComposerEnd();
  }

  function fillSuggestedPrompt(prompt: string, agent: Agent): boolean {
    if (
      agent !== ctx.chat.state.agent ||
      agent.state.isStreaming ||
      composerState.draft ||
      composerState.attachments.length ||
      composerState.processingFiles
    )
      return false;
    composerState.draft = prompt;
    composerState.error = "";
    persistDraft();
    ctx.chat.drawActiveChat(agent);
    focusComposerEnd();
    return true;
  }

  let pendingComposerFocus = false;
  let suggestedNext: string | null = null;

  function nextPromptFor(agent: Agent): string | null {
    const sessionId = ctx.chat.state.sessionId;
    const messages = agent.state.messages;
    const last = messages.at(-1);
    if (!sessionId || options.prepareSubmit || last?.role !== "assistant" || composerState.attachments.length)
      return null;
    if (agent.state.isStreaming || ctx.chat.hasLiveRun()) return null;
    const replyKey = `${ctx.chat.state.transcriptAnchorSeq}:${messages.length}:${(last as { ts?: string }).ts ?? ""}`;
    return nextPromptSuggestion(sessionId, replyKey, () => {
      if (agent === ctx.chat.state.agent && !composerState.draft) ctx.chat.drawActiveChat(agent);
    });
  }

  function focusComposerEnd(): void {
    const focus = () => {
      const ta = composerTextarea();
      if (!ta) return false;
      if (ta.disabled) {
        pendingComposerFocus = true;
        return true;
      }
      pendingComposerFocus = false;
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(ta.value.length, ta.value.length);
      return true;
    };
    if (!focus()) requestAnimationFrame(focus);
  }

  function closeSlashMenu(agent: Agent): void {
    composerState.slashDismissed = true;
    ctx.chat.drawActiveChat(agent);
  }

  function slashMenu(agent: Agent): TemplateResult | typeof nothing {
    const slash = currentSlashMenu();
    if (!slash.open) return nothing;
    if (slash.loading && slash.matches.length === 0) {
      return html`<div class="slash-popover">
        <div class="menu-title">Skills</div>
        <div class="slash-empty">Loading skills…</div>
      </div>`;
    }
    const active = clampedActive(slash.matches.length);
    return html`
      <div class="slash-popover" role="listbox" aria-label="Skills">
        <div class="menu-title">Skills</div>
        ${slash.matches.map((m, i) => slashRow(m, i === active, agent))}
      </div>
    `;
  }

  function slashRow(m: SkillMatch, active: boolean, agent: Agent): TemplateResult {
    return html`
      <button
        type="button"
        role="option"
        aria-selected=${active ? "true" : "false"}
        class="slash-option ${active ? "active" : ""}"
        ${tip(m.skill.description)}
        @mousedown=${(e: Event) => e.preventDefault()}
        @click=${() => acceptSkill(m.skill, agent)}
      >
        <span class="slash-icon">${icon(Box, 16)}</span>
        <span class="slash-name">${highlightName(m)}</span>
        <span class="slash-desc">${m.skill.description}</span>
        <span class="slash-scope">${scopeBadge(m.skill.scope)}</span>
      </button>
    `;
  }

  function highlightName(m: SkillMatch): TemplateResult {
    const { name } = m.skill;
    if (m.start < 0 || m.end <= m.start) return html`${name}`;
    return html`${name.slice(0, m.start)}<b>${name.slice(m.start, m.end)}</b>${name.slice(m.end)}`;
  }

  function scopeBadge(scope: string): string {
    return scope ? scope.charAt(0).toUpperCase() + scope.slice(1) : "";
  }

  function submitComposer(e: Event, agent: Agent): void {
    e.preventDefault();
    void sendPrompt(agent, flipHeld, false);
  }

  function onDraftInput(e: InputEvent, agent: Agent): void {
    const wasEmpty = !composerState.draft;
    composerState.draft = (e.currentTarget as HTMLTextAreaElement).value;
    persistDraft();
    const hadError = Boolean(composerState.error);
    composerState.error = "";
    composerState.note = "";
    composerState.slashDismissed = false;
    slashActiveIndex = 0;
    const armed = !options.slack && slashQuery(composerState.draft) !== null;
    if (armed && skillsCache === null && !skillsLoading) void loadSkills(agent);
    const popoverShown = Boolean(form()?.querySelector(".slash-popover"));
    if (
      armed ||
      popoverShown ||
      hadError ||
      ((Boolean(appState.me?.suggestedActivities?.length) || dockedApprovals(agent).length > 0) &&
        wasEmpty !== !composerState.draft)
    ) {
      ctx.chat.drawActiveChat(agent);
      return;
    }
    syncComposerControls(agent);
    resizeComposer();
  }

  function composerCanSend(): boolean {
    return (
      Boolean(composerState.draft.trim() || composerState.attachments.length || dockedApprovals().length) &&
      readyToSend()
    );
  }

  function readyToSend(): boolean {
    if (impersonating()) return false;
    if (options.slack) return !composerState.processingFiles && !submitting;
    if (!currentModelOption()) return false;
    return (
      !composerState.processingFiles &&
      !submitting &&
      getRuntimeConfig(scopeKey()) !== null &&
      ctx.chat.state.resolvingApprovals.size === 0
    );
  }

  function syncComposerControls(agent: Agent): void {
    if (!ctx.chat.state.host || agent !== ctx.chat.state.agent) return;
    const send = form()?.querySelector<HTMLButtonElement>(".send-btn");
    if (send) send.disabled = !composerCanSend();
  }

  function clearComposerDom(agent: Agent): void {
    if (!ctx.chat.state.host || agent !== ctx.chat.state.agent) return;
    const input = composerTextarea();
    if (input) {
      input.value = "";
      input.style.height = "auto";
      input.style.overflowY = "hidden";
      input.scrollTop = 0;
    }
    const send = form()?.querySelector<HTMLButtonElement>(".send-btn");
    if (send) send.disabled = true;
  }

  function onComposerKeydown(e: KeyboardEvent, agent: Agent): void {
    if (imeComposing(e)) return;
    const slash = currentSlashMenu();
    if (slash.open) {
      if (e.key === "Escape") {
        e.preventDefault();
        return closeSlashMenu(agent);
      }
      if (slash.matches.length) {
        const count = slash.matches.length;
        if (e.key === "ArrowDown") {
          e.preventDefault();
          slashActiveIndex = (clampedActive(count) + 1) % count;
          return ctx.chat.drawActiveChat(agent);
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          slashActiveIndex = (clampedActive(count) - 1 + count) % count;
          return ctx.chat.drawActiveChat(agent);
        }
        if (!e.shiftKey && (e.key === "Enter" || e.key === "Tab")) {
          e.preventDefault();
          return acceptSkill(slash.matches[clampedActive(count)]!.skill, agent);
        }
      } else if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        return;
      }
    }
    const docked = e.key === "Escape" && !e.defaultPrevented && !composerState.openMenu ? dockedApprovals(agent) : [];
    if (docked.length) {
      e.preventDefault();
      return declineCard(docked);
    }
    if (e.key === "Tab" && !e.shiftKey && !composerState.draft && suggestedNext) {
      e.preventDefault();
      fillSuggestedPrompt(suggestedNext, agent);
      return;
    }
    if (e.key !== "Enter" || e.shiftKey) return;
    e.preventDefault();
    void sendPrompt(agent, e.metaKey || e.ctrlKey, true);
  }

  function stopStreaming(agent: Agent): void {
    composerState.error = "";
    void ctx.chat.stopLiveRun().catch((error: unknown) => {
      reportHandledError("web:stop_run", error);
      if (agent !== ctx.chat.state.agent) return;
      composerState.error = "Could not request stop. Try again.";
      ctx.chat.drawActiveChat(agent);
    });
    focusComposerEnd();
  }

  let failedQueueSend: { threadRef: string; text: string; filesKey: string; idempotencyKey: string } | null = null;

  function queuedFilesKey(staged: readonly Attachment[]): string {
    return staged.map((a) => a.id).join(",");
  }

  function queueSendKey(threadRef: string, text: string, filesKey: string): string {
    return failedQueueSend?.threadRef === threadRef &&
      failedQueueSend.text === text &&
      failedQueueSend.filesKey === filesKey
      ? failedQueueSend.idempotencyKey
      : mintSendKey();
  }

  async function queueDraft(agent: Agent, flipSteer = false): Promise<void> {
    const threadRef = ctx.chat.state.threadRef;
    const typed = composerState.draft.trim();
    const text = wired(typed);
    const staged = composerState.attachments;
    if ((!text && !staged.length) || !threadRef) return;
    clearActiveDraft();
    composerState.draft = "";
    composerState.attachments = [];
    composerState.error = "";
    ctx.chat.drawActiveChat(agent);
    clearComposerDom(agent);
    const { uploaded, skipped } = await uploadAttachments(staged);
    const stillHere = (): boolean => ctx.chat.state.threadRef === threadRef;
    if (skipped.length && stillHere()) composerState.error = skipped.map((s) => s.note).join(" ");
    const droppedIds = new Set(skipped.filter((s) => s.permanent).flatMap((s) => (s.id ? [s.id] : [])));
    const transientIds = new Set(skipped.filter((s) => !s.permanent).flatMap((s) => (s.id ? [s.id] : [])));
    const sendable = staged.filter((a) => !droppedIds.has(a.id));
    if ((!text && !uploaded.length) || transientIds.size) {
      if (stillHere()) restoreStagedOnFailure(typed, sendable, composerState.error || "Could not queue the files.");
      return ctx.chat.drawActiveChat(agent);
    }
    const steer = willSteer(agent, flipSteer);
    if (!(await enqueueTurn(agent, threadRef, text, uploaded, queuedFilesKey(sendable), steer, sendable))) {
      if (stillHere()) restoreStagedOnFailure(typed, sendable, composerState.error);
    }
    ctx.chat.drawActiveChat(agent);
  }

  function restoreDraft(text: string, staged: Attachment[]): void {
    restoreStagedOnFailure(text, staged, "");
    persistDraft();
    ctx.chat.drawActiveChat();
    focusComposerEnd();
  }

  function restoreStagedOnFailure(text: string, staged: Attachment[], note: string): void {
    composerState.draft = draftAhead(text, composerState.draft);
    const { kept, note: capNote } = mergeStagedAttachments(staged, composerState.attachments);
    composerState.attachments = kept;
    composerState.error = combineNote(note, capNote);
  }

  async function enqueueTurn(
    agent: Agent,
    threadRef: string,
    text: string,
    attachments: CoreAttachment[] = [],
    filesKey = "",
    steer = false,
    staged: Attachment[] = [],
  ): Promise<boolean> {
    const idempotencyKey = queueSendKey(threadRef, text, filesKey);
    try {
      const { steered, steerTs, ...queued } = await queueTurn(
        threadRef,
        text,
        agent,
        ctx.chat.currentTurnOptions,
        idempotencyKey,
        attachments,
        steer ? "steer" : "queue",
      );
      failedQueueSend = null;
      bumpSessionActivity(threadRef);
      const local = { ...queued, ...(staged.length ? { attachments: staged } : {}) };
      if (steerTs) markSteering(threadRef, { ...local, ts: steerTs });
      else if (!steered) addQueuedRun(threadRef, local);
      return true;
    } catch (err) {
      failedQueueSend = { threadRef, text, filesKey, idempotencyKey };
      composerState.error = errMessage(err, "Could not queue the message.");
      return false;
    }
  }

  function cancelQueuedEdit(agent: Agent): void {
    if (queuedEdit?.saving) return;
    queuedEdit = null;
    composerState.error = "";
    ctx.chat.drawActiveChat(agent);
    focusComposerEnd();
  }

  async function saveQueuedEdit(agent: Agent): Promise<void> {
    const edit = queuedEdit;
    if (!edit || edit.saving) return;
    edit.saving = true;
    composerState.error = "";
    ctx.chat.drawActiveChat(agent);
    try {
      await editQueuedRun(edit.runId, edit.text, edit.original);
      setQueuedRuns(
        edit.threadRef,
        queuedRunsFor(edit.threadRef).map((q) => (q.runId === edit.runId ? { ...q, text: edit.text } : q)),
      );
      if (queuedEdit === edit) {
        queuedEdit = null;
        if (ctx.chat.state.threadRef === edit.threadRef && ctx.chat.state.agent === agent) focusComposerEnd();
      }
    } catch (error) {
      if (ctx.chat.state.threadRef === edit.threadRef)
        composerState.error =
          error instanceof ApiError && error.status === 409
            ? "That message changed or already started. Your edit was not saved."
            : errMessage(error, "Could not edit the queued message.");
    } finally {
      edit.saving = false;
      if (ctx.chat.state.threadRef === edit.threadRef) ctx.chat.drawActiveChat(agent);
    }
  }

  async function removeQueued(agent: Agent, queued: QueuedRun): Promise<void> {
    const threadRef = ctx.chat.state.threadRef;
    if (!threadRef) return;
    composerState.error = "";
    composerState.note = "";
    try {
      await withdrawRun(queued.runId);
    } catch (err) {
      if (!(err instanceof ApiError && (err.status === 409 || err.status === 404))) {
        composerState.error = errMessage(err, "Could not remove the queued message.");
        return ctx.chat.drawActiveChat(agent);
      }
    }
    forgetQueuedRun(threadRef, queued.runId);
    ctx.chat.drawActiveChat(agent);
  }

  const pendingSteers = new Set<string>();

  function addQueuedRun(threadRef: string, queued: SteeringRun): void {
    setQueuedRuns(threadRef, [...queuedRunsFor(threadRef).filter((r) => r.runId !== queued.runId), queued]);
  }

  function markSteering(threadRef: string, steering: SteeringRun & { ts: string }): void {
    steeringRuns.set(threadRef, [
      ...(steeringRuns.get(threadRef) ?? []).filter((run) => run.ts !== steering.ts),
      steering,
    ]);
  }

  function unmarkSteering(threadRef: string, ts: string): void {
    const rest = (steeringRuns.get(threadRef) ?? []).filter((run) => run.ts !== ts);
    if (rest.length) steeringRuns.set(threadRef, rest);
    else steeringRuns.delete(threadRef);
  }

  async function steerQueued(agent: Agent, queued: SteeringRun): Promise<void> {
    const threadRef = ctx.chat.state.threadRef;
    if (!threadRef || !ctx.chat.hasLiveRun() || pendingSteers.has(queued.runId)) return;
    pendingSteers.add(queued.runId);
    composerState.error = "";
    composerState.note = "";
    const ts = `queued-steer:${threadRef}:${queued.runId}`;
    markSteering(threadRef, { ...queued, ts });
    let steered = false;
    try {
      const outcome = await ctx.chat.signalLiveRun("steer", queued.text, queued.runId);
      steered = outcome.ok;
      if (outcome.ok || outcome.replayed) {
        forgetQueuedRun(threadRef, queued.runId);
        bumpSessionActivity(threadRef);
        if (
          !outcome.ok &&
          outcome.replayed &&
          agent === ctx.chat.state.agent &&
          threadRef === ctx.chat.state.threadRef
        ) {
          agent.state.messages.push({
            ...(queued.attachments?.length
              ? { role: "user-with-attachments", attachments: queued.attachments }
              : { role: "user" }),
            content: queued.text,
            timestamp: Date.now(),
          } as unknown as AgentMessage);
        }
      } else if (outcome.reason === "queued_started" || outcome.reason === "not_found") {
        forgetQueuedRun(threadRef, queued.runId);
      } else {
        reportHandledError(
          "web:steer_refused",
          new Error([outcome.reason ?? "steer refused", outcome.why].filter(Boolean).join(": ")),
        );
        if (agent === ctx.chat.state.agent && threadRef === ctx.chat.state.threadRef) {
          if (outcome.reason === "queued_changed")
            composerState.error = "The queued message changed. Try steering it again.";
          if (outcome.reason === "not_steerable")
            composerState.note = "This message will run as its own turn after the current one.";
        }
      }
    } catch (err) {
      reportHandledError("web:steer_queued", err);
      if (agent === ctx.chat.state.agent && threadRef === ctx.chat.state.threadRef)
        composerState.error = errMessage(err, "Could not confirm steering. Try again.");
    } finally {
      pendingSteers.delete(queued.runId);
      if (!steered) unmarkSteering(threadRef, ts);
    }
    if (agent !== ctx.chat.state.agent || threadRef !== ctx.chat.state.threadRef) return;
    ctx.chat.drawActiveChat(agent);
    ctx.chat.resumeIfIdle();
  }

  let pendingSubmissions = 0;
  let disposed = false;
  const preventUnsafeUpdate = (event: Event): void => {
    if (
      pendingSubmissions ||
      composerState.attachments.length ||
      composerState.processingFiles ||
      composerState.pasteView
    ) {
      event.preventDefault();
    }
  };
  window.addEventListener("qm:prepare-update", preventUnsafeUpdate);

  function sendPrompt(agent: Agent, flipSteer = false, fromKey = false): Promise<void> {
    return trackSubmission(() => sendPromptNow(agent, flipSteer, fromKey));
  }

  async function trackSubmission(send: () => Promise<void>): Promise<void> {
    pendingSubmissions++;
    try {
      await send();
    } finally {
      pendingSubmissions--;
      if (disposed && !pendingSubmissions) window.removeEventListener("qm:prepare-update", preventUnsafeUpdate);
    }
  }

  async function sendPromptNow(agent: Agent, flipSteer = false, fromKey = false): Promise<void> {
    if (!composerCanSend()) return;
    const adds = pendingAdds();
    const adding = adds.length ? await mentionAdds.confirm(adds) : "skip";
    if (adding === "cancel") return;
    if (adding === "add") return addThenSend(agent, adds, flipSteer, fromKey);
    if (composerState.pasteView) closePasteView(agent);
    if (agent.state.isStreaming) return queueDraft(agent, flipSteer);
    const draft = composerState.draft.trim();
    const docked = dockedApprovals(agent);
    if (!draft && composerState.attachments.length === 0) {
      if (docked.length && (!fromKey || flipSteer)) approveDocked(docked);
      return;
    }
    const declining = declinedByReply(docked);
    if (declining.length) declineOnSend(agent, declining);
    if (fireArmed()) return fireAway(agent, draft);
    const bot = canPickBot() ? botRoute.target() : null;
    if (bot) return sendToBot(agent, bot, wired(draft));
    const sideChat = ctx.chat.state.forkSession?.sideChat;
    const text =
      sideChat?.quote &&
      !sideChat.expanded &&
      !agent.state.messages.length &&
      (options.includeSideChatExcerpt?.() ?? true)
        ? sideChatExcerpt(sideChat.quote) + wired(draft)
        : wired(draft);
    const submit = options.prepareSubmit?.();
    if (submit) {
      const selection = submission();
      submitting = true;
      try {
        await sendStaged(agent, draft, (uploaded, staged) =>
          submit(text, { ...selection, ...(uploaded.length ? { attachments: uploaded } : {}) }, staged),
        );
      } finally {
        submitting = false;
        ctx.chat.drawActiveChat(agent);
      }
      return;
    }
    const attachments = composerState.attachments;
    const sentFromThread = beginSend();
    clearActiveDraft();
    resetComposer();
    ctx.chat.drawActiveChat(agent);
    clearComposerDom(agent);
    try {
      await deliver(agent, sentFromThread, text, draft, attachments);
    } finally {
      ctx.chat.state.declineApprovalsOnSend = false;
    }
  }

  async function addThenSend(agent: Agent, people: ChatMember[], flipSteer: boolean, fromKey: boolean): Promise<void> {
    const draft = wired(composerState.draft);
    const attachments = [...composerState.attachments];
    let started: CoreSession | null;
    submitting = true;
    composerState.error = "";
    composerState.note = `Adding ${peopleNames(people)}…`;
    ctx.chat.drawActiveChat(agent);
    try {
      started = await addToChat(ctx.chat.state.sessionId, people);
    } catch (error) {
      reportHandledError("web:mention_add", error);
      composerState.error = errMessage(error, `Couldn't add ${peopleNames(people)}.`);
      return;
    } finally {
      submitting = false;
      composerState.note = "";
      ctx.chat.drawActiveChat();
    }
    mentionAdds.forget();
    if (!started) return sendPromptNow(agent, flipSteer, fromKey);
    clearActiveDraft();
    void refreshSessions();
    carryModelPick(ctx.chat.state.threadRef, started.threadRef);
    await sendInStartedChat(started, draft, attachments);
  }

  function submission(): ComposerSubmission {
    const selected = currentModelOption();
    if (!selected) return { model: "" };
    return {
      model: selected.model.id,
      thinkingLevel: composerState.effortLevel,
      fastMode: modelSupportsFastMode(scopeKey(), selected.model.id) && effectiveFastMode(),
      modelAccount: modelOptionAccount(selected, scopeKey()),
    };
  }

  async function sendStaged(
    agent: Agent,
    draft: string,
    send: (uploaded: CoreAttachment[], staged: Attachment[]) => Promise<void>,
  ): Promise<void> {
    const attachments = [...composerState.attachments];
    clearActiveDraft();
    resetComposer();
    ctx.chat.drawActiveChat(agent);
    try {
      const { uploaded, skipped } = await uploadAttachments(attachments);
      if (skipped.length) throw new Error(skipped.map((file) => file.note).join(" "));
      await send(uploaded, attachments);
    } catch (error) {
      restoreStagedOnFailure(draft, attachments, errMessage(error, "Could not send message."));
      persistDraft();
    }
  }

  async function sendToBot(agent: Agent, bot: { id: string; name: string }, draft: string): Promise<void> {
    const attachments = [...composerState.attachments];
    const choice = botRoute.choice();
    clearActiveDraft();
    resetComposer();
    ctx.chat.drawActiveChat(agent);
    try {
      await sendToNewChat(bot.id, draft, attachments);
    } catch (error) {
      restoreStagedOnFailure(draft, attachments, errMessage(error, `Couldn't start a chat with ${bot.name}.`));
      persistDraft();
      if (agent !== ctx.chat.state.agent) return;
      botRoute.restore(choice);
      ctx.chat.drawActiveChat(agent);
    }
  }

  async function fireAway(agent: Agent, draft: string): Promise<void> {
    const sendButton = (): HTMLElement | null => form()?.querySelector<HTMLElement>(".send-btn") ?? null;
    const chip = sentFrom(sendButton());
    clearComposerDom(agent);
    await nextPaint();
    await sendStaged(agent, draft, async (attachments) => {
      try {
        await fireTurn(freshThreadRef(), draft, { ...submission(), attachments });
      } catch (error) {
        chip?.remove();
        throw error;
      }
    });
    ctx.chat.drawActiveChat(agent);
  }

  function beginSend(): string | null {
    const sentFromThread = ctx.chat.state.threadRef;
    if (sentFromThread) {
      bumpSessionActivity(sentFromThread);
      ctx.chat.state.pendingSend = sentFromThread;
      renderList();
    }
    ctx.chat.notePendingSessionOnSend();
    return sentFromThread;
  }

  async function deliver(
    agent: Agent,
    sentFromThread: string | null,
    text: string,
    draft: string,
    attachments: Attachment[],
  ): Promise<void> {
    try {
      if (ctx.chat.state.normalStreamFn) agent.streamFn = ctx.chat.state.normalStreamFn;
      ctx.chat.scrollToBottom();
      await agent.prompt(userSendMessage(text, attachments.length ? attachments : undefined));
      restoreBlockedSend(agent, sentFromThread, draft, attachments);
      restoreFailedAttachments(agent, draft, attachments);
    } catch (err) {
      dropPendingSend();
      composerState.error = errMessage(err, "Could not send message.");
      ctx.chat.drawActiveChat(agent);
    }
  }

  function restoreFailedAttachments(agent: Agent, text: string, attachments: Attachment[]): void {
    const messages = agent.state.messages;
    const last = messages[messages.length - 1] as
      { role?: string; sendFailed?: string; droppedAttachmentIds?: string[] } | undefined;
    if (last?.role !== "assistant" || last.sendFailed !== "attachments" || agent !== ctx.chat.state.agent) return;
    const dropped = new Set(last.droppedAttachmentIds ?? []);
    const retryable = attachments.filter((a) => !dropped.has(a.id));
    undoOptimisticSend(agent);
    restoreStagedOnFailure(
      text,
      retryable,
      retryable.length
        ? "Couldn't attach the files, so the message wasn't sent. Try again."
        : "Nothing could be attached, so the message wasn't sent.",
    );
    persistDraft();
    ctx.chat.drawActiveChat(agent);
  }

  function restoreBlockedSend(
    agent: Agent,
    sentFromThread: string | null,
    text: string,
    attachments: Attachment[],
  ): void {
    const messages = agent.state.messages;
    const last = messages[messages.length - 1] as
      { role?: string; sendBlocked?: string; errorMessage?: string } | undefined;
    if (last?.role !== "assistant" || !last.sendBlocked) return;
    if (agent !== ctx.chat.state.agent) {
      if (sentFromThread && !ctx.chat.state.ephemeral) saveDraft(sentFromThread, text);
      return;
    }
    undoOptimisticSend(agent);
    composerState.draft = draftAhead(text, composerState.draft);
    const { kept, note } = mergeStagedAttachments(attachments, composerState.attachments);
    composerState.attachments = kept;
    composerState.error = combineNote(last.errorMessage || PENDING_APPROVAL_REASON, note);
    persistDraft();
    ctx.chat.drawActiveChat(agent);
  }

  function undoOptimisticSend(agent: Agent): void {
    const messages = agent.state.messages;
    messages.pop();
    const prompt = messages[messages.length - 1] as { role?: string } | undefined;
    if (prompt?.role === "user" || prompt?.role === "user-with-attachments") messages.pop();
    (agent.state as { errorMessage?: string }).errorMessage = undefined;
    dropPendingSend();
  }

  function dropPendingSend(): void {
    ctx.chat.state.pendingSend = null;
    if (ctx.chat.state.threadRef && ctx.chat.state.sessionId === null) dropPendingSession(ctx.chat.state.threadRef);
    renderList();
  }

  const LARGE_PASTE_CHARS = 2000;

  async function onComposerPaste(e: ClipboardEvent, agent: Agent): Promise<void> {
    const data = e.clipboardData;
    if (!data || !allowsFileAttachments()) return;
    const files = Array.from(data.items)
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (files.length) {
      e.preventDefault();
      await addFiles(files, agent);
      return;
    }
    const text = data.getData("text/plain");
    if (text.length <= LARGE_PASTE_CHARS) return;
    if (ctx.chat.state.resolvingApprovals.size > 0 || composerState.processingFiles) return;
    if (composerState.attachments.length >= MAX_FILES_PER_MESSAGE) return;
    e.preventDefault();
    const names = new Set(composerState.attachments.map((a) => a.fileName));
    let n = 1;
    while (names.has(n === 1 ? "pasted-text.txt" : `pasted-text-${n}.txt`)) n++;
    const bytes = new TextEncoder().encode(text);
    const attachment: Attachment = {
      id: `paste_${Date.now()}_${Math.random()}`,
      type: "document",
      fileName: n === 1 ? "pasted-text.txt" : `pasted-text-${n}.txt`,
      mimeType: "text/plain",
      size: bytes.length,
      content: bytesToBase64(bytes),
      extractedText: text,
    };
    pastedTextIds.add(attachment.id);
    composerState.attachments = [...composerState.attachments, attachment];
    ctx.chat.drawActiveChat(agent);
  }

  async function onFilesSelected(e: Event, agent: Agent): Promise<void> {
    const input = e.currentTarget as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = "";
    await addFiles(files, agent);
  }

  async function loadAnyAttachment(file: File): Promise<Attachment> {
    try {
      const { loadAttachment } = await import("@earendil-works/pi-web-ui");
      return await loadAttachment(file);
    } catch (error) {
      reportHandledError("web:load_attachment", new Error(file.name, { cause: error }));
      return {
        id: `${file.name}_${Date.now()}_${Math.random()}`,
        type: "document",
        fileName: file.name,
        mimeType: file.type || "application/octet-stream",
        size: file.size,
        content: bytesToBase64(new Uint8Array(await file.arrayBuffer())),
      };
    }
  }

  function restageAttachments(attachments: Attachment[], note: string): void {
    if (!attachments.length) {
      composerState.error = note;
      return;
    }
    const { kept, note: capNote } = mergeStagedAttachments(attachments, composerState.attachments);
    composerState.attachments = kept;
    composerState.error = combineNote(note, capNote);
  }

  function combineNote(existing: string, note: string | null): string {
    if (!note) return existing;
    return existing ? `${existing} ${note}` : note;
  }

  function capOverflowNote(dropped: readonly { fileName: string }[]): string | null {
    return dropped.length ? tooManyFilesNote(dropped.map((a) => a.fileName)) : null;
  }

  function mergeStagedAttachments(
    restored: Attachment[],
    current: Attachment[],
  ): { kept: Attachment[]; note: string | null } {
    const seen = new Set<string>();
    const merged: Attachment[] = [];
    for (const a of [...restored, ...current]) {
      if (seen.has(a.id)) continue;
      seen.add(a.id);
      merged.push(a);
    }
    return { kept: merged.slice(0, MAX_FILES_PER_MESSAGE), note: capOverflowNote(merged.slice(MAX_FILES_PER_MESSAGE)) };
  }

  function planAdmission(files: File[], folderCount: number): { files: File[]; folders: number; note: string | null } {
    const notes: string[] = [];
    const sized: File[] = [];
    for (const file of files) {
      if (file.size > MAX_ATTACHMENT_BYTES) notes.push(oversizeAttachmentNote(file.name));
      else sized.push(file);
    }
    const room = Math.max(0, MAX_FILES_PER_MESSAGE - composerState.attachments.length);
    const admittedFiles = sized.slice(0, room);
    const admittedFolders = Math.min(folderCount, Math.max(0, room - admittedFiles.length));
    const overflow = [
      ...sized.slice(room).map((f) => f.name),
      ...Array.from({ length: folderCount - admittedFolders }, () => "a folder"),
    ];
    if (overflow.length) notes.push(tooManyFilesNote(overflow));
    return { files: admittedFiles, folders: admittedFolders, note: notes.length ? notes.join(" ") : null };
  }

  async function addFiles(files: File[], agent: Agent, folders: DropEntryLike[] = []): Promise<void> {
    if (!allowsFileAttachments() || (!files.length && !folders.length) || ctx.chat.state.resolvingApprovals.size > 0)
      return;
    if (composerState.processingFiles) {
      composerState.error = "Still preparing the previous drop. Try again in a moment.";
      ctx.chat.drawActiveChat(agent);
      return;
    }
    composerState.processingFiles = true;
    composerState.error = "";
    ctx.chat.drawActiveChat(agent);
    const plan = planAdmission(files, folders.length);
    try {
      const zipped: File[] = [];
      for (const folder of folders.slice(0, plan.folders)) zipped.push(await folderToZipFile(folder));
      const loaded = await Promise.all([...plan.files, ...zipped].map((file) => loadAnyAttachment(file)));
      composerState.attachments = [...composerState.attachments, ...loaded];
      if (plan.note) composerState.error = plan.note;
    } catch (err) {
      reportHandledError("web:add_files", err);
      composerState.error = combineNote(plan.note ?? "", folderDropMessage(err, "Could not attach that file."));
    } finally {
      composerState.processingFiles = false;
      ctx.chat.drawActiveChat(agent);
    }
  }

  function onDragEnter(e: DragEvent): void {
    if (!carriesFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (allowsFileAttachments()) fileDrag.enter(e);
  }

  function onDragOver(e: DragEvent): void {
    if (!carriesFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = allowsFileAttachments() ? "copy" : "none";
  }

  function onDragLeave(e: DragEvent): void {
    fileDrag.leave(e);
  }

  async function onDrop(e: DragEvent, agent: Agent): Promise<void> {
    if (!carriesFiles(e.dataTransfer)) return;
    e.preventDefault();
    fileDrag.reset();
    const { files, folders } = dropContents(e.dataTransfer);
    ctx.chat.drawActiveChat(agent);
    await addFiles(files, agent, folders);
  }

  function pickFiles(): void {
    if (ctx.chat.state.resolvingApprovals.size > 0) return;
    form()?.querySelector<HTMLInputElement>(".file-input")?.click();
  }

  const stagedSources = new Map<string, string>();

  function stagedMedia(attachment: Attachment): MediaItem | null {
    const kind = mediaKind(attachment.fileName, attachment.mimeType);
    if (kind !== "image" && kind !== "video") return null;
    let src = stagedSources.get(attachment.id);
    if (!src) {
      src =
        kind === "video"
          ? URL.createObjectURL(
              new Blob([base64ToBytes(attachment.content) as BlobPart], { type: attachment.mimeType }),
            )
          : dataUrl(attachment.content, attachment.mimeType);
      stagedSources.set(attachment.id, src);
    }
    return { kind, name: attachment.fileName, src, size: attachment.size };
  }

  function stagedThumb(attachment: Attachment): TemplateResult | typeof nothing {
    for (const [id, src] of stagedSources) {
      if (composerState.attachments.some((staged) => staged.id === id)) continue;
      URL.revokeObjectURL(src);
      stagedSources.delete(id);
    }
    const media = stagedMedia(attachment);
    if (!media) return nothing;
    const hide = (event: Event): void => {
      (event.currentTarget as HTMLElement).parentElement!.hidden = true;
    };
    return html`<button
      type="button"
      class="composer-image-open"
      aria-label=${`Preview ${attachment.fileName}`}
      @click=${(event: Event) => openStagedPreview(event, attachment)}
    >
      ${
        media.kind === "video"
          ? videoThumb(media.src, "file-video-play", hide)
          : html`<img src=${media.src} alt=${attachment.fileName} @error=${hide} />`
      }
    </button>`;
  }

  function openStagedPreview(event: Event, current: Attachment): void {
    const staged = composerState.attachments.filter((attachment) => stagedMedia(attachment));
    const thumbs = (event.currentTarget as HTMLElement)
      .closest(".attachment-strip")!
      .querySelectorAll(".composer-image-open > :is(img, video)");
    openMediaViewer(
      staged.map((attachment) => stagedMedia(attachment)!),
      staged.indexOf(current),
      { originOf: (index) => thumbs[index] ?? null },
    );
  }

  function removeAttachment(id: string, agent: Agent): void {
    composerState.attachments = composerState.attachments.filter((a) => a.id !== id);
    pastedTextIds.delete(id);
    if (composerState.pasteView?.id === id) composerState.pasteView = null;
    ctx.chat.drawActiveChat(agent);
  }

  function clearChatSelection(): void {
    if (ctx.chat.state.threadRef) forgetThreadPick(ctx.chat.state.threadRef);
    effortOverride = undefined;
    fastModeOverride = undefined;
    restoredLoadout = undefined;
  }

  async function followScopeDefault(agent: Agent): Promise<void> {
    clearChatSelection();
    await refreshRuntimeSelection(ctx.chat.state.scopeId, agent, true);
  }

  function selectModel(value: string, agent: Agent): void {
    const option = getModelOptions(scopeKey()).find((candidate) => candidate.value === value);
    if (!option) return;
    ++modelSelectionRevision;
    const previousDefaultEffort = defaultEffortForModel(currentModelOption()?.model);
    if (ctx.chat.state.threadRef) rememberThreadPick(ctx.chat.state.threadRef, modelPickValue(option, scopeKey()));
    agent.state.model = option.model;
    if (composerState.effortLevel === previousDefaultEffort) {
      composerState.effortLevel = defaultEffortForModel(option.model);
    }
    composerState.openMenu = null;
    ctx.chat.drawActiveChat(agent);
  }

  function selectEffort(level: EffortLevel, agent: Agent): void {
    const selected = currentModelOption();
    if (!selected || !effortLevelsForModel(selected.model).some((option) => option.value === level)) return;
    composerState.effortLevel = level;
    rememberActiveTweaks(selected);
    ctx.chat.drawActiveChat(agent);
    placeLoadout();
  }

  function toggleFastMode(agent: Agent): void {
    const selected = currentModelOption();
    if (ctx.chat.state.resolvingApprovals.size > 0) return;
    if (selected && isUltrafastModel(selected.model.id)) {
      const target = ultrafastChoice(getModelOptions(scopeKey()), selected);
      if (target) applyLoadout({ ...activeLoadoutEntry(selected), value: target.value, fast: true }, agent);
      return;
    }
    if (!selected || !modelSupportsFastMode(scopeKey(), selected.model.id)) return;
    composerState.fastMode = !effectiveFastMode();
    rememberActiveTweaks(selected);
    ctx.chat.drawActiveChat(agent);
    placeLoadout();
  }

  let autosizedTa: HTMLTextAreaElement | null = null;
  let autosizedValue: string | null = null;
  let autosizeObserver: ResizeObserver | null = null;

  function resizeComposer(): void {
    requestAnimationFrame(() => {
      const ta = composerTextarea();
      if (!ta) return;
      if (autosizedTa !== ta && typeof ResizeObserver !== "undefined") {
        autosizeObserver ??= new ResizeObserver(() => {
          autosizedValue = null;
          resizeComposer();
        });
        if (autosizedTa) autosizeObserver.unobserve(autosizedTa);
        autosizeObserver.observe(ta);
        autosizedTa = ta;
        autosizedValue = null;
      }
      if (ta.value === autosizedValue) return;
      autosizedValue = ta.value;
      const minHeight = ctx.pane ? 0 : 48;
      resizeComposerInput(ta, minHeight);
    });
  }

  function closeMenus(): boolean {
    let changed = false;
    if (composerState.openMenu) {
      modelPicker.resetSection();
      composerState.openMenu = null;
      changed = true;
    }
    if (!composerState.slashDismissed && slashQuery(composerState.draft) !== null) {
      composerState.slashDismissed = true;
      changed = true;
    }
    return changed;
  }

  function dispose(): void {
    disposed = true;
    stopTrackingFlip();
    if (!pendingSubmissions) window.removeEventListener("qm:prepare-update", preventUnsafeUpdate);
    window.removeEventListener("model-account-changed", refreshAccount);
    document.removeEventListener("visibilitychange", revalidateRuntime);
    window.removeEventListener("online", revalidateRuntime);
    modelPicker.dispose();
    voice.dispose();
    unsubscribeRuntime?.();
    ++runtimeRequest;
    fileDrag.dispose();
    autosizeObserver?.disconnect();
    autosizeObserver = null;
    autosizedTa = null;
  }

  function keyboardApproval(): (() => void) | null {
    const docked = dockedApprovals();
    if (
      !ctx.visible() ||
      !docked.length ||
      composerState.draft.trim() ||
      composerState.attachments.length ||
      !readyToSend()
    )
      return null;
    return () => approveDocked(docked);
  }

  return {
    state: composerState,
    keyboardApproval,
    submit: async (instruction = "") => {
      if (submitting || !getRuntimeConfig(scopeKey())) return;
      const agent = ctx.chat.state.agent;
      if (!agent) return;
      if (instruction) {
        const existing = composerState.draft.trim();
        composerState.draft =
          existing === instruction.trim() ? existing : [existing, instruction].filter(Boolean).join("\n\n");
      }
      await sendPrompt(agent);
    },
    restageAttachments,
    restoreDraft,
    composerForm,
    composerApprovalPanel,
    queuedStrip,
    waitingSteers: (agent: Agent) => steeringRunsFor(ctx.chat.state.threadRef, agent),
    queuedRunsFor,
    setQueuedRuns,
    resetComposer: () => {
      voice.reset();
      resetComposer();
    },
    focusComposerEnd,
    canFireAndForget,
    fillSuggestedPrompt,
    sendSuggestedPrompt: async (prompt: string, agent: Agent): Promise<void> => {
      if (fillSuggestedPrompt(prompt, agent)) await sendPrompt(agent);
    },
    readyToSend: () => !options.prepareSubmit && readyToSend(),
    sendText: async (text: string, agent: Agent): Promise<void> => {
      if (agent !== ctx.chat.state.agent || agent.state.isStreaming || options.prepareSubmit || !readyToSend()) return;
      await trackSubmission(() => {
        const sentFromThread = beginSend();
        ctx.chat.drawActiveChat(agent);
        return deliver(agent, sentFromThread, text, text, []);
      });
    },
    resizeComposer,
    currentModelOption,
    followsDefault,
    pickedAccount,
    followScopeDefault,
    carryModelPick,
    refreshRuntimeSelection,
    onDragEnter,
    onDragOver,
    onDragLeave,
    onDrop,
    closeMenus,
    dispose,
  };
}
