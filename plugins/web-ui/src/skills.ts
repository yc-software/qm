import "./skills.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { Archive, MessageSquarePlus, Package, Pencil, RotateCcw, type IconNode } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import type { SkillItem } from "./composer";
import { contextsState, ensureContexts } from "./contexts";
import { api } from "./core-bridge";
import { deepLinkPath, isPlainLeftClick, UI_BASE } from "./deep-link";
import { focusDialogCancel, restoreDialogFocus, trapDialogFocus } from "./dialog-focus";
import { newChatDraftKey, saveDraft } from "./drafts";
import { icon } from "./icons";
import { listPageTpl } from "./list-page";
import { scopedSession, scopedViewTopbar } from "./session-scope";
import { startNewChat } from "./sessions";
import { appState, switchView } from "./shell";
import { skillActions } from "./skill-actions";
import {
  closeSkillPage,
  showNewSkillPage,
  showSkillPage,
  skillPageId,
  skillPageOpen,
  skillPageShortcut,
  skillPageTpl,
  syncSkillPage,
  type SkillPageDeps,
} from "./skill-page";
import { audienceLabel, placeLabel, placeTint, setPlaceTints } from "./skill-places";
import {
  isArchivedSkill,
  queryWords,
  searchSkills,
  shelfTints,
  shelfKey,
  shelveSkills,
  skillEmptyState,
  skillVariants,
  type SkillShelf,
} from "./skill-registry";
import { SkillsRefreshSequence } from "./skills-refresh";
import { tip } from "./tooltip";

let skillRows: SkillItem[] = [];
let variants = new Map<string, SkillItem[]>();
let homes: Array<{ scopeId: string; name: string }> = [];
let notice = "";
let query = "";
let shelf: string | null = null;
let showArchived = false;
let busyId: string | null = null;
let archiveConfirmation: SkillItem | null = null;
let archiveFocusTarget: HTMLElement | null = null;
let pendingSkillId: string | null = null;
let host: HTMLElement | null = null;
let indexScroll = 0;
let keysBound = false;
let ruler: CanvasRenderingContext2D | null = null;
const refreshes = new SkillsRefreshSequence();

const pageDeps: SkillPageDeps = {
  redraw: () => draw(),
  back: () => showIndex(),
  open: (skill) => openSkill(skill, { push: true }),
  use: (skill) => startChat(`/${skill.name} `),
  reload: () => reload(),
  find: (skillId) => skillRows.find((skill) => skill.id === skillId),
  archive: (skill, trigger) => confirmArchive(skill, trigger),
  restore: (skill) => void restore(skill),
  variants: (skill) => variants.get(skill.id ?? "") ?? [],
  homes: () => homes,
  busy: (skill) => busyId === skill.id,
};

const placeOf = (scopeId: string): Pick<SkillItem, "scope" | "scopeId"> => ({
  scope: scopeId.split(":")[0] ?? "",
  scopeId,
});

export function resetActiveSkill(): void {
  closeSkillPage();
}

export function openSkillById(id: string): void {
  pendingSkillId = id;
}

export function routeSkillsHistory(skillId: string | null): void {
  if (appState.currentView !== "skills") return;
  const skill = skillId ? skillRows.find((candidate) => candidate.id === skillId) : undefined;
  if (skill) openSkill(skill);
  else showIndex();
}

function syncSkillUrl(skillId: string | null, push = false): void {
  if (appState.currentView !== "skills") return;
  const next = deepLinkPath(UI_BASE, "skills", null, null, skillId);
  if (`${location.pathname}${location.search}` === next) return;
  if (push) history.pushState(null, "", next);
  else history.replaceState(null, "", next);
}

function rowName(skillId: string | null): HTMLElement | null {
  if (!skillId) return null;
  return (
    host?.querySelector<HTMLElement>(`.skill-row-main[data-skill-id="${CSS.escape(skillId)}"] .skill-name-text`) ?? null
  );
}

