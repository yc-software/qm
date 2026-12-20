import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { ArrowLeft, ArrowUp, X } from "lucide";
import "./bot-pages.css";
import { errMessage } from "../../chassis/src/errors";
import { stopWatchingBots } from "./bot-watch";
import { api } from "./core-fetch";
import { isPlainLeftClick } from "./deep-link";
import { icon } from "./icons";
import { listBackLink, listPageHeadTpl, listRowsTpl } from "./list-page";
import { markdown } from "./message-markdown";
import { loadScopeLabels, personalScopeOf, scopePersonLabel } from "./scope-labels";
import { appState } from "./shell-state";
import { relTime, workingWave } from "./ui";

const INDEX = "MEMORY.md";

const TYPES = {
  user: { label: "Person", about: "Who someone is and what they prefer" },
  feedback: { label: "Feedback", about: "How the work should be done" },
  project: { label: "Project", about: "What is going on and why" },
  reference: { label: "Reference", about: "Where to look things up" },
};
const OPS = { create: "Created", edit: "Edited", delete: "Forgotten" };
const SOURCES = { tool: "in a chat", extract: "after a chat", dream: "while tidying", edit: "on request" };

interface Summary {
  slug: string;
  name: string;
  description: string;
  type: keyof typeof TYPES;
  version: number;
  updatedAt: number;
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
  forgotten?: boolean;
}

interface StandingEdit {
  id: string;
  text: string;
  authorId: string;
  createdAt: number;
}

interface Change {
  slug: string;
  name: string;
  op: keyof typeof OPS;
}

interface Listing {
  index: string;
  omitted: number;
  writable: boolean;
  pages: Summary[];
  edits: StandingEdit[];
}

interface Reading {
  slug: string;
  page: Page | null;
  revisions: Revision[];
  linkedFrom: string[];
  past: Page | null;
  problem: string;
}

export interface BotPagesView {
  open(slug: string | null): void;
}

const scoped = (path: string, botId: string): string => `${path}?scope=${encodeURIComponent(`persona:${botId}`)}`;
const pagesPath = (botId: string, slug = ""): string =>
  scoped(`/api/memory/pages${slug && `/${encodeURIComponent(slug)}`}`, botId);
const editsPath = (botId: string, id = ""): string =>
  scoped(`/api/memory/edits${id && `/${encodeURIComponent(id)}`}`, botId);

const linkText = (text: string): string =>
  [...text].map((char) => ("\\`*_[]<>&~|".includes(char) ? `\\${char}` : char)).join("");

function wikiLinked(prose: string, link: (slug: string, label: string) => string | null): string {
  let out = "";
  let from = 0;
  for (let at = prose.indexOf("[["); at >= 0; at = prose.indexOf("[[", from)) {
    const end = prose.indexOf("]]", at + 2);
    if (end < 0) break;
    const [target = "", label = ""] = prose.slice(at + 2, end).split("|");
    const slug = target.trim();
    const made = link(slug.endsWith(".md") ? slug.slice(0, -3) : slug, label.trim());
    out += prose.slice(from, at) + (made ?? prose.slice(at, end + 2));
    from = end + 2;
  }
  return out + prose.slice(from);
}

function outsideCode(body: string, rewrite: (prose: string) => string): string {
  let fenced = false;
  return body
    .split("\n")
    .map((line) => {
      const start = line.trimStart();
      const fence = start.startsWith("```") || start.startsWith("~~~");
      if (fence) fenced = !fenced;
      if (fence || fenced) return line;
      return line
        .split("`")
        .map((part, i) => (i % 2 ? part : rewrite(part)))
        .join("`");
    })
    .join("\n");
}

function who(id: string | null): string {
  const scope = personalScopeOf(id);
  if (!scope) return "";
  return id === appState.me?.user || scope === appState.me?.personalScope ? "You" : scopePersonLabel(scope);
}

