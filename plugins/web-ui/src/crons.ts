import { html, render } from "lit";
import { openShare } from "./share-dialog";
import { draftFromSchedule, type ScheduleDraft } from "./cron-schedule-picker";
import { api, userSendMessage } from "./core-bridge";
import { errMessage } from "../../chassis/src/errors";
import { contextsState, ensureContexts } from "./contexts";
import { scopedSession, scopedViewTopbar } from "./session-scope";
import { appState, switchView } from "./shell";
import { startNewChat } from "./sessions";
import { deepLinkPath, isPlainLeftClick, UI_BASE } from "./deep-link";
import { cronScheduleDetail, describeSchedule, type CronSchedule } from "./cron-format";
import { focusDialogCancel, restoreDialogFocus } from "./dialog-focus";
import { rememberScopeLabels } from "./scope-labels";
import { cronText, cronTitle, type CronRunView, type CronView } from "./cron-model";
import { canManageCron, cronIndexTpl, type CronEntry, type CronIndexHooks } from "./cron-index";
import { cronDetailTpl, type CronDetailHooks, type CronEditField } from "./cron-detail";

const TICK_MS = 30_000;
const RUN_WATCH_MS = 4_000;

let owned: CronView[] = [];
let visible: CronView[] = [];
let cronsScope: string | null = null;
let pageHost: HTMLElement | null = null;
let loading = false;
let loadError = "";
let refreshSeq = 0;
let notice: { cronId: string | null; text: string } | null = null;
let mutating = false;
let search = "";
let composer = { open: false, text: "" };
let showArchived = false;
let indexScroll = 0;
let ticker: ReturnType<typeof setInterval> | null = null;
const cronRuns = new Map<string, CronRunView[]>();
const runsLoading = new Set<string>();
const cronShares = new Map<string, Array<{ scope: string; permission: "read" | "write" }>>();
let activeCronId: string | null = null;
let pendingCronId: string | null = null;
let edit: { id: string; field: CronEditField } | null = null;
let draft: ScheduleDraft | null = null;
let deleteDialog: { cronId: string; opener: HTMLElement | null } | null = null;

function clearDetailState(clearNotice = true): void {
  deleteDialog = null;
  edit = null;
  draft = null;
  if (clearNotice) notice = null;
}

export function resetActiveCron(): void {
  cronsScope = null;
  activeCronId = null;
  clearDetailState();
}

export function openCronById(id: string): void {
  pendingCronId = id;
}

function findCron(id: string | null): CronView | undefined {
  return id ? (owned.find((c) => c.id === id) ?? visible.find((c) => c.id === id)) : undefined;
}

function syncCronUrl(cronId: string | null, push = false): void {
  if (appState.currentView !== "crons") return;
  const next = deepLinkPath(UI_BASE, "crons", null, null, cronId);
  if (`${location.pathname}${location.search}` === next) return;
  if (push) history.pushState(null, "", next);
  else history.replaceState(null, "", next);
}

export function routeCronsHistory(cronId: string | null): void {
  if (appState.currentView !== "crons") return;
  const cron = findCron(cronId);
  if (cron) openCron(cron);
  else showIndex();
}

async function refreshCrons(opts: { showLoading?: boolean } = {}): Promise<boolean> {
  const seq = ++refreshSeq;
  if (opts.showLoading) {
    loading = true;
    loadError = "";
  }
  try {
    const r = await api<{ crons: CronView[]; visible?: CronView[] }>("/api/crons");
    if (seq !== refreshSeq) return false;
    owned = r.crons ?? [];
    visible = r.visible ?? [];
    loadError = "";
    return true;
  } catch (e) {
    if (seq !== refreshSeq) return false;
    loadError = errMessage(e, "Failed to load scheduled tasks.");
    return false;
  } finally {
    if (seq === refreshSeq) loading = false;
  }
}

export async function renderCronsPage(): Promise<void> {
  if (appState.currentView !== "crons") return;
  if (scopedSession.active) cronsScope = scopedSession.active.scopeId;
  else if (contextsState.selected) {
    cronsScope = contextsState.selected;
    contextsState.selected = null;
  } else cronsScope = null;
  await ensureContexts();
  showIndex();
  const loaded = await refreshCrons({ showLoading: owned.length === 0 && visible.length === 0 });
  const wanted = pendingCronId;
  pendingCronId = null;
  if (appState.currentView !== "crons") return;
  if (!loaded) return showIndex();
  const cron = findCron(wanted);
  if (wanted && !cron) notice = { cronId: null, text: "That task wasn't found, or you don't have access to it." };
  if (cron) openCron(cron);
  else showIndex();
}

