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
