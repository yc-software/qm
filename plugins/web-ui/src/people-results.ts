import { html, nothing, type TemplateResult } from "lit";
import { Plus } from "lucide";
import { api } from "./core-bridge.ts";
import { avatarTpl } from "./ui.ts";
import { icon } from "./icons.ts";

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

export async function searchInternalPeople(query: string): Promise<DirectoryMatch[]> {
  const response = await api<{ matches?: DirectoryMatch[] }>(`/api/directory/resolve?q=${encodeURIComponent(query)}`);
  return (response.matches ?? []).filter((match) => match.type === "internal");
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
    clear();
    const mine = seq;
    const term = query.trim();
    if (term) {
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
    }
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
      clear();
      timer = setTimeout(() => void run(query), 200);
    },
    run,
    clear,
  };
}
