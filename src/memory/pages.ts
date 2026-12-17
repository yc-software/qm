import type { ScopeId } from "../types.ts";
import { TOPIC_BODY_MARK } from "./notebook.ts";

export const PAGE_TYPES = ["user", "feedback", "project", "reference"] as const;
export type PageType = (typeof PAGE_TYPES)[number];

const PAGE_NAME_CHARS = 80;
const PAGE_DESCRIPTION_CHARS = 150;
const PAGE_BODY_CHARS = 25_000;
const PAGE_SLUG_CHARS = 64;
export const PAGE_INDEX_LINES = 200;
const PAGE_INDEX_BYTES = 25_000;

export type PageSource = "tool" | "extract" | "dream" | "web";
export type PageOp = "create" | "edit" | "forget";

export interface MemoryPage {
  scope: ScopeId;
  slug: string;
  name: string;
  description: string;
  type: PageType;
  body: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  updatedBy: string | null;
  links: string[];
  legacyFactId?: string;
}

export interface PageDraft {
  name: string;
  description: string;
  type: PageType;
  body: string;
}

export interface PageRevision {
  version: number;
  at: number;
  by: string | null;
  op: PageOp;
  source: PageSource;
}

export interface ForgottenPage {
  slug: string;
  name: string;
  version: number;
  at: number;
  source: PageSource;
}

export class PageChanged extends Error {
  readonly current: MemoryPage | undefined;
  constructor(message: string, current?: MemoryPage) {
    super(message);
    this.current = current;
  }
}

export class PageForgotten extends Error {
  readonly forgotten: ForgottenPage;
  constructor(message: string, forgotten: ForgottenPage) {
    super(message);
    this.forgotten = forgotten;
  }
}

export class PageInvalid extends Error {}

const isSlugChar = (c: string) => (c >= "a" && c <= "z") || (c >= "0" && c <= "9");

export function pageSlug(name: string): string {
  let out = "";
  for (const c of name.normalize("NFKD").toLowerCase()) {
    if (isSlugChar(c)) out += c;
    else if (out && !out.endsWith("-")) out += "-";
    if (out.length >= PAGE_SLUG_CHARS) break;
  }
  while (out.endsWith("-")) out = out.slice(0, -1);
  return out || "page";
}

export function isPageSlug(slug: string): boolean {
  return (
    slug.length > 0 &&
    slug.length <= PAGE_SLUG_CHARS &&
    !slug.startsWith("-") &&
    !slug.endsWith("-") &&
    [...slug].every((c) => isSlugChar(c) || c === "-")
  );
}

function outsideCode(body: string): string {
  let fenced = false;
  const prose: string[] = [];
  for (const line of body.split("\n")) {
    const start = line.trimStart();
    if (start.startsWith("```") || start.startsWith("~~~")) {
      fenced = !fenced;
      continue;
    }
    if (!fenced)
      prose.push(
        line
          .split("`")
          .filter((_, i) => i % 2 === 0)
          .join(" "),
      );
  }
  return prose.join("\n");
}

export function pageLinks(markdown: string): string[] {
  const links: string[] = [];
  const body = outsideCode(markdown);
  let at = body.indexOf("[[");
  while (at >= 0) {
    const end = body.indexOf("]]", at + 2);
    if (end < 0) break;
    const target = (body.slice(at + 2, end).split("|")[0] ?? "").trim();
    const slug = target.endsWith(".md") ? target.slice(0, -3) : target;
    if (isPageSlug(slug) && !links.includes(slug)) links.push(slug);
    at = body.indexOf("[[", end + 2);
  }
  return links;
}

const oneLine = (text: string) => text.split("\n").join(" ").trim();

export function checkedDraft(draft: Partial<PageDraft>): PageDraft {
  const name = oneLine(String(draft.name ?? ""));
  const description = oneLine(String(draft.description ?? ""));
  const body = String(draft.body ?? "").trim();
  const type = draft.type ?? "project";
  if (!name) throw new PageInvalid("A page needs a name.");
  if (name.length > PAGE_NAME_CHARS) throw new PageInvalid(`A page name is at most ${PAGE_NAME_CHARS} characters.`);
  if (!description) throw new PageInvalid("A page needs a one-line description.");
  if (description.length > PAGE_DESCRIPTION_CHARS)
    throw new PageInvalid(`A page description is at most ${PAGE_DESCRIPTION_CHARS} characters.`);
  if (!PAGE_TYPES.includes(type)) throw new PageInvalid(`A page type is one of ${PAGE_TYPES.join(", ")}.`);
  if (!body) throw new PageInvalid("A page needs a body.");
  if (body.length > PAGE_BODY_CHARS) throw new PageInvalid(`A page body is at most ${PAGE_BODY_CHARS} characters.`);
  return { name, description, type, body };
}

export function pageIndexLine(page: Pick<MemoryPage, "slug" | "name" | "description">): string {
  return `- [${page.name}](${page.slug}.md) — ${page.description}`;
}

export interface PageIndex {
  text: string;
  lines: { slug: string; line: string }[];
  omitted: number;
}

export function renderPageIndex(
  pages: readonly MemoryPage[],
  limits: { maxLines?: number; maxBytes?: number } = {},
): PageIndex {
  const maxLines = limits.maxLines ?? PAGE_INDEX_LINES;
  const maxBytes = limits.maxBytes ?? PAGE_INDEX_BYTES;
  const lines: PageIndex["lines"] = [];
  let bytes = 0;
  for (const page of [...pages].sort((a, b) => b.updatedAt - a.updatedAt || a.slug.localeCompare(b.slug))) {
    const line = pageIndexLine(page);
    const size = Buffer.byteLength(line) + 1;
    if (lines.length === maxLines || bytes + size > maxBytes) break;
    bytes += size;
    lines.push({ slug: page.slug, line });
  }
  return { text: lines.map((l) => l.line).join("\n"), lines, omitted: pages.length - lines.length };
}

export function pageMarkdown(
  page: Pick<MemoryPage, "slug" | "name" | "description" | "type" | "body" | "version" | "updatedAt">,
): string {
  return [
    "---",
    `name: ${page.name}`,
    `description: ${page.description}`,
    `type: ${page.type}`,
    `version: ${page.version}`,
    `updated: ${new Date(page.updatedAt).toISOString().slice(0, 10)}`,
    "---",
    "",
    page.body,
  ].join("\n");
}

const clipped = (text: string, chars: number) => (text.length > chars ? `${text.slice(0, chars - 1)}…` : text);

export function legacyFactDraft(text: string): PageDraft {
  const at = text.indexOf(TOPIC_BODY_MARK);
  const head = oneLine(at < 0 ? text : text.slice(0, at));
  const body = (at < 0 ? text : text.slice(at + TOPIC_BODY_MARK.length)).trim() || head;
  const dash = head.indexOf(" — ");
  const name = clipped(dash < 0 ? head : head.slice(0, dash), at < 0 ? 60 : PAGE_NAME_CHARS) || "Note";
  const description = clipped(dash < 0 ? head : head.slice(dash + 3), PAGE_DESCRIPTION_CHARS) || name;
  return { name, description, type: "project", body };
}