function morph(apply: () => void, skillId: string | null = null, back = false): void {
  if (typeof document.startViewTransition !== "function" || matchMedia("(prefers-reduced-motion: reduce)").matches)
    return apply();
  const mark = (): void => rowName(skillId)?.style.setProperty("view-transition-name", "skill-title");
  mark();
  document.documentElement.classList.add("skill-morph");
  document.documentElement.classList.toggle("skill-morph-back", back);
  const transition = document.startViewTransition(() => {
    apply();
    mark();
  });
  void transition.finished.finally(() => {
    document.documentElement.classList.remove("skill-morph");
    rowName(skillId)?.style.removeProperty("view-transition-name");
  });
}

function openSkill(skill: SkillItem, opts: { push?: boolean; edit?: boolean } = {}): void {
  if (!skillPageOpen()) indexScroll = host?.scrollTop ?? 0;
  morph(() => {
    showSkillPage(skill, pageDeps, opts);
    syncSkillUrl(skill.id ?? null, opts.push);
    draw();
    host?.scrollTo({ top: 0 });
  }, skill.id ?? null);
}

function showIndex(): void {
  const from = skillPageId();
  morph(
    () => {
      closeSkillPage();
      syncSkillUrl(null);
      draw();
      host?.scrollTo({ top: indexScroll });
      const row = rowName(from)?.closest<HTMLElement>(".skill-row-main");
      (row ?? host?.querySelector<HTMLElement>(".list-search input"))?.focus({ preventScroll: true });
    },
    from,
    true,
  );
}

function startChat(draft: string): void {
  const scopeId = scopedSession.active?.scopeId ?? null;
  const context = contextsState.list.find((candidate) => candidate.scopeId === scopeId);
  saveDraft(newChatDraftKey(appState.me?.user), draft);
  switchView("chats");
  if (context && context.kind !== "personal") startNewChat(context.scopeId, context.name);
  else startNewChat();
}

function teachSkill(about = ""): void {
  const scopeId = scopedSession.active?.scopeId ?? null;
  const shared = scopeId && scopeId !== appState.me?.personalScope ? ` to ${placeLabel(placeOf(scopeId))}` : "";
  startChat(about ? `Let's add a new skill${shared}: ${about}` : `Let's add a new skill${shared} that `);
}

function writeSkill(): void {
  const scoped = scopedSession.active?.scopeId;
  const home = homes.find((candidate) => candidate.scopeId === scoped) ?? homes[0];
  if (!home) return;
  indexScroll = host?.scrollTop ?? 0;
  morph(() => {
    showNewSkillPage(home.scopeId);
    draw();
    host?.scrollTo({ top: 0 });
  });
}

function rowAction(
  glyph: IconNode,
  label: string,
  run: (event: Event) => void,
  opts: { skill?: SkillItem; className?: string } = {},
): TemplateResult {
  return html`<button
    class="icon-btn subtle compact ${opts.className ?? ""}"
    type="button"
    aria-label=${label}
    data-skill-id=${opts.skill?.id ?? nothing}
    ?disabled=${opts.skill !== undefined && busyId === opts.skill.id}
    ${tip(label)}
    @click=${run}
  >
    ${icon(glyph, 14)}
  </button>`;
}

function rowActions(skill: SkillItem): TemplateResult | typeof nothing {
  const actions = skillActions(skill);
  if (isArchivedSkill(skill))
    return actions.delete ? rowAction(RotateCcw, "Restore", () => void restore(skill), { skill }) : nothing;
  return html`${rowAction(MessageSquarePlus, "Use in a chat", () => pageDeps.use(skill))}
  ${
    actions.edit
      ? rowAction(Pencil, "Edit", () => openSkill(skill, { push: true, edit: true }), {
          skill,
          className: "skill-edit-trigger",
        })
      : nothing
  }
  ${
    actions.delete
      ? rowAction(Archive, "Archive", (event) => confirmArchive(skill, event.currentTarget as HTMLElement), {
          skill,
          className: "skill-archive-trigger",
        })
      : nothing
  }`;
}

