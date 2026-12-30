import { html, nothing, render } from "lit";
import { conversationSource, messageSourceLabel, readMessageSource } from "../../../chassis/src/client-surface.ts";
import { markdown } from "../message-markdown.ts";
import { formatMessageTime } from "../message-time.ts";
import { relTime } from "../ui.ts";
import { empty, pageHeader, skeleton, skeletonCard } from "./shared.ts";
import type { AdminPage } from "./sections.ts";
import { loadAdminScopeLabels, lockedSessions, shortName } from "./history.ts";
import { isUserMessage, type Item, type ItemKind } from "../items.ts";

type Row = Record<string, any>;

const PAGE_SIZE = 500;

const PROSE_KINDS = new Set<ItemKind>(["UserMessage", "SteeringMessage", "AgentMessage", "ContextCompaction"]);
const KIND_LABELS: Partial<Record<ItemKind, string>> = {
  UserMessage: "user",
  SteeringMessage: "user",
  Reasoning: "thinking",
  ToolCall: "tool_call",
  ToolResult: "tool_result",
  Elicitation: "approval_request",
  ElicitationResponse: "approval_resolved",
};

function kindLabel(item: Item): string {
  if (item.kind === "AgentMessage") {
    if (item.variant === "narration") return "text";
    return item.variant === "files_delivered" ? "delivery" : "assistant";
  }
  return KIND_LABELS[item.kind] ?? "system";
}

function itemText(item: Item): string {
  if (PROSE_KINDS.has(item.kind) && item.text !== null) return item.text;
  if (typeof item.body.text === "string") return item.body.text;
  if (PROSE_KINDS.has(item.kind)) return "";
  if (item.kind === "Reasoning") return item.text || (item.body.redacted ? "[redacted thinking]" : "");
  const { sessionId: _s, seq: _q, createdAt: _c, kind: _k, truncated: _t, body, ...columns } = item;
  return JSON.stringify(
    { ...Object.fromEntries(Object.entries(columns).filter(([, value]) => value !== null)), ...body },
    null,
    2,
  );
}

function units(data: Row) {
  const items: Item[] = data.items || [];
  const results = new Map<string, Item>();
  for (const e of items) if (e.kind === "ToolResult" && !results.has(e.callId)) results.set(e.callId, e);
  const paired = new Set<Item>();
  const out: Row[] = [];
  for (const e of items) {
    if (paired.has(e)) continue;
    const result = e.kind === "ToolCall" ? results.get(e.callId) : undefined;
    if (result) paired.add(result);
    out.push({ item: e, result, at: e.createdAt || 0 });
  }
  for (const event of data.deliveryEvents || []) out.push({ event, at: event.createdAt || 0 });
  return out.sort((a, b) => a.at - b.at);
}

const head = (label: unknown, at: number, extra: unknown = nothing) =>
  html`<span class="entry-label">${label}</span>${extra}<span class="when">${formatMessageTime(at)}</span>`;

const itemSource = (item: Item): string | null => messageSourceLabel(readMessageSource(item.body.source));

function unit(u: Row, session: Row, fullItem: (item: Item) => Promise<Item>) {
  if (u.event) {
    const e = u.event;
    const surface = e.destination?.type === "slack" ? "Slack" : e.destination?.type || "Delivery";
    let label = e.origin?.label || "Delivery event";
    if (e.type === "outbound_delivery") label = `${surface} delivery`;
    if (e.shadow) label = "Shadow delivery";
    const lines = [
      e.destination?.onBehalfOf && "from " + e.destination.onBehalfOf,
      e.destination?.target && "to " + e.destination.target,
      e.text,
    ];
    return html`<details class="entry delivery-event-entry">
      <summary class="who">
        ${head(label, e.createdAt, e.expiredAt ? html`<span class="entry-label">never sent</span>` : nothing)}
      </summary>
      <pre>${lines.filter(Boolean).join("\n")}</pre>
    </details>`;
  }
  const e: Item = u.item;
  const type = kindLabel(e);
  if (type === "user" || type === "assistant") {
    const label =
      type === "assistant"
        ? "Assistant"
        : e.body.name || (session.origin && e === session.first ? session.origin.label : "User");
    const source = type === "user" ? itemSource(e) : null;
    const meta = html`${source ? html`<span class="dense-tag">${source}</span>` : nothing}<span class="when"
        >#${e.seq}</span
      >`;
    return html`<div class=${"entry message-entry " + type + "-entry"}>
      <div class="who">${head(label, e.createdAt, meta)}</div>
      <div class="message-body">${markdown(itemText(e))}</div>
    </div>`;
  }
  const label =
    type === "tool_call"
      ? String(e.tool || e.body.name || "tool") +
        (u.result ? (u.result.body.error && " · error") || "" : " · pending result")
      : type.replaceAll("_", " ");
  const source = itemSource(e);
  const meta = source ? html`<span class="dense-tag">${source}</span>` : nothing;
  let shown: Item[] = u.result ? [e, u.result] : [e];
  let failure = "";
  const draw = (details: HTMLDetailsElement) =>
    render(
      details.open
        ? html`${shown.map((item) => html`<pre>${itemText(item)}</pre>`)}
          ${
            shown.some((item) => item.truncated)
              ? html`<button class="btn compact" type="button" @click=${() => showFull(details)}>
                  Show full output
                </button>`
              : nothing
          }
          ${failure ? empty(failure) : nothing}`
        : nothing,
      details.lastElementChild as HTMLElement,
    );
  const showFull = async (details: HTMLDetailsElement) => {
    try {
      shown = await Promise.all(shown.map(fullItem));
      failure = "";
    } catch (error) {
      failure = (error as Error).message;
    }
    draw(details);
  };
  const toggle = (event: Event) => draw(event.currentTarget as HTMLDetailsElement);
  return html`<details
    class=${"entry " + ({ thinking: "thinking-entry", system: "system-entry" }[type] ?? "tool-entry")}
    @toggle=${toggle}
  >
    <summary class="who">${head(label, e.createdAt, meta)}</summary>
    <div></div>
  </details>`;
}

