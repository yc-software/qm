import { html, nothing, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { ArrowLeft, Pencil, Trash2 } from "lucide";
import { marked } from "marked";
import { errMessage } from "../../chassis/src/errors";
import { isPlainLeftClick } from "./deep-link";
import { icon } from "./icons";
import { day } from "./memory-notebook";
import { markdown } from "./message-markdown";
import { loadScopeLabels, personalScopeOf, scopePersonLabel } from "./scope-labels";
import { closeFormMenus, menuSelect, relTime } from "./ui";

const MEMORY_INDEX = "MEMORY.md";

const TYPES = {
  user: { label: "Person", description: "Who someone is and what they prefer" },
  feedback: { label: "Feedback", description: "How the work should be done" },
  project: { label: "Project", description: "What is going on and why" },
  reference: { label: "Reference", description: "Where to look things up" },
};
const OPS = { create: "Created", edit: "Edited", forget: "Forgotten" };
const SOURCES = { web: "", tool: " in a chat", extract: " after a chat", dream: " while tidying" };

interface Draft {
  name: string;
  description: string;
  type: keyof typeof TYPES;
  body: string;
}

interface Summary extends Omit<Draft, "body"> {
  slug: string;
  version: number;
  updatedAt: number;
  updatedBy: string | null;
  links: string[];
}

interface Page extends Summary {
  body: string;
}

interface Revision {
  version: number;
  at: number;
  by: string | null;
  op: keyof typeof OPS;
  source: keyof typeof SOURCES;
}

export interface MemoryPageListing {
  index: string;
  omitted?: number;
  pages: Summary[];
  writable: boolean;
}

interface Reading {
  slug: string | null;
  page: Page | null;
  revisions: Revision[];
  linkedFrom: string[];
  past: Page | null;
  draft: Draft | null;
  theirs: boolean;
  gone: boolean;
  forgetting: boolean;
  busy: boolean;
  problem: string;
}

export type MemoryPagesSend = (method: string, path: string, body?: object) => Promise<{ status: number; data?: any }>;

export const memoryPagesPath = (scope: string, slug = "", query = ""): string =>
  `/api/memory/pages${slug && `/${encodeURIComponent(slug)}`}?scope=${encodeURIComponent(scope)}${query}`;

const linkText = (text: string): string =>
  [...text].map((char) => ("\\`*_[]<>&~|".includes(char) ? `\\${char}` : char)).join("");

const draftOf = ({ name, description, type, body }: Page): Draft => ({ name, description, type, body });

function codeSpans(body: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let from = 0;
  marked.walkTokens(marked.lexer(body), (token) => {
    if (token.type !== "code" && token.type !== "codespan") return;
    const at = body.indexOf(token.raw, from);
    if (at >= from) spans.push([at, (from = at + token.raw.length)]);
  });
  return spans;
}

function who(id: string | null): string {
  const scope = personalScopeOf(id);
  return scope ? scopePersonLabel(scope) : "";
}

export function createMemoryPages(options: {
  scope: string;
  owner: string;
  listing: MemoryPageListing;
  send: MemoryPagesSend;
  href: (slug: string | null) => string;
  go: (slug: string | null) => void;
  redraw: () => void;
}) {
  const { scope, owner, send, href, go, redraw } = options;
  let listing = options.listing;
  let reading: Reading | null = null;
  let loads = 0;
  let versions = 0;
  let restoring = false;

  const ask = async (method: string, slug = "", query = "", body?: object) => {
    try {
      return await send(method, memoryPagesPath(scope, slug, query), body);
    } catch (e) {
      return { status: 0, data: { message: errMessage(e, "") } };
    }
  };

  const named = (slug: string): Summary | undefined => listing.pages.find((page) => page.slug === slug);
  const indexed = (slug: string): boolean => listing.index.includes(`](${slug}.md)`);

  const blank = (slug: string | null, draft: Draft | null = null): Reading => ({
    slug,
    page: null,
    revisions: [],
    linkedFrom: [],
    past: null,
    draft,
    theirs: false,
    gone: false,
    forgetting: false,
    busy: false,
    problem: "",
  });

  const focus = (selector: string): void =>
    queueMicrotask(() => document.querySelector<HTMLElement>(`.memory-doc ${selector}`)?.focus());

  const refresh = async (): Promise<void> => {
    const reply = await ask("GET");
    if (reply.status === 200) listing = reply.data;
  };

  const learnNames = (ids: Array<string | null>): void => {
    const people = ids.flatMap((id) => personalScopeOf(id) ?? []);
    void loadScopeLabels(people).then((found) => found && redraw());
  };

  const load = async (r: Reading): Promise<void> => {
    const turn = ++loads;
    const reply = await ask("GET", r.slug!);
    if (turn !== loads || reading !== r) return;
    if (reply.status === 200) {
      const {
        page,
        revisions = [],
        linkedFrom = [],
      } = reply.data as {
        page: Page;
        revisions?: Revision[];
        linkedFrom?: string[];
      };
      Object.assign(r, { page, revisions, linkedFrom });
      learnNames([page.updatedBy, ...revisions.map((revision) => revision.by)]);
    } else if (reply.status === 404) r.problem = "This page isn't here. It may have been forgotten.";
    else r.problem = reply.data?.message || "Couldn't load this page.";
    redraw();
  };

  const dirty = (r: Reading): boolean => {
    if (!r.draft) return false;
    const saved = r.page ?? { name: "", description: "", type: r.draft.type, body: "" };
    return (["name", "description", "type", "body"] as const).some((key) => r.draft![key] !== saved[key]);
  };

  const release = (): boolean => {
    if (reading && dirty(reading) && !window.confirm("Discard your unsaved changes?")) return false;
    if (reading) reading.draft = null;
    return true;
  };

  const open = (slug: string | null): boolean => {
    if (restoring) return true;
    if (!release()) {
      restoring = true;
      go(reading!.slug);
      restoring = false;
      return false;
    }
    loads += 1;
    reading = slug ? blank(slug) : null;
    if (reading && slug !== MEMORY_INDEX) void load(reading);
    redraw();
    return true;
  };

  const leave = (slug: string | null): void => {
    if (!release()) return;
    if (reading?.slug === null && slug === null) open(null);
    else go(slug);
  };

  const follow =
    (slug: string | null) =>
    (event: MouseEvent): void => {
      if (!isPlainLeftClick(event)) return;
      event.preventDefault();
      event.stopPropagation();
      leave(slug);
    };

  const followBodyLink = (event: MouseEvent): void => {
    const target = (event.target as Element).closest?.("a[href]")?.getAttribute("href");
    const page = listing.pages.find((candidate) => href(candidate.slug) === target);
    if (page) follow(page.slug)(event);
  };

  const edit = (r: Reading, from: Page): void => {
    r.draft = draftOf(from);
    r.past = null;
    r.problem = "";
    redraw();
    focus(".skill-sheet-input");
  };

  const stopEditing = (r: Reading): void => {
    if (!r.page) return leave(null);
    if (r.theirs) void load(r);
    Object.assign(r, { draft: null, theirs: false, problem: "" });
    if (r.gone) return void refresh().then(() => go(null));
    redraw();
    focus(".skill-edit-trigger");
  };

  const settled = (draft: Draft): Draft => ({
    ...draft,
    name: draft.name.trim(),
    description: draft.description.trim(),
    body: draft.body.trim(),
  });

  const missing = (draft: Draft): string => {
    if (!draft.name) return "Give it a name.";
    if (!draft.description) return "Add a one-line description.";
    if (!draft.body) return "Write what should be remembered.";
    return "";
  };

  const save = async (r: Reading): Promise<void> => {
    if (!r.draft || r.busy || (r.page && !r.gone && !dirty(r))) return;
    const draft = settled(r.draft);
    r.problem = missing(draft);
    if (r.problem) return redraw();
    r.busy = true;
    redraw();
    const ifVersion = r.gone ? null : (r.page?.version ?? null);
    const reply = r.slug ? await ask("PUT", r.slug, "", { ...draft, ifVersion }) : await ask("POST", "", "", draft);
    r.busy = false;
    if (reply.status === 200 || reply.status === 201) {
      await refresh();
      if (reading !== r) return;
      Object.assign(r, { draft: null, theirs: false, gone: false });
      if (!r.slug) return go(reply.data.page.slug);
      r.page = reply.data.page;
      void load(r);
    } else if (reply.status === 409 && r.slug && reply.data?.current) {
      Object.assign(r, { page: reply.data.current, theirs: true, gone: false });
      learnNames([r.page!.updatedBy]);
    } else if (reply.status === 409 && r.slug && reply.data?.error === "forgotten") r.gone = true;
    else r.problem = reply.data?.message || "Couldn't save this page.";
    redraw();
  };

  const forget = async (r: Reading): Promise<void> => {
    if (r.busy || !r.page) return;
    r.busy = true;
    redraw();
    const reply = await ask("DELETE", r.slug!, `&ifVersion=${r.page.version}`);
    r.busy = false;
    if (reply.status === 204 || reply.status === 200) {
      await refresh();
      if (reading === r) go(null);
      return;
    }
    r.forgetting = false;
    if (reply.status === 409) {
      r.problem = "This page changed just now. Read it again before forgetting it.";
      void load(r);
    } else r.problem = reply.data?.message || "Couldn't forget this page.";
    redraw();
  };

  const showVersion = async (r: Reading, version: number): Promise<void> => {
    const turn = ++versions;
    if (version === r.page?.version) r.past = null;
    else {
      const reply = await ask("GET", r.slug!, `&version=${version}`);
      if (turn !== versions || reading !== r) return;
      r.problem = reply.status === 200 ? "" : reply.data?.message || "Couldn't load that version.";
      if (reply.status === 200) r.past = reply.data.page;
    }
    redraw();
  };

  const linked = (body: string): string => {
    const code = body.includes("[[") ? codeSpans(body) : [];
    let out = "";
    let at = 0;
    for (;;) {
      const close = body.indexOf("]]", at);
      if (close < 0) return out + body.slice(at);
      const start = body.lastIndexOf("[[", close);
      const quoted = start < at || code.some(([from, to]) => start >= from && close < to);
      const [target = "", label = ""] = quoted ? [] : body.slice(start + 2, close).split("|");
      const slug = target.trim();
      const page = named(slug.endsWith(".md") ? slug.slice(0, -3) : slug);
      out += page
        ? `${body.slice(at, start)}[${linkText(label.trim() || page.name)}](<${href(page.slug)}>)`
        : body.slice(at, close + 2);
      at = close + 2;
    }
  };

  const pageLink = (slug: string): TemplateResult => {
    const page = named(slug);
    return page
      ? html`<a class="memory-doc-link" href=${href(slug)} dir="auto" @click=${follow(slug)}>${page.name}</a>`
      : html`<span class="skill-fact-sub">${slug}.md isn't a page here</span>`;
  };

  const fact = (label: string, body: unknown): TemplateResult =>
    html`<div class="skill-fact">
      <h3>${label}</h3>
      <div class="skill-fact-body">${body}</div>
    </div>`;

  const banner = (text: string, actions: TemplateResult): TemplateResult =>
    html`<div class="cron-banner" role="status">
      <span>${text}</span>
      <div class="cron-banner-actions">${actions}</div>
    </div>`;

  const revisionText = (revision: Revision): string => `${OPS[revision.op]}${SOURCES[revision.source]}`;

  const indexDoc = (): TemplateResult => {
    const body = listing.pages.reduce(
      (text, page) => text.replaceAll(`](${page.slug}.md)`, `](<${href(page.slug)}>)`),
      listing.index,
    );
    const held = listing.pages.length - (listing.omitted ?? 0);
    return html`<article class="skill-doc memory-doc">
      ${back()}
      <div class="skill-doc-grid">
        <header class="skill-doc-head">
          <h1 class="skill-doc-title">Index</h1>
          <p class="skill-doc-lede">What ${owner} reads at the start of every conversation.</p>
        </header>
        <hr class="skill-doc-rule" />
        <section class="skill-doc-main" aria-label="Index" @click=${followBodyLink}>
          ${
            body
              ? html`<div class="skill-sheet assistant-body">${markdown(body)}</div>`
              : html`<div class="skill-sheet skill-sheet-note">Nothing remembered here yet.</div>`
          }
        </section>
        <aside class="skill-facts" aria-label="About the index">
          ${fact("Lists", `${held.toLocaleString()} of ${listing.pages.length.toLocaleString()} pages`)}
          ${
            listing.omitted
              ? fact("Left out", html`The oldest ${listing.omitted.toLocaleString()}. ${owner} finds them by search.`)
              : nothing
          }
          ${fact("Written from", "Each page's name and description, newest first")}
        </aside>
      </div>
    </article>`;
  };

  const back = (): TemplateResult =>
    html`<a class="context-back" href=${href(null)} @click=${follow(null)}
      >${icon(ArrowLeft, 15)}<span dir="auto">${owner}</span></a
    >`;

  const head = (r: Reading, shown: Page | null): TemplateResult => {
    const d = r.draft;
    if (!d)
      return html`<header class="skill-doc-head">
        <h1 class="skill-doc-title"><span dir="auto">${(shown ?? named(r.slug!))?.name ?? r.slug}</span></h1>
        <p class="skill-doc-lede" dir="auto">${(shown ?? named(r.slug!))?.description}</p>
      </header>`;
    const next = (selector: string) => (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.metaKey || event.ctrlKey || event.isComposing) return;
      event.preventDefault();
      focus(selector);
    };
    return html`<header class="skill-doc-head">
      <h1 class="sr-only">${r.slug ? "Edit page" : "New page"}</h1>
      <div class="skill-doc-title">
        <input
          class="skill-name-input"
          type="text"
          aria-label="Name"
          placeholder="Page name"
          autocomplete="off"
          ?disabled=${r.busy}
          .value=${live(d.name)}
          @keydown=${next(".skill-lede-input")}
          @input=${(event: Event) => {
            d.name = (event.target as HTMLInputElement).value;
            redraw();
          }}
        />
      </div>
      <textarea
        class="skill-lede-input"
        rows="1"
        aria-label="Description"
        placeholder=${`One line ${owner} reads to decide when to open this page`}
        ?disabled=${r.busy}
        .value=${live(d.description)}
        @keydown=${next(".skill-sheet-input")}
        @input=${(event: Event) => {
          d.description = (event.target as HTMLTextAreaElement).value.replaceAll("\n", " ");
          redraw();
        }}
      ></textarea>
    </header>`;
  };

  const sheet = (r: Reading, shown: Page | null): TemplateResult => {
    const d = r.draft;
    if (d)
      return html`<textarea
        class="skill-sheet skill-sheet-input"
        aria-label="Page"
        placeholder="What should be remembered, in Markdown. Link another page with [[its-file-name]]."
        ?disabled=${r.busy}
        .value=${live(d.body)}
        @input=${(event: Event) => {
          d.body = (event.target as HTMLTextAreaElement).value;
          redraw();
        }}
      ></textarea>`;
    if (shown) return html`<div class="skill-sheet assistant-body">${markdown(linked(shown.body))}</div>`;
    if (r.problem)
      return html`<div class="skill-sheet skill-sheet-note" role="alert">
        <span>${r.problem}</span>
        <button class="btn" type="button" @click=${() => void load(Object.assign(r, { problem: "" }))}>
          Try again
        </button>
      </div>`;
    return html`<div class="skill-sheet skill-skeleton" aria-busy="true" aria-label="Loading page">
      ${[38, 92, 97, 84, 0, 95, 89, 61].map((width) => html`<span class="bone" style=${`width:${width}%`}></span>`)}
    </div>`;
  };

  const saveBar = (r: Reading): TemplateResult => {
    const ready = r.page ? dirty(r) || r.gone : !missing(settled(r.draft!));
    let label = r.page ? "Save" : "Add page";
    if (r.theirs) label = `Save over v${r.page!.version}`;
    if (r.gone) label = "Bring it back";
    if (r.busy) label = "Saving…";
    let status = r.page && !ready ? "No changes yet" : "";
    if (r.page && ready) status = "Unsaved changes";
    if (r.problem) status = r.problem;
    return html`<div
      class="skill-savebar ${r.problem ? "failed" : ""} ${ready && !r.problem ? "ready" : ""}"
      role="status"
    >
      ${status ? html`<span class="skill-savebar-text">${status}</span>` : nothing}
      <button class="btn" type="button" ?disabled=${r.busy} @click=${() => stopEditing(r)}>Cancel</button>
      <button class="btn primary" type="button" ?disabled=${r.busy || !ready} @click=${() => void save(r)}>
        ${label}
      </button>
    </div>`;
  };

  const theirs = (page: Page): TemplateResult =>
    html`<details class="memory-doc-theirs">
      <summary>What ${who(page.updatedBy) || "they"} saved (v${page.version})</summary>
      <p class="skill-doc-lede" dir="auto">${page.name} — ${page.description}</p>
      <div class="skill-sheet assistant-body">${markdown(linked(page.body))}</div>
    </details>`;

  const history = (r: Reading): TemplateResult =>
    html`<ol class="memory-doc-history">
      ${r.revisions.map((revision) => {
        const on = revision.version === (r.past ?? r.page)?.version;
        const text = html`<span>v${revision.version} · ${revisionText(revision)}</span
          ><span class="skill-fact-sub">${[who(revision.by), day(revision.at)].filter(Boolean).join(" · ")}</span>`;
        return html`<li>
          ${
            revision.op === "forget"
              ? text
              : html`<button
                  class="link-button"
                  type="button"
                  aria-current=${on ? "true" : nothing}
                  @click=${() => void showVersion(r, revision.version)}
                >
                  ${text}
                </button>`
          }
        </li>`;
      })}
    </ol>`;

  const forgetControl = (r: Reading): TemplateResult =>
    r.forgetting
      ? html`<div class="memory-doc-forget">
          <span>Forget this page?</span>
          <button class="btn" type="button" @click=${() => ((r.forgetting = false), redraw())}>Keep</button>
          <button class="btn danger" type="button" ?disabled=${r.busy} @click=${() => void forget(r)}>Forget</button>
        </div>`
      : html`<button
          class="link-button skill-archive-trigger"
          type="button"
          @click=${() => ((r.forgetting = true), redraw())}
        >
          ${icon(Trash2, 13)}<span>Forget</span>
        </button>`;

  const facts = (r: Reading, shown: Page | null): unknown => {
    const d = r.draft;
    const type = d
      ? menuSelect({
          value: d.type,
          ariaLabel: "Type",
          keyboardNavigation: true,
          disabled: r.busy,
          className: "skill-home-select",
          options: Object.entries(TYPES).map(([value, { label, description }]) => ({ value, label, description })),
          onSelect: (value) => {
            d.type = (value as Draft["type"] | null) ?? d.type;
            redraw();
          },
        })
      : shown && html`${TYPES[shown.type].label}<span class="skill-fact-sub">${TYPES[shown.type].description}</span>`;
    if (!shown) return type ? fact("Type", type) : nothing;
    const by = who(shown.updatedBy) ? html`<span class="skill-fact-sub">by ${who(shown.updatedBy)}</span>` : nothing;
    return html`${fact("Type", type)}
    ${fact("Version", html`v${shown.version} · edited ${relTime(shown.updatedAt)}${by}`)}
    ${fact(
      "File",
      html`<code>${shown.slug}.md</code
        ><span class="skill-fact-sub"
          >${indexed(shown.slug) ? "In the index" : `Past the index; ${owner} finds it by search`}</span
        >`,
    )}
    ${shown.links.length ? fact("Links to", shown.links.map(pageLink)) : nothing}
    ${r.linkedFrom.length ? fact("Linked from", r.linkedFrom.map(pageLink)) : nothing}
    ${r.revisions.length > 1 && !d ? fact("History", history(r)) : nothing}
    ${listing.writable && !d && !r.past ? forgetControl(r) : nothing}`;
  };

  const notices = (r: Reading): TemplateResult | typeof nothing => {
    const discard = html`<button class="btn" type="button" @click=${() => stopEditing(r)}>Discard my draft</button>`;
    if (r.theirs)
      return banner(
        `${who(r.page!.updatedBy) || "Someone"} changed this page ${relTime(r.page!.updatedAt)}. Your draft is kept.`,
        discard,
      );
    if (r.gone) return banner("This page was forgotten while you were editing. Your draft is kept.", discard);
    if (r.problem && r.page && !r.draft) return html`<div class="cron-banner" role="alert">${r.problem}</div>`;
    if (!r.past) return nothing;
    const revision = r.revisions.find((candidate) => candidate.version === r.past!.version);
    return banner(
      `Version ${r.past.version}${revision ? ` · ${revisionText(revision)} ${day(revision.at)}` : ""}`,
      html`${
          listing.writable
            ? html`<button class="btn" type="button" @click=${() => edit(r, r.past!)}>Restore</button>`
            : nothing
        }<button class="btn" type="button" @click=${() => void showVersion(r, r.page!.version)}>
          Back to latest
        </button>`,
    );
  };

  const keys = (r: Reading) => (event: KeyboardEvent) => {
    if (!r.draft) return;
    if ((event.metaKey || event.ctrlKey) && (event.key === "Enter" || event.key.toLowerCase() === "s")) {
      event.preventDefault();
      void save(r);
    } else if (event.key === "Escape" && !event.defaultPrevented && !closeFormMenus() && !dirty(r)) {
      event.preventDefault();
      event.stopPropagation();
      stopEditing(r);
    }
  };

  const doc = (r: Reading): TemplateResult => {
    if (r.slug === MEMORY_INDEX) return indexDoc();
    const shown = r.past ?? r.page;
    const editable = listing.writable && shown && !r.draft && !r.past;
    return html`<article
      class="skill-doc memory-doc ${r.draft ? "editing" : ""} ${r.slug ? "" : "creating"}"
      @keydown=${keys(r)}
    >
      ${back()} ${notices(r)}
      <div class="skill-doc-grid">
        ${head(r, shown)}
        ${
          editable
            ? html`<div class="skill-doc-actions">
                <button class="btn skill-edit-trigger" type="button" @click=${() => edit(r, shown)}>
                  ${icon(Pencil, 15)}<span>Edit</span>
                </button>
              </div>`
            : nothing
        }
        <hr class="skill-doc-rule" />
        <section class="skill-doc-main" aria-label="Page" @click=${followBodyLink}>
          ${r.theirs ? theirs(r.page!) : nothing} ${sheet(r, shown)} ${r.draft ? saveBar(r) : nothing}
        </section>
        <aside class="skill-facts" aria-label="About this page">${facts(r, shown)}</aside>
      </div>
    </article>`;
  };

  const row = (slug: string, title: string, about: string, meta: unknown): TemplateResult =>
    html`<a class="list-row" href=${href(slug)} @click=${follow(slug)}>
      <span class="memory-page-name">
        <span class="list-row-title" dir="auto">${title}</span>
        <span class="memory-page-about" dir="auto">${about}</span>
      </span>
      <span class="list-row-meta">${meta}</span>
    </a>`;

  const list = (query: string): TemplateResult => {
    const needle = query.trim().toLowerCase();
    if (!listing.pages.length) return html`<div class="empty compact">Nothing remembered here yet.</div>`;
    const rows = listing.pages
      .filter((page) => !needle || `${page.name} ${page.description}`.toLowerCase().includes(needle))
      .map((page) =>
        row(
          page.slug,
          page.name,
          page.description,
          html`<span class="badge">${TYPES[page.type].label}</span
            ><span class="list-row-date">Updated ${relTime(page.updatedAt)}</span>`,
        ),
      );
    if (!needle) {
      const held = listing.pages.length - (listing.omitted ?? 0);
      rows.unshift(
        row(
          MEMORY_INDEX,
          "Index",
          `What ${owner} reads at the start of every conversation`,
          html`<span class="list-row-date"
            >${listing.omitted ? `${held.toLocaleString()} of ${listing.pages.length.toLocaleString()}` : "Every page"}</span
          >`,
        ),
      );
    }
    if (!rows.length) return html`<div class="empty compact">No pages match this search.</div>`;
    return html`<div class="list-rows">
      ${rows.flatMap((each, i) => (i ? [html`<div class="list-divider" role="presentation"></div>`, each] : each))}
    </div>`;
  };

  return {
    get writable(): boolean {
      return listing.writable;
    },
    reading: (): boolean => reading !== null,
    count: (): string => `${listing.pages.length.toLocaleString()} page${listing.pages.length === 1 ? "" : "s"}`,
    open,
    add(): void {
      reading = blank(null, { name: "", description: "", type: "project", body: "" });
      redraw();
      focus(".skill-name-input");
    },
    view: (query: string): TemplateResult => (reading ? doc(reading) : list(query)),
  };
}