function marked(text: string): TemplateResult | string {
  const words = queryWords(query);
  if (!words.length) return text;
  const lower = text.toLowerCase();
  const parts: Array<TemplateResult | string> = [];
  let from = 0;
  while (from < text.length) {
    const hits = words.map((word) => ({ at: lower.indexOf(word, from), word })).filter((hit) => hit.at >= 0);
    if (!hits.length) break;
    const hit = hits.reduce((first, next) => (next.at < first.at ? next : first));
    parts.push(text.slice(from, hit.at), html`<mark>${text.slice(hit.at, hit.at + hit.word.length)}</mark>`);
    from = hit.at + hit.word.length;
  }
  parts.push(text.slice(from));
  return html`${parts}`;
}

function rowTpl(skill: SkillItem): TemplateResult {
  const others = scopedSession.active ? [] : (variants.get(skill.id ?? "") ?? []);
  const archived = isArchivedSkill(skill);
  return html`<div
    class="skill-row ${archived ? "archived" : ""}"
    style=${archived ? "--skill-sat:0" : placeTint(skill)}
  >
    <a
      class="skill-row-main"
      data-skill-id=${skill.id ?? ""}
      href=${deepLinkPath(UI_BASE, "skills", null, null, skill.id ?? null)}
      aria-label=${`Open /${skill.name}`}
      @click=${(event: MouseEvent) => {
        if (!isPlainLeftClick(event)) return;
        event.preventDefault();
        openSkill(skill, { push: true });
      }}
    >
      <span class="skill-name" dir="auto"
        ><span class="skill-name-text"
          ><span class="skill-slash" aria-hidden="true">/</span>${marked(skill.name)}</span
        ></span
      >
      <span class="skill-row-about">
        <span class="skill-row-description" dir="auto" ${tip(skill.description)}>${marked(skill.description)}</span>
        ${skill.pack ? html`<span class="badge skill-tag">${icon(Package, 11)}Pack</span>` : nothing}
        ${
          others.length
            ? html`<span class="badge skill-tag">Also in ${others.map(placeLabel).join(", ")}</span>`
            : nothing
        }
      </span>
    </a>
    <span class="skill-row-actions">${rowActions(skill)}</span>
  </div>`;
}

function shelvesTpl(shelves: SkillShelf[], matched: readonly SkillItem[]): TemplateResult | typeof nothing {
  if (shelves.length < 2) return nothing;
  const count = (key: string): number => matched.filter((skill) => shelfKey(skill) === key).length;
  const chip = (key: string | null, label: string, count: number, hue = ""): TemplateResult =>
    html`<button
      type="button"
      class="cron-filter-chip ${shelf === key ? "active" : ""} ${count ? "" : "empty"}"
      aria-pressed=${shelf === key}
      style=${hue}
      @click=${() => {
        shelf = key;
        draw();
      }}
    >
      ${key ? html`<span class="skill-dot" aria-hidden="true"></span>` : nothing}<span dir="auto">${label}</span
      ><span class="cron-filter-count">${count}</span>
    </button>`;
  return html`<div class="cron-list-controls skill-shelves" role="group" aria-label="Show skills from">
    ${chip(null, "All", matched.length)}
    ${shelves.map((s) => chip(s.key, placeLabel(s.skills[0]!), count(s.key), placeTint(s.skills[0]!)))}
  </div>`;
}

function emptyTpl(state: "loading" | "filtered" | "empty", scoped: boolean): TemplateResult {
  if (state === "loading")
    return html`<div class="skills-skeleton" aria-busy="true" aria-label="Loading skills">
      ${[58, 82, 46, 74, 66, 88].map((width) => html`<span style=${`--w:${width}%`}></span>`)}
    </div>`;
  if (state === "filtered")
    return html`<div class="skills-empty">
      <p>Nothing matches “${query.trim()}”.</p>
      <div class="skills-empty-actions">
        <button class="btn primary" type="button" @click=${() => teachSkill(query.trim())}>
          Teach QM “${query.trim()}”
        </button>
        <button
          class="btn"
          type="button"
          @click=${() => {
            query = "";
            shelf = null;
            draw();
          }}
        >
          Clear search
        </button>
      </div>
    </div>`;
  return html`<div class="skills-empty">
    <span class="skills-empty-mark skill-slash" aria-hidden="true">/</span>
    <h2>${scoped ? "No skills here yet" : "No skills yet"}</h2>
    <p>Show QM how you like something done once, then call it by name in any chat.</p>
    <div class="skills-empty-actions">
      <button class="btn primary" type="button" @click=${() => teachSkill()}>New skill</button>
    </div>
  </div>`;
}