const byline = (id: string | null, at: number): string => [who(id), relTime(at)].filter(Boolean).join(" · ");

const indexed = (found: Listing): string =>
  `${(found.pages.length - found.omitted).toLocaleString()} of ${found.pages.length.toLocaleString()}`;

const fact = (label: string, body: unknown): TemplateResult =>
  html`<div class="skill-fact">
    <h3>${label}</h3>
    <div class="skill-fact-body">${body}</div>
  </div>`;

export function showBotPages(
  host: HTMLElement,
  bot: { id: string; name: string },
  opts: {
    page: string | null;
    href: (slug: string | null) => string;
    pushUrl: (slug: string | null) => void;
    onBack: () => void;
  },
): BotPagesView {
  const { href } = opts;
  let listing: Listing | null = null;
  let loaded = false;
  let problem = "";
  let reading: Reading | null = null;
  let loads = 0;
  let versions = 0;
  let refreshes = 0;
  let asked = "";
  let asking = false;
  let askProblem = "";
  let outcome: { text: string; changes: Change[] } | null = null;
  let removing = false;
  let removeProblem = "";

  const named = (slug: string): Summary | undefined => listing?.pages.find((page) => page.slug === slug);

  const learnNames = (ids: Array<string | null>): void => {
    const people = ids.flatMap((id) => personalScopeOf(id) ?? []);
    void loadScopeLabels(people).then((found) => found && draw());
  };

  const refresh = async (): Promise<void> => {
    const turn = ++refreshes;
    try {
      const found = await api<Listing>(pagesPath(bot.id));
      if (turn !== refreshes) return;
      listing = found;
      problem = "";
      learnNames(found.edits.map((edit) => edit.authorId));
    } catch (e) {
      if (turn !== refreshes) return;
      problem = errMessage(e, "Couldn't load pages.");
    }
    loaded = true;
    draw();
  };

  const load = async (r: Reading): Promise<void> => {
    const turn = ++loads;
    try {
      const found = await api<Pick<Reading, "revisions" | "linkedFrom"> & { page: Page }>(pagesPath(bot.id, r.slug));
      if (turn !== loads) return;
      Object.assign(r, found, { past: null, problem: "" });
      learnNames(found.revisions.map((revision) => revision.by));
    } catch (e) {
      if (turn !== loads) return;
      Object.assign(r, { page: null, past: null });
      r.problem = errMessage(e, "Couldn't load this page.");
    }
    draw();
  };

  const showVersion = async (r: Reading, version: number): Promise<void> => {
    const turn = ++versions;
    let past: Page | null = null;
    r.problem = "";
    if (version !== r.page?.version)
      try {
        past = (await api<{ page: Page }>(`${pagesPath(bot.id, r.slug)}&version=${version}`)).page;
      } catch (e) {
        if (turn !== versions) return;
        r.problem = errMessage(e, "Couldn't load that version.");
        return draw();
      }
    if (turn !== versions) return;
    r.past = past;
    draw();
  };

  const open = (slug: string | null): void => {
    loads += 1;
    versions += 1;
    reading = slug ? { slug, page: null, revisions: [], linkedFrom: [], past: null, problem: "" } : null;
    if (reading && slug !== INDEX) void load(reading);
    draw();
    host.scrollTop = 0;
  };

  const follow =
    (slug: string | null) =>
    (event: MouseEvent): void => {
      if (!isPlainLeftClick(event)) return;
      event.preventDefault();
      opts.pushUrl(slug);
      open(slug);
    };

  const followBodyLink = (event: MouseEvent): void => {
    const target = (event.target as Element).closest?.("a[href]")?.getAttribute("href");
    const page = listing?.pages.find((candidate) => href(candidate.slug) === target);
    if (page) follow(page.slug)(event);
  };

  const submit = async (): Promise<void> => {
    const text = asked.trim();
    if (!text || asking) return;
    asking = true;
    askProblem = "";
    draw();
    try {
      const applied = await api<{ edit: StandingEdit; changes: Change[] }>(editsPath(bot.id), {
        method: "POST",
        body: JSON.stringify({ text }),
      });
      outcome = { text: applied.edit.text, changes: applied.changes };
      asked = "";
      const current = reading;
      if (current && applied.changes.some((change) => change.slug === current.slug)) void load(current);
      await refresh();
    } catch (e) {
      askProblem = errMessage(e, "Couldn't apply that.");
    }
    asking = false;
    draw();
  };

  const remove = async (edit: StandingEdit): Promise<void> => {
    removing = true;
    removeProblem = "";
    draw();
    try {
      await api(editsPath(bot.id, edit.id), { method: "DELETE", body: "{}" });
    } catch (e) {
      removeProblem = errMessage(e, "Couldn't remove that edit.");
    }
    await refresh();
    removing = false;
    draw();
  };

  const linked = (body: string): string =>
    outsideCode(body, (prose) =>
      wikiLinked(prose, (slug, label) => {
        const page = named(slug);
        return page ? `[${linkText(label || page.name)}](<${href(page.slug)}>)` : null;
      }),
    );

  const pageLinks = (slugs: string[]): TemplateResult[] =>
    slugs.flatMap((slug) => {
      const page = named(slug);
      return page
        ? html`<a class="bot-pages-link" href=${href(slug)} dir="auto" @click=${follow(slug)}>${page.name}</a>`
        : [];
    });

  const revisionText = (revision: Revision): string => `${OPS[revision.op]} ${SOURCES[revision.source]}`;

  const revisions = (r: Reading, shown: Page): TemplateResult =>
    html`<ol class="bot-pages-history">
      ${r.revisions.map((revision) => {
        const when = byline(revision.by, revision.at);
        const text = html`<span>v${revision.version} · ${revisionText(revision)}</span
          ><span class="skill-fact-sub">${revision.forgotten ? `${when} · forgotten` : when}</span>`;
        return html`<li>
          ${
            revision.op === "delete" || revision.forgotten
              ? text
              : html`<button
                  class="link-button"
                  type="button"
                  aria-current=${revision.version === shown.version ? "true" : nothing}
                  @click=${() => void showVersion(r, revision.version)}
                >
                  ${text}
                </button>`
          }
        </li>`;
      })}
    </ol>`;

  const facts = (r: Reading, shown: Page): TemplateResult => {
    const to = pageLinks(shown.links);
    const from = pageLinks(r.linkedFrom);
    return html`${fact(
      "Type",
      html`${TYPES[shown.type].label}<span class="skill-fact-sub">${TYPES[shown.type].about}</span>`,
    )}
    ${to.length ? fact("Links to", to) : nothing} ${from.length ? fact("Linked from", from) : nothing}
    ${r.revisions.length ? fact("History", revisions(r, shown)) : nothing}`;
  };

  const pastBanner = (r: Reading, past: Page, latest: number): TemplateResult => {
    const revision = r.revisions.find((candidate) => candidate.version === past.version);
    return html`<div class="cron-banner" role="status">
      <span>Version ${past.version}${revision ? ` · ${revisionText(revision)} ${relTime(revision.at)}` : ""}</span>
      <div class="cron-banner-actions">
        <button class="btn" type="button" @click=${() => void showVersion(r, latest)}>Back to latest</button>
      </div>
    </div>`;
  };

  const docTpl = (parts: {
    title: string;
    lede: string;
    label: string;
    notice?: unknown;
    main: unknown;
    facts: unknown;
  }): TemplateResult =>
    html`<article class="skill-doc bot-pages-doc">
      <a class="context-back" href=${href(null)} @click=${follow(null)}>${icon(ArrowLeft, 15)}<span>Pages</span></a>
      ${parts.notice ?? nothing}
      <div class="skill-doc-grid">
        <header class="skill-doc-head">
          <h1 class="skill-doc-title"><span dir="auto">${parts.title}</span></h1>
          <p class="skill-doc-lede" dir="auto">${parts.lede}</p>
        </header>
        <hr class="skill-doc-rule" />
        <section class="skill-doc-main" aria-label=${parts.label} @click=${followBodyLink}>${parts.main}</section>
        <aside class="skill-facts" aria-label=${`About this ${parts.label.toLowerCase()}`}>${parts.facts}</aside>
      </div>
    </article>`;

  const sheet = (body: string): TemplateResult => html`<div class="skill-sheet assistant-body">${markdown(body)}</div>`;

  const doc = (r: Reading): TemplateResult => {
    const shown = r.past ?? r.page;
    const known = shown ?? named(r.slug);
    let main: TemplateResult = html`<div class="skill-sheet skill-skeleton" role="status" aria-label="Loading page">
      ${[38, 92, 97, 84, 0, 95, 89, 61].map((width) => html`<span class="bone" style=${`width:${width}%`}></span>`)}
    </div>`;
    if (shown) main = sheet(linked(shown.body));
    else if (r.problem) main = html`<div class="skill-sheet skill-sheet-note" role="alert">${r.problem}</div>`;
    return docTpl({
      title: known?.name ?? r.slug,
      lede: known?.description ?? "",
      label: "Page",
      notice: html`${r.past && r.page ? pastBanner(r, r.past, r.page.version) : nothing}
      ${shown && r.problem ? html`<div class="form-error" role="alert">${r.problem}</div>` : nothing}`,
      main,
      facts: shown ? facts(r, shown) : nothing,
    });
  };

  const indexDoc = (found: Listing): TemplateResult => {
    const body = found.pages.reduce(
      (text, page) => text.replaceAll(`](${page.slug}.md)`, `](<${href(page.slug)}>)`),
      found.index,
    );
    return docTpl({
      title: "Index",
      lede: `What ${bot.name} reads at the start of every conversation.`,
      label: "Index",
      main: sheet(body),
      facts: html`${fact("Lists", `${indexed(found)} pages`)}
      ${
        found.omitted
          ? fact("Left out", `The oldest ${found.omitted.toLocaleString()}. ${bot.name} can still look them up.`)
          : nothing
      }`,
    });
  };

  const row = (slug: string, title: string, about: string, meta: unknown): TemplateResult =>
    html`<a class="list-row bot-pages-row" href=${href(slug)} @click=${follow(slug)}>
      <span class="bot-pages-row-text">
        <span class="list-row-title" dir="auto">${title}</span>
        <span class="bot-pages-row-about" dir="auto">${about}</span>
      </span>
      <span class="list-row-meta">${meta}</span>
    </a>`;

  const rows = (found: Listing): TemplateResult => {
    if (!found.pages.length)
      return html`<div class="empty compact">${bot.name} hasn't written anything down yet.</div>`;
    return listRowsTpl([
      row(
        INDEX,
        "Index",
        `What ${bot.name} reads at the start of every conversation`,
        html`<span class="list-row-date">${found.omitted ? indexed(found) : "Every page"}</span>`,
      ),
      ...found.pages.map((page) =>
        row(
          page.slug,
          page.name,
          page.description,
          html`<span class="badge">${TYPES[page.type].label}</span
            ><span class="list-row-date">${relTime(page.updatedAt)}</span>`,
        ),
      ),
    ]);
  };

  const askBox = (): TemplateResult => {
    const label = `Tell ${bot.name} what to remember or forget`;
    return html`<form
        class="bot-pages-ask"
        @submit=${(event: Event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <textarea
          rows="1"
          aria-label=${label}
          placeholder=${`${label}…`}
          ?readonly=${asking}
          .value=${live(asked)}
          @input=${(event: Event) => {
            const empty = !asked.trim();
            asked = (event.target as HTMLTextAreaElement).value;
            if (empty !== !asked.trim()) draw();
          }}
          @keydown=${(event: KeyboardEvent) => {
            if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
            event.preventDefault();
            void submit();
          }}
        ></textarea>
        <button class="send-btn" type="submit" aria-label="Apply" ?disabled=${asking || !asked.trim()}>
          ${icon(ArrowUp, 18)}
        </button>
      </form>
      ${askProblem ? html`<div class="form-error" role="alert">${askProblem}</div>` : nothing}
      <div role="status" aria-label="What changed">${result()}</div>`;
  };

  const result = (): TemplateResult | typeof nothing => {
    if (asking)
      return html`<p class="bot-pages-working">${workingWave()}<span>${bot.name} is updating its pages…</span></p>`;
    if (!outcome) return nothing;
    return html`<div class="bot-pages-outcome">
      <p class="bot-pages-said" dir="auto">${outcome.text}</p>
      ${
        outcome.changes.length
          ? html`<ul>
              ${outcome.changes.map(
                (change) =>
                  html`<li>
                    <span class="bot-pages-op">${OPS[change.op]}</span>
                    ${
                      change.op === "delete"
                        ? html`<span dir="auto">${change.name}</span>`
                        : html`<a
                            class="bot-pages-link"
                            href=${href(change.slug)}
                            dir="auto"
                            @click=${follow(change.slug)}
                            >${change.name}</a
                          >`
                    }
                  </li>`,
              )}
            </ul>`
          : html`<p class="bot-pages-op">No pages changed.</p>`
      }
    </div>`;
  };

  const editsTpl = (edits: StandingEdit[]): TemplateResult =>
    html`<aside class="bot-pages-edits" aria-label="Standing edits">
      <h2>Standing edits</h2>
      ${
        edits.length
          ? html`<ul>
              ${edits.map(
                (edit) =>
                  html`<li>
                    <span>
                      <span class="bot-pages-said" dir="auto">${edit.text}</span>
                      <span class="skill-fact-sub">${byline(edit.authorId, edit.createdAt)}</span>
                    </span>
                    <button
                      class="chip-x"
                      type="button"
                      aria-label=${`Remove “${edit.text}”`}
                      ?disabled=${removing}
                      @click=${() => void remove(edit)}
                    >
                      ${icon(X, 14)}
                    </button>
                  </li>`,
              )}
            </ul>`
          : nothing
      }
      ${removeProblem ? html`<div class="form-error" role="alert">${removeProblem}</div>` : nothing}
      <p class="skill-fact-sub">
        ${
          edits.length
            ? "Removing one stops it applying. Pages it already changed stay as they are."
            : `What you tell ${bot.name} is kept here and stays in force until you remove it.`
        }
      </p>
    </aside>`;

  const list = (body: unknown): TemplateResult =>
    html`<div class="bot-page bot-pages">
      <div class="bot-manage-topbar">${listBackLink(bot.name, opts.onBack)}</div>
      ${listPageHeadTpl({ title: "Pages", subtitle: `What ${bot.name} remembers, on pages it writes and updates itself.` })}
      ${problem ? html`<div class="form-error" role="alert">${problem}</div>` : nothing} ${body}
    </div>`;

  const view = (): TemplateResult => {
    if (reading && reading.slug !== INDEX) return doc(reading);
    if (!loaded) return list(html`<p class="hint" role="status">Loading…</p>`);
    if (!listing) return list(nothing);
    if (reading) return indexDoc(listing);
    return list(
      html`<div class="bot-pages-grid">
        <div class="bot-pages-main">${listing.writable ? askBox() : nothing} ${rows(listing)}</div>
        ${listing.writable ? editsTpl(listing.edits) : nothing}
      </div>`,
    );
  };

  const draw = (): void => {
    render(view(), host);
  };

  stopWatchingBots();
  open(opts.page);
  void refresh();
  return { open };
}
