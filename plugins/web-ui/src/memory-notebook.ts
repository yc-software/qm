import { html, nothing, type TemplateResult } from "lit";
import { Pencil, Trash2 } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { icon } from "./icons";
import { tip } from "./tooltip";

export interface NotebookFact {
  id: string;
  text: string;
  createdAt: number;
  updatedAt?: number;
}

type Change = (method: "POST" | "PATCH" | "DELETE", body: object) => Promise<NotebookFact[]>;

interface Draft {
  id: string | null;
  text: string;
}

const oneParagraph = (value: string): string => value.replace(/\s*\n\s*/g, " ");

export const day = (at: number): string =>
  new Date(at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

export function createNotebook(options: {
  facts: NotebookFact[];
  canEdit: boolean;
  change: Change;
  redraw: () => void;
}) {
  const { canEdit, change, redraw } = options;
  let facts = options.facts;
  let draft: Draft | null = null;
  let forgetting: string | null = null;
  let busy = false;
  let error = "";

  const show = (next: { draft?: Draft | null; forgetting?: string | null }): void => {
    draft = next.draft ?? null;
    forgetting = next.forgetting ?? null;
    error = "";
    redraw();
    if (draft)
      requestAnimationFrame(() => document.querySelector<HTMLElement>(".notebook-entry.editing textarea")?.focus());
  };

  const run = async (method: "POST" | "PATCH" | "DELETE", body: object): Promise<void> => {
    if (busy) return;
    busy = true;
    error = "";
    redraw();
    try {
      facts = await change(method, body);
      draft = null;
      forgetting = null;
    } catch (e) {
      error = errMessage(e, "Couldn't save this fact.");
    }
    busy = false;
    redraw();
  };

  const save = (event: SubmitEvent): void => {
    event.preventDefault();
    if (!draft) return;
    const text = draft.text.trim();
    void run(draft.id ? "PATCH" : "POST", { facts: [draft.id ? { id: draft.id, text } : text] });
  };

  const editorKeys = (event: KeyboardEvent): void => {
    if (event.key === "Escape") return show({});
    if (event.key !== "Enter" || event.isComposing || !(event.target as Element).matches("textarea")) return;
    event.preventDefault();
    (event.currentTarget as HTMLFormElement).requestSubmit();
  };

  const editor = (): TemplateResult =>
    html`<form class="notebook-entry editing" @submit=${save} @keydown=${editorKeys}>
      <label class="notebook-field"
        ><span>Fact</span
        ><textarea
          required
          placeholder="Something worth remembering"
          .value=${draft!.text}
          @input=${(event: Event) => {
            draft!.text = oneParagraph((event.target as HTMLTextAreaElement).value);
            redraw();
          }}
        ></textarea
        ><small>Kept as one paragraph; line breaks aren't saved.</small></label
      >
      <div class="notebook-editor-actions">
        <span class="notebook-error" role="status">${error}</span>
        <button class="btn" type="button" @click=${() => show({})}>Cancel</button>
        <button class="btn primary" type="submit" ?disabled=${busy || !draft!.text.trim()}>
          ${busy ? "Saving…" : "Save"}
        </button>
      </div>
    </form>`;

  const actions = (fact: NotebookFact): TemplateResult =>
    forgetting === fact.id
      ? html`<div class="notebook-entry-actions confirm">
          <span class="notebook-error" role="status">${error}</span>
          <button class="btn" type="button" @click=${() => show({})}>Keep</button>
          <button
            class="btn danger"
            type="button"
            ?disabled=${busy}
            @click=${() => void run("DELETE", { ids: [fact.id] })}
          >
            Forget
          </button>
        </div>`
      : html`<div class="notebook-entry-actions">
          <button
            class="icon-btn"
            type="button"
            aria-label="Edit this fact"
            ${tip("Edit this fact")}
            @click=${() => show({ draft: { id: fact.id, text: fact.text } })}
          >
            ${icon(Pencil, 15)}</button
          ><button
            class="icon-btn"
            type="button"
            aria-label="Forget this fact"
            ${tip("Forget this fact")}
            @click=${() => show({ forgetting: fact.id })}
          >
            ${icon(Trash2, 15)}
          </button>
        </div>`;

  const entry = (fact: NotebookFact): TemplateResult =>
    draft?.id === fact.id
      ? editor()
      : html`<article class="notebook-entry">
          <div class="notebook-entry-head">
            <p class="notebook-entry-fact" dir="auto">${fact.text}</p>
            ${canEdit ? actions(fact) : nothing}
          </div>
          <div class="notebook-entry-meta">Updated ${day(fact.updatedAt ?? fact.createdAt)}</div>
        </article>`;

  return {
    count: (): string => `${facts.length.toLocaleString()} fact${facts.length === 1 ? "" : "s"}`,
    add: (): void => show({ draft: { id: null, text: "" } }),
    view(query: string): TemplateResult {
      const needle = query.trim().toLowerCase();
      const shown = [...facts]
        .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt))
        .filter((fact) => !needle || fact.text.toLowerCase().includes(needle));
      const adding = draft && !draft.id;
      if (!shown.length && !adding)
        return html`<div class="empty compact">
          ${needle ? "No facts match this search." : "Nothing remembered here yet."}
        </div>`;
      return html`<div class="notebook">${adding ? editor() : nothing}${shown.map(entry)}</div>`;
    },
  };
}