function nameColumn(skills: readonly SkillItem[]): number {
  ruler ??= document.createElement("canvas").getContext("2d");
  if (!ruler || !host) return 232;
  const style = getComputedStyle(host);
  const size = parseFloat(style.getPropertyValue("--font-13-5")) || 13.5;
  ruler.font = `550 ${size}px ${style.fontFamily}`;
  const widest = Math.max(0, ...skills.map((skill) => ruler!.measureText(`/${skill.name}`).width));
  return Math.ceil(widest + size * 0.4);
}

function shelfHeading(group: SkillShelf): TemplateResult {
  const first = group.skills[0]!;
  return html`<span class="skill-shelf-head" style=${placeTint(first)}>
    <span class="skill-dot" aria-hidden="true"></span><span dir="auto">${placeLabel(first)}</span
    ><span class="skill-shelf-count">${group.skills.length}</span>
  </span>`;
}

function indexTpl(loading: boolean): TemplateResult {
  const scoped = scopedSession.active?.scopeId ?? null;
  const visible = scoped ? skillRows.filter((skill) => skill.scopeId === scoped) : skillRows;
  const active = visible.filter((skill) => !isArchivedSkill(skill));
  const archived = visible.filter(isArchivedSkill);
  const shelves = shelveSkills(active, placeLabel);
  if (shelf && !shelves.some((candidate) => candidate.key === shelf)) shelf = null;
  const matched = searchSkills(active, query, scoped ? undefined : variants);
  const inShelf = (skill: SkillItem): boolean => !shelf || shelfKey(skill) === shelf;
  const found = shelveSkills(matched.filter(inShelf), placeLabel);
  const foundArchived = showArchived ? searchSkills(archived, query) : [];
  const nameWidth = nameColumn(active.filter(inShelf));
  const flat = shelf !== null || shelves.length < 2;
  const groups: Array<{ label: string; heading?: TemplateResult; rows: TemplateResult[] }> = flat
    ? []
    : found.map((group) => ({
        label: placeLabel(group.skills[0]!),
        heading: shelfHeading(group),
        rows: group.skills.map(rowTpl),
      }));
  if (foundArchived.length)
    groups.push({
      label: "Archived",
      heading: html`<span class="skill-shelf-head" style="--skill-sat:0">
        <span class="skill-dot" aria-hidden="true"></span>Archived<span class="skill-shelf-count"
          >${foundArchived.length}</span
        >
      </span>`,
      rows: foundArchived.map(rowTpl),
    });
  const shown = found.reduce((count, group) => count + group.skills.length, 0) + foundArchived.length;
  let state = skillEmptyState(visible.length, shown, loading);
  if (state === "filtered" && !query.trim()) state = "empty";
  return html`${scopedViewTopbar("skills", () => draw())}
    <div class="skills-index" style=${`--skill-name-col:${nameWidth}px`} @keydown=${onIndexKey}>
      ${listPageTpl({
        title: "Skills",
        action: { label: "New skill", onClick: () => teachSkill() },
        search: {
          value: query,
          placeholder: "Search skills…",
          onInput: (value) => {
            query = value;
            draw();
          },
        },
        filters: html`${shelvesTpl(shelves, matched)}
        ${notice ? html`<div class="status" role="status">${notice}</div>` : nothing}`,
        rows: flat ? found.flatMap((group) => group.skills).map(rowTpl) : [],
        groups,
        empty: state === "none" ? "" : emptyTpl(state, Boolean(scoped)),
      })}
      <div class="skills-foot">
        ${
          archived.length
            ? html`<button
                class="archived-toggle"
                type="button"
                aria-expanded=${showArchived}
                @click=${() => {
                  showArchived = !showArchived;
                  draw();
                }}
              >
                <span>${showArchived ? "Hide archived" : "Show archived"}</span>
                <span class="archived-count">${archived.length}</span>
              </button>`
            : nothing
        }
        <p class="skills-hint">
          Type <kbd>/</kbd> in any chat to use a skill.
          ${
            homes.length
              ? html`<button class="link-button" type="button" @click=${writeSkill}>Write one by hand</button>`
              : nothing
          }
        </p>
      </div>
    </div>
    ${archiveConfirmation ? archiveDialog(archiveConfirmation) : nothing}`;
}

