import { html, nothing, type TemplateResult } from "lit";
import { Plus, X } from "lucide";
import { api } from "./core-bridge.ts";
import { avatarTpl } from "./ui.ts";
import { icon } from "./icons.ts";
import { tip } from "./tooltip.ts";

export interface DirectoryMatch {
  principalId: string;
  scopeId: string;
  displayName: string;
  type: string;
  avatarUrl?: string;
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
          ${avatarTpl({ key: person.principalId, name: person.displayName, avatarUrl: person.avatarUrl })}
          <span class="project-member-name" dir="auto">${person.displayName}</span>${icon(Plus, 15)}
        </button>`,
    )}
  </div>`;
}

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

export async function suggestedPeople(): Promise<DirectoryMatch[]> {
  return (await api<{ matches?: DirectoryMatch[] }>("/api/directory/suggested")).matches ?? [];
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