function host(): HTMLElement | null {
  if (appState.currentView !== "crons" || !appState.mainEl) return null;
  if (!pageHost || pageHost.parentElement !== appState.mainEl) {
    pageHost = document.createElement("div");
    pageHost.className = "pane crons-page";
    appState.mainEl.replaceChildren(pageHost);
  }
  ticker ??= setInterval(tick, TICK_MS);
  return pageHost;
}

function tick(): void {
  if (appState.currentView !== "crons" || !pageHost?.isConnected) {
    if (ticker) clearInterval(ticker);
    ticker = null;
    return;
  }
  draw();
}

function draw(): void {
  const cron = findCron(activeCronId);
  if (cron) drawDetail(cron);
  else drawIndex();
}

function entries(): CronEntry[] {
  const needle = search.trim().toLowerCase();
  const matches = (c: CronView) =>
    !needle ||
    `${cronTitle(c)} ${cronText(c)} ${c.scopeName ?? ""} ${describeSchedule(c.schedule)}`
      .toLowerCase()
      .includes(needle);
  return [...owned.map((cron) => ({ cron, mine: true })), ...visible.map((cron) => ({ cron, mine: false }))]
    .filter(({ cron }) => (cronsScope ? cron.ownerScopeId === cronsScope : true))
    .filter(({ cron }) => matches(cron));
}

const cronHref = (cron: CronView): string => deepLinkPath(UI_BASE, "crons", null, null, cron.id);

const indexHooks: CronIndexHooks = {
  href: cronHref,
  open: (cron, event) => {
    if (!isPlainLeftClick(event)) return;
    event.preventDefault();
    openCron(cron, { push: true });
  },
  go: (view) => switchView(view),
  search: (value) => {
    search = value;
    drawIndex();
  },
  toggle: (cron) => void setCronEnabled(cron.id, !cron.enabled),
  runNow: (cron) => void runCronNow(cron.id),
  archive: (cron, archived) => void archiveCron(cron.id, archived),
  decline: (cron) => confirmDelete(cron ?? findCron(deleteDialog?.cronId ?? null), cron !== null),
  remove: (cron) => void deleteCron(cron.id),
  composer: (patch) => {
    const opening = patch.open && !composer.open;
    composer = { ...composer, ...patch };
    drawIndex();
    if (patch.open === false) focusOpener(".trigger-page-head .btn.primary");
    else if (opening || patch.text !== undefined) focusField("composer", opening === true);
  },
  schedule: scheduleWithAgent,
  showArchived: (show) => {
    showArchived = show;
    drawIndex();
  },
};

function focusField(name: string, always = true): void {
  queueMicrotask(() => {
    const field = pageHost?.querySelector<HTMLElement>(`[data-autofocus="${name}"]`);
    if (field && (always || document.activeElement !== field)) field.focus({ preventScroll: true });
  });
}

function showIndex(): void {
  const wasDetail = activeCronId !== null;
  activeCronId = null;
  clearDetailState(false);
  drawIndex();
  if (wasDetail && pageHost) pageHost.scrollTop = indexScroll;
}

function drawIndex(): void {
  const root = host();
  if (!root) return;
  syncCronUrl(null);
  const all = entries();
  const listNotice = notice?.cronId === null ? notice.text : "";
  root.classList.toggle("scoped-view", Boolean(scopedSession.active));
  render(
    html`${scopedViewTopbar("crons", drawIndex)}
    ${cronIndexTpl(
      {
        now: Date.now(),
        entries: all,
        total: owned.length + visible.length,
        search,
        loading,
        loadError,
        notice: listNotice,
        composer,
        showArchived,
        scoped: Boolean(scopedSession.active),
        declining: findCron(deleteDialog?.cronId ?? null) ?? null,
      },
      indexHooks,
    )}`,
    root,
  );
}

function openCron(c: CronView, opts: { push?: boolean; refreshRuns?: boolean } = {}): void {
  const switching = activeCronId !== c.id;
  if (switching) {
    if (activeCronId === null && pageHost) indexScroll = pageHost.scrollTop;
    clearDetailState();
  }
  activeCronId = c.id;
  syncCronUrl(c.id, opts.push);
  drawDetail(c);
  if (switching && pageHost) pageHost.scrollTop = 0;
  const mine = owned.some((x) => x.id === c.id);
  const refresh = opts.refreshRuns || switching;
  if (canManageCron(c, mine) && (refresh || !cronRuns.has(c.id)) && !runsLoading.has(c.id)) void loadCronRuns(c.id);
  if (mine && (refresh || !cronShares.has(c.id))) void loadCronShares(c.id);
}