function onIndexKey(event: KeyboardEvent): void {
  const rows = [...(host?.querySelectorAll<HTMLElement>(".skill-row-main") ?? [])];
  const search = host?.querySelector<HTMLInputElement>(".list-search input") ?? null;
  if (event.target === search) {
    if (event.key === "ArrowDown" && rows.length) {
      event.preventDefault();
      rows[0]!.focus();
    } else if (event.key === "Escape" && query) {
      event.preventDefault();
      query = "";
      draw();
    }
    return;
  }
  const at = rows.indexOf(event.target as HTMLElement);
  if (at < 0 || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
  event.preventDefault();
  const next = at + (event.key === "ArrowDown" ? 1 : -1);
  (next < 0 ? search : rows[next])?.focus();
}

function onPageKey(event: KeyboardEvent): void {
  if (appState.currentView !== "skills" || !host?.isConnected || archiveConfirmation) return;
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest("input, textarea, select, [contenteditable], [role='dialog'], .menu-control.open")) return;
  if (skillPageOpen()) return skillPageShortcut(event, pageDeps);
  if (event.key !== "/") return;
  event.preventDefault();
  host.querySelector<HTMLInputElement>(".list-search input")?.focus();
}

function draw(loading = false): void {
  if (appState.currentView !== "skills" || !appState.mainEl) return;
  if (!keysBound) {
    document.addEventListener("keydown", onPageKey);
    keysBound = true;
  }
  if (!host || host.parentElement !== appState.mainEl) {
    host = document.createElement("div");
    host.className = "pane skills-page";
    appState.mainEl.replaceChildren(host);
  }
  host.classList.toggle("scoped-view", Boolean(scopedSession.active));
  render(
    skillPageOpen()
      ? html`${scopedViewTopbar("skills", () => draw())}
        ${notice ? html`<div class="status" role="status">${notice}</div>` : nothing}${skillPageTpl(pageDeps)}
        ${archiveConfirmation ? archiveDialog(archiveConfirmation) : nothing}`
      : indexTpl(loading),
    host,
  );
}

function setBackgroundInert(inert: boolean): void {
  host?.querySelectorAll<HTMLElement>(":scope > :not(.project-dialog-backdrop)").forEach((element) => {
    element.inert = inert;
  });
}

function closeArchiveDialog(): void {
  if (busyId) return;
  const target = archiveFocusTarget;
  archiveConfirmation = null;
  archiveFocusTarget = null;
  draw();
  setBackgroundInert(false);
  restoreDialogFocus(target, () => host?.querySelector<HTMLElement>(".list-search input, .context-back"));
}

function archiveDialog(skill: SkillItem): TemplateResult {
  const audience = audienceLabel(skill);
  return html`<div
    class="project-dialog-backdrop"
    @click=${(event: MouseEvent) => event.target === event.currentTarget && closeArchiveDialog()}
  >
    <div
      class="project-dialog skill-archive-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="skill-archive-title"
      aria-describedby="skill-archive-impact"
      @keydown=${(event: KeyboardEvent) => trapDialogFocus(event, closeArchiveDialog)}
    >
      <div class="project-dialog-head">
        <div>
          <h2 id="skill-archive-title">Archive <bdi>/${skill.name}</bdi>?</h2>
        </div>
      </div>
      <p id="skill-archive-impact">
        ${audience === "Only you" ? "You" : audience} will stop getting this version. If a broader
        <bdi>/${skill.name}</bdi> exists, QM uses that one instead. Its history and files are kept, and you can restore
        it later.
      </p>
      <div class="project-dialog-actions actions">
        <button class="btn" type="button" data-dialog-cancel @click=${closeArchiveDialog}>Cancel</button
        ><button class="btn danger skill-archive-confirm" type="button" @click=${() => void archive(skill)}>
          Archive skill
        </button>
      </div>
    </div>
  </div>`;
}

