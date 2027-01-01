import assert from "node:assert/strict";
import { test } from "node:test";
import katex from "katex";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { url: "https://qm.example.com/" });
for (const key of ["window", "document", "Element", "Node", "location"] as const) {
  Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true });
}
const { marked, Marked } = await import("marked");
const { default: DOMPurify } = await import("dompurify");
const { installMarkdownSanitizer, MARKDOWN_SANITIZE_CONFIG, SHARED_MARKDOWN_SANITIZE_CONFIG } =
  await import("../src/markdown-sanitize.ts");
installMarkdownSanitizer();

const sanitize = (html: string): string => DOMPurify.sanitize(html, MARKDOWN_SANITIZE_CONFIG) as string;
const render = (md: string): string => marked.parse(md, { async: false });

test("strips every script-bearing vector marked would otherwise pass through", () => {
  const vectors: Array<[string, string]> = [
    ["javascript link", "[click](javascript:alert(document.cookie))"],
    ["vbscript link", "[click](vbscript:msgbox(1))"],
    ["raw script tag", "hi <script>alert(1)</script>"],
    ["img onerror", "<img src=x onerror=alert(1)>"],
    ["svg onload", "<svg onload=alert(1)></svg>"],
    ["iframe", "<iframe src=/api/files/x/content></iframe>"],
    ["data:text/html link", "[x](data:text/html,<script>alert(1)</script>)"],
    ["a with onclick", '<a href="#" onclick="alert(1)">x</a>'],
  ];
  for (const [name, md] of vectors) {
    const out = sanitize(new Marked().parse(md, { async: false }));
    assert.ok(
      !/<script|<iframe|onerror=|onload=|onclick=|javascript:|data:text\/html/i.test(out),
      `${name} leaked: ${out}`,
    );
  }
});

test("preserves ordinary links, code fences, and inline PNG images", () => {
  assert.match(render("[docs](https://example.com/a)"), /href="https:\/\/example\.com\/a"/);
  assert.match(render("```js\nconst x = 1;\n```"), /<(pre|code)/);
  assert.match(render("![i](data:image/png;base64,iVBORw0KGgo=)"), /data:image\/png/);
});

test("preserves KaTeX math output (visible render + MathML annotation)", () => {
  const out = sanitize(katex.renderToString("x^2 + y^2", { throwOnError: false }));
  assert.match(out, /class="katex/);
  assert.match(out, /<math/);
  assert.match(out, /annotation/);
});

test("shared Markdown preserves formatting without media or private file links", () => {
  const source =
    '**Packing list**\n\n- Water\n- Snacks\n\n```js\nconst safe = true;\n```\n![remote](https://example.test/track)\n[private](sandbox:/home/sprite/workspace/secret.txt)\n<img src="/api/files/secret/content"><svg><a xlink:href="/api/sessions/private">hidden link</a></svg>';
  const result = DOMPurify.sanitize(
    new Marked().parse(source, { async: false }),
    SHARED_MARKDOWN_SANITIZE_CONFIG,
  ) as string;
  assert.ok(result.includes("<strong>Packing list</strong>"));
  assert.ok(result.includes("<li>Water</li>"));
  assert.ok(result.includes("const safe = true;"));
  assert.equal(/<img|(?:src|href)=|secret\.txt|api\/files/.test(result), false);
});

test("turns sandbox workspace links into real file-library downloads", () => {
  const out = render("[download](sandbox:/home/sprite/workspace/reports/interview-list.csv)");
  assert.match(out, /href="\/api\/files\/by-name\/content\?name=interview-list\.csv"/);
  const e2b = render("[download](sandbox:/home/user/workspace/notes.md)");
  assert.match(e2b, /href="\/api\/files\/by-name\/content\?name=notes\.md"/);
});
