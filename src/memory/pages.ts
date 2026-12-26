import { Marked, type Token } from "marked";
import { flatText } from "../util/text.ts";
import { dateStr } from "./facts.ts";
import { wikiLinkExtension, type WikiLink } from "../../plugins/chassis/src/wiki-link.ts";
import type { ScopeId } from "../types.ts";

export const PAGE_TYPES = ["user", "feedback", "project", "reference"] as const;
export type PageType = (typeof PAGE_TYPES)[number];

const PAGE_SLUG_CHARS = 64;
export const PAGE_INDEX_LINES = 200;
const PAGE_INDEX_BYTES = 25_000;

export type PageSource = "tool" | "extract" | "dream" | "edit";
export type PageOp = "create" | "edit" | "delete";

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
  forgotten?: true;
}

export class PageChanged extends Error {}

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

type PageLink = Token & WikiLink;

const pageSyntax = new Marked({
  extensions: [wikiLinkExtension((link) => (isPageSlug(link.target) ? { type: "pageLink", ...link } : undefined))],
});

const isPageLink = (token: Token): token is PageLink => token.type === "pageLink";

const LITERAL_TOKENS = new Set(["code", "codespan", "html", "escape"]);

export function pageLinks(markdown: string): string[] {
  const targets = new Set<string>();
  if (markdown.includes("[["))
    pageSyntax.walkTokens(pageSyntax.lexer(markdown), (token) => {
      if (isPageLink(token)) targets.add(token.target);
    });
  return [...targets];
}

function holdsPageLink(token: Token): boolean {
  let found = false;
  pageSyntax.walkTokens([token], (inner) => void (found ||= isPageLink(inner)));
  return found;
}

function replaceInBlock(block: Token, replacement: (link: WikiLink) => string | undefined): string {
  const spans: Token[] = [];
  const inside = new Set<Token>();
  pageSyntax.walkTokens([block], (token) => {
    if (inside.has(token)) return;
    const literal =
      LITERAL_TOKENS.has(token.type) || ((token.type === "link" || token.type === "image") && !holdsPageLink(token));
    if (!literal && !isPageLink(token)) return;
    spans.push(token);
    if (literal) pageSyntax.walkTokens([token], (inner) => void (inner !== token && inside.add(inner)));
  });
  let out = "";
  let copied = 0;
  for (const token of spans) {
    const start = block.raw.indexOf(token.raw, copied);
    if (start === -1) return block.raw;
    out += block.raw.slice(copied, start) + ((isPageLink(token) ? replacement(token) : undefined) ?? token.raw);
    copied = start + token.raw.length;
  }
  return out + block.raw.slice(copied);
}

export function replacePageLinks(markdown: string, replacement: (link: WikiLink) => string | undefined): string {
  if (!markdown.includes("[[")) return markdown;
  const blocks = pageSyntax.lexer(markdown);
  if (blocks.map((block) => block.raw).join("") !== markdown) return markdown;
  return blocks.map((block) => (holdsPageLink(block) ? replaceInBlock(block, replacement) : block.raw)).join("");
}

export function checkedDraft(draft: Partial<PageDraft>): PageDraft {
  const name = flatText(String(draft.name ?? ""));
  const description = flatText(String(draft.description ?? ""));
  const body = String(draft.body ?? "").trim();
  const type = draft.type;
  if (!name) throw new PageInvalid("A page needs a name.");
  if (!description) throw new PageInvalid("A page needs a one-line description.");
  if (!type || !PAGE_TYPES.includes(type)) throw new PageInvalid(`A page type is one of ${PAGE_TYPES.join(", ")}.`);
  if (!body) throw new PageInvalid("A page needs a body.");
  return { name, description, type, body };
}

export function pageIndexLine(page: Pick<MemoryPage, "slug" | "name" | "description">): string {
  return `- [${page.name}](${page.slug}) — ${page.description}`;
}

export interface PageIndex {
  text: string;
  lines: { slug: string; line: string }[];
  omitted: number;
}

export type PageHeading = Pick<MemoryPage, "slug" | "name" | "description" | "updatedAt" | "version">;

export const pageOrder = (a: PageHeading, b: PageHeading) => b.updatedAt - a.updatedAt || a.slug.localeCompare(b.slug);

export function renderPageIndex(
  pages: readonly PageHeading[],
  limits: { maxLines?: number; maxBytes?: number } = {},
): PageIndex {
  const maxLines = limits.maxLines ?? PAGE_INDEX_LINES;
  const maxBytes = limits.maxBytes ?? PAGE_INDEX_BYTES;
  const lines: PageIndex["lines"] = [];
  let bytes = 0;
  for (const page of pages.toSorted(pageOrder)) {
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
    `updated: ${dateStr(page.updatedAt)}`,
    "---",
    "",
    page.body,
  ].join("\n");
}