function confirmArchive(skill: SkillItem, trigger: HTMLElement): void {
  if (!skill.id || busyId) return;
  archiveFocusTarget = trigger;
  archiveConfirmation = skill;
  draw();
  setBackgroundInert(true);
  queueMicrotask(() => {
    if (archiveConfirmation?.id === skill.id && host) focusDialogCancel(host);
  });
}

async function archive(skill: SkillItem): Promise<void> {
  if (!skill.id || busyId) return;
  archiveConfirmation = null;
  archiveFocusTarget = null;
  setBackgroundInert(false);
  await mutate(skill, `/api/skills/${encodeURIComponent(skill.id)}`, "DELETE", "Failed to archive skill.");
  host?.querySelector<HTMLElement>(".list-search input, .context-back")?.focus();
}

async function restore(skill: SkillItem): Promise<void> {
  if (!skill.id || busyId) return;
  await mutate(skill, `/api/skills/${encodeURIComponent(skill.id)}/restore`, "POST", "Failed to restore skill.");
}

async function mutate(skill: SkillItem, path: string, method: "DELETE" | "POST", fallback: string): Promise<void> {
  busyId = skill.id ?? null;
  notice = "";
  draw();
  try {
    await api(path, method === "POST" ? { method, body: "{}" } : { method });
    busyId = null;
    await reload();
  } catch (e) {
    busyId = null;
    notice = errMessage(e, fallback);
    draw();
  }
}

async function load(): Promise<boolean> {
  const seq = appState.viewRenderSeq;
  const request = refreshes.begin();
  const current = (): boolean =>
    refreshes.isCurrent(request) && seq === appState.viewRenderSeq && appState.currentView === "skills";
  try {
    const [r, contexts] = await Promise.all([
      api<{ skills: SkillItem[] }>("/api/skills?includeShadowed=1"),
      ensureContexts().catch(() => []),
    ]);
    if (!current()) return false;
    skillRows = (r.skills ?? []).slice().sort((a, b) => a.name.localeCompare(b.name));
    variants = skillVariants(skillRows);
    setPlaceTints(shelfTints(shelveSkills(skillRows, placeLabel)));
    const personal = appState.me?.personalScope ?? "";
    homes = [
      { scopeId: personal, name: "Only you" },
      ...contexts
        .filter(
          (context) =>
            context.scopeId !== personal &&
            (context.kind === "group" || (context.kind === "channel" && context.isPrivate)),
        )
        .map((context) => ({ scopeId: context.scopeId, name: placeLabel(placeOf(context.scopeId)) })),
    ].filter((home) => home.scopeId);
  } catch (e) {
    if (!current()) return false;
    notice = errMessage(e, "Failed to load skills.");
  }
  return true;
}

async function reload(): Promise<void> {
  if (!(await load())) return;
  if (skillPageOpen() && !syncSkillPage(skillRows)) closeSkillPage();
  draw();
}

export async function renderSkills(): Promise<void> {
  if (appState.currentView !== "skills") return;
  archiveConfirmation = null;
  archiveFocusTarget = null;
  const wanted = pendingSkillId;
  pendingSkillId = null;
  notice = "";
  closeSkillPage();
  if (!wanted) draw(true);
  syncSkillUrl(wanted);
  if (!(await load())) return;
  const skill = wanted ? skillRows.find((candidate) => candidate.id === wanted) : undefined;
  if (wanted && !skill) {
    notice = "That skill wasn't found, or you don't have access to it.";
    syncSkillUrl(null);
  }
  if (skill) {
    showSkillPage(skill, pageDeps);
    syncSkillUrl(skill.id ?? null);
  }
  draw();
}