export async function mount(page: AdminPage) {
  const id = page.session!;
  const limit = Number(page.params.get("limit")) || PAGE_SIZE;
  const within = page.scope.startsWith("org:") ? null : page.scope;
  const back = pageHeader({
    back: { label: "Conversations", href: page.href("history", { scope: within }) },
    title: "Conversation",
  });
  render(
    html`${back}
      <div class="detail">${skeleton("Loading transcript…", skeletonCard())}</div>`,
    page.host,
  );
  const query = "scope=" + encodeURIComponent(page.scope);
  const fullItem = async (item: Item): Promise<Item> => {
    if (!item.truncated) return item;
    const full = await page.api("GET", `/api/sessions/${encodeURIComponent(id)}/items/${item.seq}?${query}`);
    if (!full.ok) throw new Error(full.data?.message || `Failed to load the full output (${full.status}).`);
    return full.data.item;
  };
  const [result, errors] = await Promise.all([
    page.api("GET", "/api/sessions/" + encodeURIComponent(id) + "?" + query + "&view=transcript&limit=" + limit),
    page.fullAdmin ? page.api("GET", "/api/errors?" + query + "&sessionId=" + encodeURIComponent(id)) : null,
    loadAdminScopeLabels(page, [page.scope]),
  ]);
  if (!page.current()) return;
  if (!result.ok)
    return render(
      html`${back}
        <div class="detail">
          ${
            result.data?.error === "locked"
              ? lockedSessions(page, () => void mount(page))
              : result.data?.message || `Failed to load transcript (${result.status}).`
          }
        </div>`,
      page.host,
    );
  const data = result.data;
  const session = { ...data.session, origin: data.hasMore ? null : data.origin };
  session.first = (data.items || []).find(isUserMessage);
  const scope = within ?? (session.scopeId || page.scope);
  await loadAdminScopeLabels(page, [scope]);
  if (!page.current()) return;
  const list = units(data);
  const errorRows: Row[] = errors?.ok ? errors.data?.errors || [] : [];
  render(
    html`${pageHeader({
        back: {
          label: "Conversations",
          href: page.href("history", { scope: scope.startsWith("org:") ? null : scope }),
        },
        title: data.origin?.label || "Conversation",
        context: [
          shortName(scope),
          messageSourceLabel(conversationSource(session.firstUserSource, session.surface)),
          session.createdAt ? "created " + relTime(session.createdAt) : "",
        ]
          .filter(Boolean)
          .join(" · "),
      })}
      <div class="detail">
        ${
          errorRows.length
            ? html`<div class="error-strip">
                <div class="error-strip-head">
                  ${errorRows.length} error${errorRows.length === 1 ? "" : "s"} logged in this session
                </div>
                ${errorRows
                  .slice(0, 5)
                  .map(
                    (e) =>
                      html`<div class="error-strip-row">
                        <span class="mono" title=${e.message || ""}
                          >${String(e.message || "(no message)").split("\n")[0]}</span
                        ><span class="subline"
                          >${[e.category || "uncategorized", e.code, relTime(e.ts)].filter(Boolean).join(" · ")}</span
                        >
                      </div>`,
                  )}
              </div>`
            : nothing
        }
        ${
          list.length
            ? html`<div class="transcript-stream">
                ${data.hasMore ? html`<a class="load-earlier more" href=${page.href("history", { scope: within, limit: limit * 4 }, "/s/" + encodeURIComponent(id))}>Load earlier messages</a>` : nothing}
                ${list.map((u) => unit(u, session, fullItem))}
              </div>`
            : html`<p class="empty">No entries.</p>`
        }
      </div>`,
    page.host,
  );
  if (!page.params.get("limit")) page.host.lastElementChild?.scrollIntoView({ block: "end" });
}
