import { marked } from "marked";
import { escapeHtml } from "../../chassis/src/html-escape.ts";
import { markLink } from "./link-marks.ts";
import DOMPurify, { type Config } from "dompurify";

export const MARKDOWN_SANITIZE_CONFIG: Config = {
  USE_PROFILES: { html: true, mathMl: true, svg: true },
  ADD_TAGS: ["annotation", "semantics"],
  ADD_ATTR: ["target", "encoding"],
  FORBID_ATTR: ["srcset"],
};

export const SHARED_MARKDOWN_SANITIZE_CONFIG: Config = {
  ...MARKDOWN_SANITIZE_CONFIG,
  FORBID_TAGS: ["img", "video", "audio", "source", "iframe", "object", "embed", "style", "form"],
  FORBID_ATTR: ["href", "xlink:href", "src", "srcset", "poster", "style", "action"],
};

const LOADING_ATTRS = ["src", "poster", "href", "xlink:href"];

function loadsFromPage(url: string, page: string): boolean {
  try {
    const { protocol, origin } = new URL(url, page);
    return protocol === "data:" || origin === new URL(page).origin;
  } catch {
    return false;
  }
}

export function dropOffsiteLoads(node: Element, page: string): void {
  if (node.localName === "a") return;
  for (const name of LOADING_ATTRS) {
    const url = node.getAttribute(name);
    if (url !== null && !loadsFromPage(url, page)) node.removeAttribute(name);
  }
}

const SANDBOX_WORKSPACE_LINK = /\shref=(["'])sandbox:\/home\/sprite\/workspace\/([^"']+)\1/gi;

function decodedBasename(path: string): string | null {
  const encoded = path.split("/").at(-1);
  if (!encoded) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

export function rewriteSandboxFileLinks(html: string): string {
  return html.replace(SANDBOX_WORKSPACE_LINK, (match, quote: string, path: string) => {
    const name = decodedBasename(path);
    if (!name) return match;
    const href = `/api/files/by-name/content?name=${encodeURIComponent(name)}`;
    return ` href=${quote}${href}${quote}`;
  });
}

let installed = false;

export function installMarkdownSanitizer(options: { shared?: boolean } = {}): void {
  if (installed) return;
  installed = true;
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A") markLink(node);
    dropOffsiteLoads(node, node.ownerDocument.baseURI);
  });
  marked.use({
    walkTokens(token) {
      if (token.type === "html") token.text = escapeHtml(token.text);
    },
    hooks: {
      postprocess: (html: string) =>
        String(
          DOMPurify.sanitize(
            rewriteSandboxFileLinks(html),
            options.shared ? SHARED_MARKDOWN_SANITIZE_CONFIG : MARKDOWN_SANITIZE_CONFIG,
          ),
        ),
    },
  });
}
