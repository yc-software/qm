import { html, nothing, type TemplateResult } from "lit";
import { Building2, Hash, Plus, Users, X, type IconNode } from "lucide";
import { isSharedScopeId } from "./core-bridge.ts";
import { api } from "./core-fetch.ts";
import { avatarTpl } from "./ui.ts";
import { icon } from "./icons.ts";
import { tip } from "./tooltip.ts";

export interface DirectoryMatch {
  principalId: string;
  scopeId: string;
  displayName: string;
  type: string;
  avatarUrl?: string;
  detail?: string;
}

export interface TeamMatch {
  id: string;
  scopeId: string;
  name: string;
  memberCount: number;
}

export function createTeamDirectory(opts: { memberOnly?: boolean } = {}) {
  const path = opts.memberOnly ? "/api/directory/teams?member=1" : "/api/directory/teams";
  let pending: Promise<TeamMatch[]> | null = null;
  const load = (): Promise<TeamMatch[]> => {
    if (!pending)
      pending = api<{ teams?: TeamMatch[] }>(path)
        .then((response) => response.teams ?? [])
        .catch((err) => {
          pending = null;
          throw err;
        });
    return pending;
  };
  return {
    load,
    async match(query: string): Promise<TeamMatch[]> {
      const term = query.trim().toLowerCase();
      const teams = await load();
      if (!term) return teams;
      return teams.filter((team) => team.name.toLowerCase().includes(term) || team.id.toLowerCase().includes(term));
    },
  };
}

export function teamToMatch(team: TeamMatch): DirectoryMatch {
  return {
    principalId: team.scopeId,
    scopeId: team.scopeId,
    displayName: team.name,
    type: "team",
    detail: team.memberCount === 1 ? "Team · 1 member" : `Team · ${team.memberCount} members`,
  };
}

export function sharedScopeGlyph(scopeId: string | null | undefined): IconNode {
  return scopeId?.startsWith("group:") ? Users : Hash;
}

export function scopeAvatarTpl(scopeId: string, label: string, avatarUrl?: string): TemplateResult {
  if (scopeId.startsWith("org:"))
    return html`<span class="project-member-avatar" aria-hidden="true">${icon(Building2, 16)}</span>`;
  if (scopeId.startsWith("team:"))
    return html`<span class="project-member-avatar" aria-hidden="true">${icon(Users, 16)}</span>`;
  if (isSharedScopeId(scopeId))
    return html`<span class="project-member-avatar" aria-hidden="true">${icon(sharedScopeGlyph(scopeId), 15)}</span>`;
  return avatarTpl({ key: scopeId, name: label, avatarUrl });
}

export function peopleResults(
  matches: DirectoryMatch[],
  busy: boolean,
  select: (person: DirectoryMatch) => void,
): TemplateResult | typeof nothing {
  if (!matches.length) return nothing;
  return html`<div class="project-member-results">
    ${matches.map(
      (person) =>
        html` <button class="project-member-result" type="button" ?disabled=${busy} @click=${() => select(person)}>
          ${scopeAvatarTpl(person.scopeId, person.displayName, person.avatarUrl)}
          <span class="project-member-name" dir="auto"
            >${person.displayName}${person.detail ? html` <small class="project-member-meta">${person.detail}</small>` : nothing}</span
          >${icon(Plus, 15)}
        </button>`,
    )}
  </div>`;
}

export function optionRowTpl(row: {
  id: string;
  active: boolean;
  lead: unknown;
  label: string;
  detail?: string;
  end?: unknown;
  current?: boolean;
  hover: () => void;
  pick: () => void;
}): TemplateResult {
  return html`<button
    type="button"
    role="option"
    tabindex="-1"
    id=${row.id}
    class="slash-option ${row.active ? "active" : ""}"
    aria-selected=${row.active}
    aria-current=${row.current ? "true" : nothing}
    @mousedown=${(event: MouseEvent) => event.preventDefault()}
    @mousemove=${row.hover}
    @click=${row.pick}
  >
    <span class="slash-icon">${row.lead}</span>
    <span class="completion-names"
      ><span class="completion-label" dir="auto">${row.label}</span>${
        row.detail ? html`<span class="completion-detail" dir="auto">${row.detail}</span>` : nothing
      }</span
    >
    ${row.end === undefined ? nothing : html`<span class="completion-end">${row.end}</span>`}
  </button>`;
}

export const enterKeyTpl = html`<kbd class="chat-search-kbd" aria-hidden="true">Enter</kbd>`;

export function memberRowTpl(row: {
  principalId: string;
  displayName: string;
  avatarUrl?: string;
  self: boolean;
  owner?: boolean;
  badge?: TemplateResult | typeof nothing;
  remove?: { label: string; disabled: boolean; run: () => void };
}): TemplateResult {
  return html`<div class="project-member-row">
    ${avatarTpl({ key: row.principalId, name: row.displayName, avatarUrl: row.avatarUrl })}
    <span class="project-member-name" dir="auto">${row.self ? "You" : row.displayName}</span>
    ${row.owner ? html`<span class="badge">Owner</span>` : nothing} ${row.badge ?? nothing}
    ${
      row.remove
        ? html`<button
            class="project-icon-button danger"
            type="button"
            aria-label=${row.remove.label}
            ${tip(row.remove.label)}
            ?disabled=${row.remove.disabled}
            @click=${row.remove.run}
          >
            ${icon(X, 15)}
          </button>`
        : nothing
    }
  </div>`;
}

export async function searchInternalPeople(query: string): Promise<DirectoryMatch[]> {
  const response = await api<{ matches?: DirectoryMatch[] }>(`/api/directory/resolve?q=${encodeURIComponent(query)}`);
  return (response.matches ?? []).filter((match) => match.type === "internal");
}

export const LISTED_PEOPLE = 8;

export async function suggestedPeople(skipped: number): Promise<DirectoryMatch[]> {
  return (
    (await api<{ matches?: DirectoryMatch[] }>(`/api/directory/suggested?limit=${LISTED_PEOPLE + skipped}`)).matches ??
    []
  );
}

export interface PeopleSearch {
  readonly matches: DirectoryMatch[];
  readonly searching: boolean;
  readonly searched: boolean;
  type(query: string): void;
  run(query: string): Promise<void>;
  clear(): void;
}

export function peopleSearch(
  find: (term: string) => Promise<DirectoryMatch[]>,
  changed: () => void,
  failed: (error: unknown) => void,
): PeopleSearch {
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let matches: DirectoryMatch[] = [];
  let searching = false;
  let searched = false;
  const clear = (): void => {
    clearTimeout(timer);
    seq++;
    matches = [];
    searching = false;
    searched = false;
  };
  const run = async (query: string): Promise<void> => {
    clearTimeout(timer);
    const mine = ++seq;
    const term = query.trim();
    if (!term) {
      clear();
      changed();
      return;
    }
    searching = true;
    const finding = find(term);
    changed();
    try {
      const found = await finding;
      if (mine !== seq) return;
      matches = found;
      searched = true;
    } catch (error) {
      if (mine !== seq) return;
      failed(error);
    }
    searching = false;
    changed();
  };
  return {
    get matches() {
      return matches;
    },
    get searching() {
      return searching;
    },
    get searched() {
      return searched;
    },
    type(query) {
      clearTimeout(timer);
      seq++;
      if (!query.trim()) {
        clear();
        changed();
        return;
      }
      timer = setTimeout(() => void run(query), 120);
    },
    run,
    clear,
  };
}