function detailHooks(c: CronView): CronDetailHooks {
  return {
    back: showIndex,
    edit: (field) => (field ? startEdit(c, field) : cancelEdit(c)),
    save: (patch) => void saveCron(c, patch),
    draft: (patch) => {
      draft = draft && { ...draft, ...patch };
      drawDetail(c);
    },
    toggle: () => void setCronEnabled(c.id, !c.enabled),
    runNow: () => void runCronNow(c.id),
    archive: (archived) => void archiveCron(c.id, archived),
    share: () =>
      openShare(
        { type: "cron", id: c.id, title: cronTitle(c), owner: c.ownerScopeId },
        { onChange: () => void loadCronShares(c.id) },
      ),
    changeWithAgent: () => editCronWithAgent(c),
    newTask: () => {
      composer = { ...composer, open: true };
      showIndex();
      focusField("composer");
    },
    confirmDelete: (open) => confirmDelete(c, open),
    remove: () => void deleteCron(c.id),
  };
}

function drawDetail(c: CronView): void {
  const root = host();
  if (!root) return;
  const mine = owned.some((x) => x.id === c.id);
  root.classList.remove("scoped-view");
  render(
    cronDetailTpl(
      {
        now: Date.now(),
        cron: c,
        mine,
        manageable: canManageCron(c, mine),
        runs: cronRuns.get(c.id) ?? null,
        shares: cronShares.get(c.id) ?? [],
        notice: notice?.cronId === c.id ? notice.text : "",
        edit: edit?.id === c.id ? edit.field : null,
        draft,
        confirmingDelete: deleteDialog?.cronId === c.id,
      },
      detailHooks(c),
    ),
    root,
  );
}

function startEdit(c: CronView, field: CronEditField): void {
  notice = null;
  edit = { id: c.id, field };
  if (field === "schedule") draft = draftFromSchedule(c.schedule, c.nextFireAt);
  drawDetail(c);
  focusField(field);
}

const EDIT_OPENERS: Record<CronEditField, string> = {
  title: ".trigger-title-button",
  task: ".trigger-text-button",
  schedule: ".cron-when-rule .btn",
};

function focusOpener(selector: string): void {
  queueMicrotask(() => pageHost?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true }));
}

function cancelEdit(c: CronView): void {
  const field = edit?.field;
  notice = null;
  edit = null;
  draft = null;
  drawDetail(c);
  if (field) focusOpener(EDIT_OPENERS[field]);
}

function confirmDelete(c: CronView | undefined, open: boolean): void {
  if (!open || !c) {
    const opener = deleteDialog?.opener ?? null;
    deleteDialog = null;
    draw();
    restoreDialogFocus(opener, () => pageHost?.querySelector<HTMLElement>(".trigger-more .menu-button"));
    return;
  }
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  deleteDialog = {
    cronId: c.id,
    opener: active && active !== document.body && !active.closest("[hidden]") ? active : null,
  };
  draw();
  if (pageHost) focusDialogCancel(pageHost);
}

async function loadCronShares(id: string): Promise<void> {
  try {
    const r = await api<{
      grantees: Array<{ scope: string; permission: "read" | "write" }>;
      labels?: Record<string, string>;
    }>(`/api/shares/cron/${encodeURIComponent(id)}`);
    rememberScopeLabels(r.labels);
    cronShares.set(id, r.grantees ?? []);
  } catch {
    cronShares.set(id, []);
  }
  redrawActive(id);
}

async function loadCronRuns(id: string): Promise<void> {
  runsLoading.add(id);
  try {
    const result = await api<{ runs: CronRunView[] }>(`/api/crons/${encodeURIComponent(id)}/runs?limit=20`);
    cronRuns.set(id, result.runs ?? []);
  } catch (error) {
    if (appState.currentView === "crons" && activeCronId === id)
      notice = { cronId: id, text: errMessage(error, "Couldn't load run history.") };
    cronRuns.set(id, []);
  } finally {
    runsLoading.delete(id);
  }
  redrawActive(id);
}

function redrawActive(id: string): void {
  if (activeCronId !== id || appState.currentView !== "crons") return;
  const current = findCron(id);
  if (current) drawDetail(current);
}

function setNoticeFor(id: string, text: string): void {
  if (appState.currentView !== "crons") return;
  if (activeCronId === id) notice = { cronId: id, text };
  else if (activeCronId === null && pageHost?.isConnected) notice = { cronId: null, text };
}

