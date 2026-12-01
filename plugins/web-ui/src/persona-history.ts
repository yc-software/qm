import { html, nothing, type TemplateResult } from "lit";
import { ChevronRight, History, RotateCcw } from "lucide";
import { api, type ProjectIcon } from "./core-bridge";
import { errMessage } from "../../chassis/src/errors";
import { icon } from "./icons";
import { projectIconTpl } from "./project-icon";
import { relTime } from "./ui";

interface Version {
  version: number;
  name: string;
  description: string;
  instructions: string;
  icon?: ProjectIcon;
  restoredFrom?: number;
  editedBy: string;
  editedAt: number | string;
}

interface HistoryEntry {
  open: boolean;
  versions: Version[] | null;
  more: boolean;
  loading: boolean;
  viewing: number | null;
  error: string;
  seq: number;
}

interface HistoryPersona {
  id: string;
  name: string;
  version: number;
}

export interface HistoryOptions {
  persona: HistoryPersona;
  canEdit: boolean;
  action: (label: string, glyph: Parameters<typeof icon>[0], run: () => void) => TemplateResult;
  redraw: () => void;
  restored: (persona: unknown, flash: string) => void;
  failed: (message: string) => void;
}

const PAGE = 20;

const historyState = new Map<string, HistoryEntry>();

function historyFor(id: string): HistoryEntry {
  let entry = historyState.get(id);
  if (!entry) {
    entry = { open: false, versions: null, more: false, loading: false, viewing: null, error: "", seq: 0 };
    historyState.set(id, entry);
  }
  return entry;
}

function reset(entry: HistoryEntry): void {
  entry.seq += 1;
  entry.loading = false;
  entry.versions = null;
  entry.more = false;
  entry.viewing = null;
  entry.error = "";
}

const base = (id: string) => `/api/personas/${encodeURIComponent(id)}/versions`;

async function loadPage(persona: HistoryPersona, redraw: () => void): Promise<void> {
  const entry = historyFor(persona.id);
  const seq = ++entry.seq;
  const before = entry.versions?.at(-1)?.version;
  entry.loading = true;
  redraw();
  try {
    const page = await api<{ versions: Version[]; more: boolean }>(
      `${base(persona.id)}?full=1&limit=${PAGE}${before ? `&before=${before}` : ""}`,
    );
    if (seq !== entry.seq || !entry.open) return;
    entry.versions = [...(entry.versions ?? []), ...page.versions];
    entry.more = page.more;
    entry.error = "";
  } catch (e) {
    if (seq !== entry.seq || !entry.open) return;
    entry.versions ??= [];
    entry.error = errMessage(e, "Couldn't load history.");
  }
  entry.loading = false;
  redraw();
}

function fieldTpl(label: string, value: TemplateResult | string): TemplateResult {
  return html`<div class="persona-version-field">
    <b>${label}</b>
    <div dir="auto">${value}</div>
  </div>`;
}

function versionTpl(version: Version): TemplateResult {
  return html`<div class="persona-version-changes">
    ${fieldTpl("Name", version.name)} ${fieldTpl("Icon", projectIconTpl(version.icon, 16) ?? "Default")}
    ${fieldTpl("Description", version.description || "—")}
    ${fieldTpl(
      "Instructions",
      html`<pre class="persona-version-text">${version.instructions || "No instructions."}</pre>`,
    )}
  </div>`;
}

function summaryLine(version: Version): string {
  if (version.restoredFrom) return `restored v${version.restoredFrom}`;
  return version.version === 1 ? "created" : "";
}

export function historySectionTpl(opts: HistoryOptions): TemplateResult {
  const { persona, redraw } = opts;
  const entry = historyFor(persona.id);
  if (entry.open && entry.versions && entry.versions[0] && entry.versions[0].version < persona.version) reset(entry);
  if (entry.open && entry.versions === null && !entry.loading) void loadPage(persona, redraw);
  const toggle = () => {
    entry.open = !entry.open;
    reset(entry);
    redraw();
  };
  const view = (version: number) => {
    entry.viewing = entry.viewing === version ? null : version;
    redraw();
  };
  const restore = async (version: number) => {
    if (!window.confirm(`Restore ${persona.name} to v${version}? This saves it as a new version.`)) return;
    try {
      const r = await api<{ persona: unknown }>(`${base(persona.id)}/${version}/restore`, {
        method: "POST",
        body: "{}",
      });
      reset(entry);
      opts.restored(r.persona, `Restored v${version}.`);
    } catch (e) {
      opts.failed(errMessage(e, "Couldn't restore."));
    }
  };
  const row = (version: Version) => {
    const viewing = entry.viewing === version.version;
    const current = version.version === persona.version;
    const summary = summaryLine(version);
    const at = typeof version.editedAt === "number" ? version.editedAt : Date.parse(version.editedAt);
    const who = version.editedBy.split("@")[0];
    let tail: TemplateResult | typeof nothing = nothing;
    if (current) tail = html`<span class="bot-version-current">Current</span>`;
    else if (opts.canEdit)
      tail = html`<button class="bot-version-restore" type="button" @click=${() => void restore(version.version)}>
        ${icon(RotateCcw, 13)}<span>Restore</span>
      </button>`;
    return html`<li class="bot-version${current ? " current" : ""}${viewing ? " open" : ""}">
      <div class="bot-version-row">
        <button
          class="bot-version-open"
          type="button"
          aria-expanded=${viewing ? "true" : "false"}
          @click=${() => view(version.version)}
        >
          <span class="bot-version-chevron">${icon(ChevronRight, 13)}</span
          ><span class="bot-version-num">v${version.version}</span>
          <span class="bot-version-who" dir="auto">${who}${summary ? html` <em>${summary}</em>` : nothing}</span>
          <time class="bot-version-when" title=${new Date(at).toLocaleString()}>${relTime(at)}</time>
        </button>
        ${tail}
      </div>
      ${viewing ? versionTpl(version) : nothing}
    </li>`;
  };
  const body = () => {
    if (!entry.open) return nothing;
    if (entry.versions === null) return html`<p class="hint" role="status">Loading history…</p>`;
    return html`<ol class="bot-versions">
        ${entry.versions.map(row)}
      </ol>
      ${
        entry.more
          ? html`<button
              class="bot-setup-alt bot-versions-more"
              type="button"
              ?disabled=${entry.loading}
              @click=${() => void loadPage(persona, redraw)}
            >
              ${entry.loading ? "Loading…" : "Show older"}
            </button>`
          : nothing
      }
      ${entry.error ? html`<p class="composer-error" role="alert">${entry.error}</p>` : nothing}`;
  };
  return html`<section class="persona-section">
    <div class="persona-section-head">
      <h3>History</h3>
      <div class="persona-section-actions">
        ${opts.action(
          entry.open ? "Hide" : `${persona.version} version${persona.version === 1 ? "" : "s"}`,
          History,
          toggle,
        )}
      </div>
    </div>
    ${body()}
  </section>`;
}
