import { html, nothing, type TemplateResult } from "lit";
import { Pencil, Trash2 } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { icon } from "./icons";
import { markdown } from "./message-markdown";
import { tip } from "./tooltip";

export interface NotebookFact {
  id: string;
  text: string;
  createdAt: number;
  updatedAt?: number;
}

type Change = (method: "POST" | "PATCH" | "DELETE", body: object) => Promise<NotebookFact[]>;
type FieldName = "name" | "hook" | "body";

interface Draft {
  id: string | null;
  topic: boolean;
  name: string;
  hook: string;
  body: string;
}

const BODY_MARK = " || ";
const NAME_MARK = " — ";
const LIST_ITEM = /^[-*] /;
const NEXT_LIST_ITEM = /(?<=[.!?)\]]) [-*] (?=\S)/;

function topicOf(text: string): { name: string; hook: string; body: string } | null {
  const at = text.indexOf(BODY_MARK);
  if (at < 0) return null;
  const head = text.slice(0, at).trim();
  const dash = head.indexOf(NAME_MARK);
  return {
    name: dash < 0 ? head : head.slice(0, dash).trim(),
    hook: dash < 0 ? "" : head.slice(dash + NAME_MARK.length).trim(),
    body: text.slice(at + BODY_MARK.length).trim(),
  };
}

function draftText(draft: Draft): string {
  const body = draft.body.trim();
  if (!draft.topic) return body;
  const hook = draft.hook.trim();
  return `${draft.name.trim()}${hook ? NAME_MARK + hook : ""}${BODY_MARK}${body}`;
}

function bodyMarkdown(body: string): string {
  if (!LIST_ITEM.test(body)) return body;
  const items = body.slice(2).split(NEXT_LIST_ITEM);
  return items.length === 1 ? items[0]! : items.map((item) => `- ${item}`).join("\n");
}

const oneParagraph = (value: string): string => value.replace(/\s*\n\s*/g, " ");

const day = (at: number): string =>
  new Date(at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

export function createNotebook(options: {
  facts: NotebookFact[];
  topics: boolean;
  canEdit: boolean;
  change: Change;
  redraw: () => void;
}) {
  const { topics, canEdit, change, redraw } = options;
  const noun = topics ? "topic" : "fact";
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
      requestAnimationFrame(() => document.querySelector<HTMLElement>(".notebook-entry.editing [name]")?.focus());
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
      error = errMessage(e, `Couldn't save this ${noun}.`);
    }
    busy = false;
    redraw();
  };

  const save = (event: SubmitEvent): void => {
    event.preventDefault();
    if (!draft) return;
    const text = draftText(draft);
    void run(draft.id ? "PATCH" : "POST", { facts: [draft.id ? { id: draft.id, text } : text] });
  };

  const editorKeys = (event: KeyboardEvent): void => {
    if (event.key === "Escape") return show({});
    if (event.key !== "Enter" || event.isComposing || !(event.target as Element).matches("input, textarea")) return;
    event.preventDefault();
    (event.currentTarget as HTMLFormElement).requestSubmit();
  };

  const field = (name: FieldName, label: string, placeholder: string, hint = "") => {
    const input = (event: Event): void => {
      draft![name] = oneParagraph((event.target as HTMLInputElement | HTMLTextAreaElement).value);
      redraw();
    };
    const control =
      name === "body"
        ? html`<textarea
            name="body"
            required
            placeholder=${placeholder}
            .value=${draft!.body}
            @input=${input}
          ></textarea>`
        : html`<input
            name=${name}
            ?required=${name === "name"}
            placeholder=${placeholder}
            .value=${draft![name]}
            @input=${input}
          />`;
    return html`<label class="notebook-field"
      ><span>${label}</span>${control}${hint ? html`<small>${hint}</small>` : nothing}</label
    >`;
  };

  const editor = (): TemplateResult => {
    const ready = draft!.body.trim() && (!draft!.topic || draft!.name.trim());
    const kept = "Kept as one paragraph; line breaks aren't saved.";
    return html`<form class="notebook-entry editing" @submit=${save} @keydown=${editorKeys}>
      ${
        draft!.topic
          ? html`${field("name", "Name", "Parking passes")}${field(
              "hook",
              "Description",
              "One line on what this topic covers",
            )}${field("body", "Details", "What should be remembered about this topic", kept)}`
          : field("body", "Fact", "Something worth remembering", kept)
      }
      <div class="notebook-editor-actions">
        <span class="notebook-error" role="status">${error}</span>
        <button class="btn" type="button" @click=${() => show({})}>Cancel</button>
        <button class="btn primary" type="submit" ?disabled=${busy || !ready}>${busy ? "Saving…" : "Save"}</button>
      </div>
    </form>`;
  };

  const actions = (fact: NotebookFact, editable: Draft): TemplateResult =>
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
            aria-label=${`Edit this ${noun}`}
            ${tip(`Edit this ${noun}`)}
            @click=${() => show({ draft: editable })}
          >
            ${icon(Pencil, 15)}</button
          ><button
            class="icon-btn"
            type="button"
            aria-label=${`Forget this ${noun}`}
            ${tip(`Forget this ${noun}`)}
            @click=${() => show({ forgetting: fact.id })}
          >
            ${icon(Trash2, 15)}
          </button>
        </div>`;

  const entry = (fact: NotebookFact): TemplateResult => {
    if (draft?.id === fact.id) return editor();
    const topic = topicOf(fact.text);
    const editable: Draft = topic
      ? { id: fact.id, topic: true, ...topic }
      : { id: fact.id, topic: false, name: "", hook: "", body: fact.text };
    return html`<article class="notebook-entry">
      <div class="notebook-entry-head">
        ${
          topic
            ? html`<h3 class="notebook-entry-name" dir="auto">${topic.name}</h3>`
            : html`<p class="notebook-entry-fact" dir="auto">${fact.text}</p>`
        }
        ${canEdit ? actions(fact, editable) : nothing}
      </div>
      ${topic?.hook ? html`<p class="notebook-entry-hook" dir="auto">${topic.hook}</p>` : nothing}
      ${
        topic
          ? html`<div class="notebook-entry-body assistant-body">${markdown(bodyMarkdown(topic.body))}</div>`
          : nothing
      }
      <div class="notebook-entry-meta">Updated ${day(fact.updatedAt ?? fact.createdAt)}</div>
    </article>`;
  };

  return {
    count: (): string => `${facts.length.toLocaleString()} ${noun}${facts.length === 1 ? "" : "s"}`,
    add: (): void => show({ draft: { id: null, topic: topics, name: "", hook: "", body: "" } }),
    view(query: string): TemplateResult {
      const needle = query.trim().toLowerCase();
      const shown = [...facts]
        .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt))
        .filter((fact) => !needle || fact.text.toLowerCase().includes(needle));
      const adding = draft && !draft.id;
      if (!shown.length && !adding)
        return html`<div class="empty compact">
          ${needle ? `No ${noun}s match this search.` : "Nothing remembered here yet."}
        </div>`;
      return html`<div class="notebook">${adding ? editor() : nothing}${shown.map(entry)}</div>`;
    },
  };
}