async function reopenCron(id: string, opts: { refresh?: boolean } = {}): Promise<void> {
  if (opts.refresh !== false) await refreshCrons();
  if (appState.currentView !== "crons") return;
  if (activeCronId === null) {
    if (pageHost?.isConnected) drawIndex();
    return;
  }
  if (activeCronId !== id) return;
  const c = findCron(id);
  if (c) openCron(c, { refreshRuns: true });
  else showIndex();
}

async function mutate<T>(fn: () => Promise<T>, busyValue: T): Promise<T> {
  if (mutating) return busyValue;
  mutating = true;
  try {
    return await fn();
  } finally {
    mutating = false;
  }
}

async function watchRun(id: string): Promise<void> {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const running = () =>
    (activeCronId === id ? cronRuns.get(id) : findCron(id)?.recentRuns)?.at(-1)?.status === "running";
  const watching = () =>
    appState.currentView === "crons" && pageHost?.isConnected && (activeCronId === id || activeCronId === null);
  for (let wait = RUN_WATCH_MS; watching(); wait = Math.min(wait * 2, TICK_MS)) {
    await pause(wait);
    await reopenCron(id);
    if (runsLoading.has(id)) await pause(RUN_WATCH_MS);
    if (!running()) return;
  }
}

function runCronNow(id: string): Promise<void> {
  return mutate(async () => {
    notice = null;
    try {
      await api(`/api/crons/${encodeURIComponent(id)}/run`, { method: "POST" });
      void watchRun(id);
    } catch (e) {
      setNoticeFor(id, errMessage(e, "run failed"));
    }
    await reopenCron(id);
  }, undefined);
}

function patchCron(
  id: string,
  patch: { title?: string; task?: string; schedule?: CronSchedule; enabled?: boolean; archived?: boolean },
  errorLabel: string,
): Promise<boolean> {
  return mutate(async () => {
    notice = null;
    try {
      await api(`/api/crons/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) });
      return true;
    } catch (e) {
      setNoticeFor(id, errMessage(e, errorLabel));
      await reopenCron(id);
      return false;
    }
  }, false);
}

async function saveCron(c: CronView, patch: { title?: string; task?: string; schedule?: CronSchedule }): Promise<void> {
  const ok = await patchCron(c.id, patch, `${Object.keys(patch)[0]} update failed`);
  if (!ok) return;
  const field = edit?.field;
  edit = null;
  draft = null;
  await reopenCron(c.id);
  if (field) focusOpener(EDIT_OPENERS[field]);
}

function agentPrompt(text: string): void {
  const conv = startNewChat();
  void conv?.state.agent?.prompt(userSendMessage(text));
}

function editCronWithAgent(c: CronView): void {
  deleteDialog = null;
  agentPrompt(
    `Help me edit cron ${c.id} ("${cronTitle(c)}"). Its current schedule is ${cronScheduleDetail(c)}. Ask what I want changed, then update its task, schedule, timezone, destination, or run mode as requested.`,
  );
}

function scheduleWithAgent(text: string): void {
  composer = { open: false, text: "" };
  agentPrompt(
    `Set up a cron for me: ${text}\n\n(Sent from the web UI's New-task composer: create it now with your scheduling API, use a calendar schedule with timezone for daily/weekly/monthly timing, give it a 2-5 word title naming what the cron is for and distinctive in a list, like "Gmail unread digest" or "GitLab CI watch", not the command and not a generic word, and confirm what you created.)`,
  );
}

async function archiveCron(id: string, archived: boolean): Promise<void> {
  const ok = await patchCron(id, { archived }, archived ? "archive failed" : "unarchive failed");
  if (!ok) return;
  await refreshCrons();
  if (appState.currentView !== "crons") return;
  if (archived) {
    if (activeCronId === null ? pageHost?.isConnected : activeCronId === id) showIndex();
    return;
  }
  await reopenCron(id, { refresh: false });
}

function setCronEnabled(id: string, enabled: boolean): Promise<void> {
  return mutate(async () => {
    notice = null;
    try {
      await api(`/api/crons/${encodeURIComponent(id)}/${enabled ? "enable" : "disable"}`, { method: "POST" });
    } catch (e) {
      setNoticeFor(id, errMessage(e, enabled ? "enable failed" : "disable failed"));
    }
    await reopenCron(id);
  }, undefined);
}

async function deleteCron(id: string): Promise<void> {
  await mutate(async () => {
    deleteDialog = null;
    notice = null;
    try {
      await api(`/api/crons/${encodeURIComponent(id)}`, { method: "DELETE" });
    } catch (e) {
      setNoticeFor(id, errMessage(e, "delete failed"));
    }
    await reopenCron(id);
  }, undefined);
}
