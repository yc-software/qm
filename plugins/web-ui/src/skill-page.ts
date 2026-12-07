import { html, nothing, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { Archive, FileText, MessageSquarePlus, Package, Pencil, RotateCcw, SquareTerminal } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { loadScopeLabels, scopePersonLabel } from "./scope-labels";
import type { SkillItem } from "./composer";
import { api } from "./core-bridge";
import { icon } from "./icons";
import { listBackLink } from "./list-page";
import { markdown } from "./message-markdown";
import { shareButton } from "./share-dialog";
import { skillActions } from "./skill-actions";
import {
  isSharedSkillScope,
  reviewMatches,
  shouldBlockRepeatedPublishClick,
  type SkillDraft,
} from "./skill-edit-review";
import { audienceLabel, placeGlyph, placeLabel, placeOf, placeTint } from "./skill-places";
import { isArchivedSkill } from "./skill-registry";
import { SkillsMutationSequence } from "./skills-mutation";
import { closeFormMenus, menuSelect, relTime } from "./ui";

export interface SkillPageDeps {
  redraw: () => void;
  back: () => void;
  open: (skill: SkillItem) => void;
  use: (skill: SkillItem) => void;
  reload: () => Promise<void>;
  find: (skillId: string) => SkillItem | undefined;
  archive: (skill: SkillItem, trigger: HTMLElement) => void;
  restore: (skill: SkillItem) => void;
  variants: (skill: SkillItem) => SkillItem[];
  homes: () => ReadonlyArray<{ scopeId: string; name: string }>;
  busy: (skill: SkillItem) => boolean;
}

interface SkillDetail extends SkillItem {
  updatedAt?: number;
}

interface OpenPage {
  skill: SkillItem | null;
  detail: SkillDetail | null;
  error: string;
  draft: SkillDraft | null;
  review: SkillDraft | null;
  saving: boolean;
  saveError: string;
  editOnLoad: boolean;
}

let page: OpenPage | null = null;
let loadSeq = 0;
const mutations = new SkillsMutationSequence();

const blankPage = (skill: SkillItem | null, draft: SkillDraft | null, editOnLoad = false): OpenPage => ({
  skill,
  detail: null,
  error: "",
  draft,
  review: null,
  saving: false,
  saveError: "",
  editOnLoad,
});

function focusField(selector: string): void {
  queueMicrotask(() => document.querySelector<HTMLElement>(`.skill-doc ${selector}`)?.focus({ preventScroll: true }));
}

export function skillPageOpen(): boolean {
  return page !== null;
}

export function skillPageId(): string | null {
  return page?.skill?.id ?? null;
}

export function closeSkillPage(): void {
  loadSeq += 1;
  mutations.invalidate();
  page = null;
}

export function showSkillPage(skill: SkillItem, deps: SkillPageDeps, opts: { edit?: boolean } = {}): void {
  mutations.invalidate();
  page = blankPage(skill, null, opts.edit === true);
  void load(page, deps);
}

export function showNewSkillPage(scopeId: string): void {
  loadSeq += 1;
  mutations.invalidate();
  page = blankPage(null, { name: "", description: "", body: "", scopeId });
  focusField(".skill-name-input");
}

export function syncSkillPage(rows: readonly SkillItem[]): boolean {
  if (!page?.skill) return page !== null;
  const row = rows.find((candidate) => candidate.id === page?.skill?.id);
  if (!row) return false;
  page.skill = row;
  if (page.detail) page.detail = { ...page.detail, ...row };
  return true;
}

function skillAuthorScope(skill: Pick<SkillItem, "createdBy" | "pack"> | null | undefined): string | null {
  const by = skill?.createdBy?.trim();
  if (!by || skill?.pack || by.startsWith("pack:") || by.startsWith("system:")) return null;
  return `personal:${by}`;
}

function loadSkillAuthor(p: OpenPage, deps: SkillPageDeps): void {
  const scope = skillAuthorScope(p.detail ?? p.skill);
  if (!scope) return;
  void loadScopeLabels([scope]).then((loaded) => {
    if (loaded && page === p) deps.redraw();
  });
}

async function load(p: OpenPage, deps: SkillPageDeps): Promise<void> {
  const id = p.skill?.id;
  if (!id) return;
  loadSkillAuthor(p, deps);
  const request = ++loadSeq;
  p.error = "";
  try {
    const r = await api<{ skill: SkillDetail }>(`/api/skills/${encodeURIComponent(id)}`);
    if (request !== loadSeq || page !== p) return;
    p.detail = { ...p.skill, ...r.skill };
    loadSkillAuthor(p, deps);
    if (p.editOnLoad) beginEdit(p);
  } catch (e) {
    if (request !== loadSeq || page !== p) return;
    p.error = errMessage(e, "Couldn't load this skill's instructions.");
  }
  p.editOnLoad = false;
  deps.redraw();
}

function beginEdit(p: OpenPage): void {
  const d = p.detail;
  if (!d || isArchivedSkill(d) || !skillActions(d).edit) return;
  p.draft = { name: d.name, description: d.description, body: d.body ?? "", scopeId: d.scopeId ?? "" };
  p.review = null;
  p.saveError = "";
  focusField(".skill-sheet-input");
}

function settled(p: OpenPage): SkillDraft {
  const d = p.draft!;
  if (p.skill) return { ...d };
  return { name: d.name.trim(), description: d.description.trim(), body: d.body.trim(), scopeId: d.scopeId };
}

function isDirty(p: OpenPage): boolean {
  const d = p.draft;
  if (!d) return false;
  if (!p.skill) return Boolean(d.name.trim() || d.description.trim() || d.body.trim());
  return d.description !== p.detail?.description || d.body !== (p.detail?.body ?? "");
}

function missing(d: SkillDraft): string {
  if (!d.name) return "Give it a name.";
  if (!d.description) return "Add a one-line description.";
  if (!d.body) return "Write the instructions.";
  return "";
}

function cancel(p: OpenPage, deps: SkillPageDeps): void {
  if (!p.skill) return deps.back();
  mutations.invalidate();
  p.draft = null;
  p.review = null;
  p.saveError = "";
  p.saving = false;
  deps.redraw();
  focusField(".skill-edit-trigger");
}

async function save(p: OpenPage, deps: SkillPageDeps): Promise<void> {
  if (!p.draft || p.saving || (p.skill && !isDirty(p))) return;
  const draft = settled(p);
  p.saveError = p.skill ? "" : missing(draft);
  if (p.saveError) return deps.redraw();
  if (isSharedSkillScope(draft.scopeId) && !reviewMatches(p.review, draft)) {
    p.review = draft;
    return deps.redraw();
  }
  const operation = mutations.begin();
  p.saving = true;
  deps.redraw();
  try {
    const id = p.skill?.id;
    const r = await api<{ skill: Partial<SkillDetail> & { id: string } }>(
      id ? `/api/skills/${encodeURIComponent(id)}` : "/api/skills",
      id
        ? { method: "PUT", body: JSON.stringify({ description: draft.description, body: draft.body }) }
        : { method: "POST", body: JSON.stringify(draft) },
    );
    if (!mutations.isCurrent(operation) || page !== p) return void deps.reload();
    if (id) {
      await Promise.all([load(p, deps), deps.reload()]);
      if (!mutations.isCurrent(operation) || page !== p) return;
      p.draft = null;
      p.review = null;
      p.saving = false;
      return deps.redraw();
    }
    await deps.reload();
    if (!mutations.isCurrent(operation) || page !== p) return;
    const created = deps.find(r.skill.id);
    if (created) deps.open(created);
    else deps.back();
  } catch (e) {
    if (!mutations.isCurrent(operation) || page !== p) return;
    p.saveError = errMessage(e, p.skill ? "Failed to save skill." : "Failed to create skill.");
    p.saving = false;
    deps.redraw();
  }
}

function shownSkill(p: OpenPage): SkillItem {
  if (p.skill) return p.detail ?? p.skill;
  const d = p.draft!;
  return { name: d.name, description: d.description, ...placeOf(d.scopeId) };
}

function nextField(event: KeyboardEvent, selector: string): void {
  if (event.key !== "Enter" || event.metaKey || event.ctrlKey || event.isComposing) return;
  event.preventDefault();
  focusField(selector);
}

function headTpl(p: OpenPage, shown: SkillItem, deps: SkillPageDeps): TemplateResult {
  const d = p.draft;
  const name = p.skill
    ? html`<span class="skill-doc-name" dir="auto"
        ><span class="skill-slash" aria-hidden="true">/</span>${shown.name}</span
      >`
    : html`<span class="skill-slash" aria-hidden="true">/</span
        ><input
          class="skill-name-input"
          type="text"
          aria-label="Skill name"
          placeholder="skill-name"
          autocomplete="off"
          spellcheck="false"
          ?disabled=${p.saving}
          .value=${live(d!.name)}
          @keydown=${(event: KeyboardEvent) => nextField(event, ".skill-lede-input")}
          @input=${(event: Event) => {
            d!.name = (event.target as HTMLInputElement).value;
            deps.redraw();
          }}
        />`;
  const lede = d
    ? html`<textarea
        class="skill-lede-input"
        rows="1"
        aria-label="Description"
        placeholder="One line: what it does and when QM should reach for it"
        ?disabled=${p.saving}
        .value=${live(d.description)}
        @keydown=${(event: KeyboardEvent) => nextField(event, ".skill-sheet-input")}
        @input=${(event: Event) => {
          d.description = (event.target as HTMLTextAreaElement).value;
          deps.redraw();
        }}
      ></textarea>`
    : html`<p class="skill-doc-lede" dir="auto">${shown.description}</p>`;
  return html`<header class="skill-doc-head">
    ${
      p.skill
        ? html`<h1 class="skill-doc-title">${name}</h1>`
        : html`<h1 class="sr-only">New skill</h1>
            <div class="skill-doc-title">${name}</div>`
    }
    ${lede}
  </header>`;
}

function actionsTpl(p: OpenPage, shown: SkillItem, deps: SkillPageDeps): TemplateResult {
  const archived = isArchivedSkill(shown);
  const editable = skillActions(shown).edit;
  if (archived)
    return html`<div class="skill-doc-actions">
      ${
        editable
          ? html`<button class="btn" type="button" ?disabled=${deps.busy(shown)} @click=${() => deps.restore(shown)}>
              ${icon(RotateCcw, 15)}<span>${deps.busy(shown) ? "Restoring…" : "Restore"}</span>
            </button>`
          : nothing
      }
    </div>`;
  return html`<div class="skill-doc-actions">
    <button class="btn primary" type="button" @click=${() => deps.use(shown)}>
      ${icon(MessageSquarePlus, 15)}<span>Use in a chat</span>
    </button>
    ${
      editable
        ? html`<button
            class="btn skill-edit-trigger"
            type="button"
            ?disabled=${!p.detail}
            @click=${() => {
              beginEdit(p);
              deps.redraw();
            }}
          >
            ${icon(Pencil, 15)}<span>Edit</span>
          </button>`
        : nothing
    }
    ${
      editable && shown.id && shown.scopeId
        ? shareButton({ type: "skill", id: shown.id, title: `/${shown.name}`, owner: shown.scopeId })
        : nothing
    }
  </div>`;
}

function sheetTpl(p: OpenPage, deps: SkillPageDeps): TemplateResult {
  const d = p.draft;
  if (d)
    return html`<textarea
      class="skill-sheet skill-sheet-input"
      spellcheck="false"
      aria-label="Instructions"
      placeholder="The steps QM should follow, in Markdown."
      ?disabled=${p.saving}
      .value=${live(d.body)}
      @input=${(event: Event) => {
        d.body = (event.target as HTMLTextAreaElement).value;
        deps.redraw();
      }}
    ></textarea>`;
  if (p.error)
    return html`<div class="skill-sheet skill-sheet-note" role="alert">
      <span>${p.error}</span>
      <button class="btn" type="button" @click=${() => void load(p, deps)}>Try again</button>
    </div>`;
  if (!p.detail)
    return html`<div class="skill-sheet skill-skeleton" aria-busy="true" aria-label="Loading instructions">
      ${[38, 92, 97, 84, 0, 95, 89, 61].map((width) => html`<span class="bone" style=${`width:${width}%`}></span>`)}
    </div>`;
  return html`<div class="skill-sheet assistant-body">${markdown(p.detail.body ?? "")}</div>`;
}

function factTpl(label: string, body: TemplateResult | string): TemplateResult {
  return html`<div class="skill-fact">
    <h3>${label}</h3>
    <div class="skill-fact-body">${body}</div>
  </div>`;
}

function homeTpl(p: OpenPage, shown: SkillItem, deps: SkillPageDeps): TemplateResult {
  const d = p.draft;
  if (p.skill || !d)
    return html`<span class="skill-place">${icon(placeGlyph(shown), 14)}${audienceLabel(shown)}</span>`;
  return html`${menuSelect({
    value: d.scopeId,
    ariaLabel: "Available to",
    keyboardNavigation: true,
    disabled: p.saving,
    className: "skill-home-select",
    options: deps.homes().map((home) => ({
      value: home.scopeId,
      label: home.name,
      glyph: placeGlyph(placeOf(home.scopeId)),
    })),
    onSelect: (value) => {
      d.scopeId = value ?? d.scopeId;
      p.review = null;
      deps.redraw();
    },
  })}
  ${isSharedSkillScope(d.scopeId) ? html`<span class="skill-fact-sub">Everyone there can use and edit it.</span>` : nothing}`;
}

function filesTpl(p: OpenPage, shown: SkillItem): TemplateResult | typeof nothing {
  const files = p.detail?.files;
  if (files?.length)
    return factTpl(
      "Files",
      html`<ul class="skill-files">
        ${files.map(
          (file) =>
            html`<li>${icon(file.executable ? SquareTerminal : FileText, 13)}<span dir="auto">${file.path}</span></li>`,
        )}
      </ul>`,
    );
  const count = shown.assetCount ?? 0;
  return count && !p.detail ? factTpl("Files", `${count} bundled`) : nothing;
}

function factsTpl(p: OpenPage, shown: SkillItem, deps: SkillPageDeps): TemplateResult {
  if (!p.skill) return factTpl("Available to", homeTpl(p, shown, deps));
  const updated = p.detail?.updatedAt ? ` · edited ${relTime(p.detail.updatedAt)}` : "";
  const authorScope = skillAuthorScope(shown);
  const author = authorScope ? scopePersonLabel(authorScope) : "";
  const variants = deps.variants(shown);
  const canArchive = skillActions(shown).delete && !isArchivedSkill(shown) && !p.draft;
  return html`${factTpl("Available to", homeTpl(p, shown, deps))}
  ${factTpl(
    "Version",
    html`v${shown.version ?? 1}${updated}${author ? html`<span class="skill-fact-sub">Added by ${author}</span>` : nothing}`,
  )}
  ${
    shown.pack
      ? factTpl(
          "From",
          html`<span class="skill-place">${icon(Package, 14)}A skill pack</span
            ><span class="skill-fact-sub">${shown.pack.upstreamName} at ${shown.pack.commit.slice(0, 7)}</span>`,
        )
      : nothing
  }
  ${
    shown.requiredCapabilities?.length
      ? factTpl(
          "Needs",
          html`<span class="skill-needs"
            >${shown.requiredCapabilities.map((capability) => html`<span class="badge">${capability}</span>`)}</span
          >`,
        )
      : nothing
  }
  ${filesTpl(p, shown)}
  ${
    variants.length && !p.draft
      ? factTpl(
          "Also in",
          html`${variants.map(
              (variant) =>
                html`<button
                  class="link-button skill-variant-link"
                  type="button"
                  style=${placeTint(variant)}
                  @click=${() => deps.open(variant)}
                >
                  <span class="skill-dot" aria-hidden="true"></span>${placeLabel(variant)}
                </button>`,
            )} <span class="skill-fact-sub">QM uses the one closest to the conversation.</span>`,
        )
      : nothing
  }
  ${
    canArchive
      ? html`<button
          class="link-button skill-archive-trigger"
          type="button"
          data-skill-id=${shown.id ?? ""}
          ?disabled=${deps.busy(shown)}
          @click=${(event: Event) => deps.archive(shown, event.currentTarget as HTMLElement)}
        >
          ${icon(Archive, 13)}<span>Archive</span>
        </button>`
      : nothing
  }`;
}

function saveBarTpl(p: OpenPage, deps: SkillPageDeps): TemplateResult {
  const draft = settled(p);
  const reviewed = reviewMatches(p.review, draft);
  const ready = p.skill ? isDirty(p) : !missing(draft);
  let label = p.skill ? "Save" : "Create skill";
  if (reviewed) label = `Publish to ${placeLabel(placeOf(draft.scopeId))}`;
  if (p.saving) label = "Saving…";
  let status = p.skill && !ready ? "No changes yet" : "";
  if (p.skill && ready) status = "Unsaved changes";
  if (reviewed) status = `${audienceLabel(placeOf(draft.scopeId))} gets this version.`;
  if (p.saveError) status = p.saveError;
  return html`<div
    class="skill-savebar ${p.saveError ? "failed" : ""} ${ready && !p.saveError ? "ready" : ""}"
    role="status"
  >
    ${status ? html`<span class="skill-savebar-text">${status}</span>` : nothing}
    ${
      reviewed
        ? html`<button
            class="btn"
            type="button"
            ?disabled=${p.saving}
            @click=${() => {
              p.review = null;
              deps.redraw();
            }}
          >
            Keep editing
          </button>`
        : html`<button class="btn" type="button" ?disabled=${p.saving} @click=${() => cancel(p, deps)}>Cancel</button>`
    }
    <button
      class="btn primary skill-save"
      type="button"
      ?disabled=${p.saving || !ready}
      @click=${(event: MouseEvent) => {
        if (!shouldBlockRepeatedPublishClick(reviewed, event.detail)) void save(p, deps);
      }}
    >
      ${label}
    </button>
  </div>`;
}

function onDocKey(event: KeyboardEvent, p: OpenPage, deps: SkillPageDeps): void {
  if (!p.draft) return;
  const command = event.metaKey || event.ctrlKey;
  if (command && (event.key === "Enter" || event.key.toLowerCase() === "s")) {
    event.preventDefault();
    void save(p, deps);
  } else if (event.key === "Escape" && !event.defaultPrevented && !closeFormMenus() && !isDirty(p)) {
    event.preventDefault();
    event.stopPropagation();
    cancel(p, deps);
  }
}

export function skillPageTpl(deps: SkillPageDeps): TemplateResult | typeof nothing {
  const p = page;
  if (!p) return nothing;
  const shown = shownSkill(p);
  return html`<article
    class="skill-doc ${p.draft ? "editing" : ""} ${p.skill ? "" : "creating"}"
    style=${placeTint(shown)}
    @keydown=${(event: KeyboardEvent) => onDocKey(event, p, deps)}
  >
    ${listBackLink("Skills", deps.back)}
    ${
      isArchivedSkill(shown)
        ? html`<div class="cron-banner">Archived. It is kept here, but QM no longer uses it.</div>`
        : nothing
    }
    <div class="skill-doc-grid">
      ${headTpl(p, shown, deps)} ${p.draft ? nothing : actionsTpl(p, shown, deps)}
      <hr class="skill-doc-rule" />
      <section class="skill-doc-main" aria-label="Instructions">
        ${sheetTpl(p, deps)} ${p.draft ? saveBarTpl(p, deps) : nothing}
      </section>
      <aside class="skill-facts" aria-label="About this skill">${factsTpl(p, shown, deps)}</aside>
    </div>
  </article>`;
}
