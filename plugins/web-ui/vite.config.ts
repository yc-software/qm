import { defineConfig, type Plugin } from "vite";
import { fileURLToPath } from "node:url";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import emojiSource from "emoji-datasource/emoji.json" with { type: "json" };
import { emojiTableModule } from "./src/emoji-source.ts";

const here = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));

const PRECOMPRESS_EXTENSIONS = new Set([".js", ".mjs", ".css", ".svg", ".json", ".map", ".wasm", ".txt"]);
const PRECOMPRESS_MIN_BYTES = 1024;

function precompressDirectory(dir: string): { files: number; raw: number; packed: number } {
  const totals = { files: 0, raw: 0, packed: 0 };
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !PRECOMPRESS_EXTENSIONS.has(extname(entry.name))) continue;
    const path = join(entry.parentPath, entry.name);
    const size = statSync(path).size;
    if (size < PRECOMPRESS_MIN_BYTES) continue;
    const packed = gzipSync(readFileSync(path), { level: 9 });
    writeFileSync(`${path}.gz`, packed);
    totals.files += 1;
    totals.raw += size;
    totals.packed += packed.length;
  }
  return totals;
}

export function precompressStaticAssets(): Plugin {
  let outDir = "";
  return {
    name: "qm-precompress-static-assets",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const { files, raw, packed } = precompressDirectory(outDir);
      const mib = (n: number): string => `${(n / 1048576).toFixed(2)} MiB`;
      this.info(`precompressed ${files} assets: ${mib(raw)} -> ${mib(packed)} gzip`);
    },
  };
}

function emojiTablePlugin(): Plugin {
  return {
    name: "qm-emoji-table",
    enforce: "pre",
    load(id) {
      if (id === here("src/emoji-table.ts")) return emojiTableModule(emojiSource);
    },
  };
}

export default defineConfig({
  base: process.env.WEB_UI_BASE ?? "/",
  plugins: [emojiTablePlugin(), precompressStaticAssets()],
  resolve: {
    alias: [
      { find: /^katex$/, replacement: here("src/lazy-katex.ts") },
      { find: "katex-real", replacement: here("node_modules/katex/dist/katex.mjs") },
      { find: /^highlight\.js\/lib\/core$/, replacement: here("src/lazy-hljs.ts") },
      ...["javascript", "typescript", "python", "xml", "css", "json", "bash", "sql", "markdown"].map((lang) => ({
        find: `hljs-real-${lang}`,
        replacement: here(`node_modules/highlight.js/lib/languages/${lang}.js`),
      })),
      { find: "hljs-real", replacement: here("node_modules/highlight.js/lib/core.js") },
      { find: /^highlight\.js\/lib\/languages\/.*$/, replacement: here("src/hljs-lang-stub.ts") },
    ],
  },
  build: {
    outDir: "dist-web",
    rollupOptions: { input: { main: here("index.html"), shared: here("shared.html"), file: here("file.html") } },
    emptyOutDir: true,
  },
  server: {
    fs: { allow: [fileURLToPath(new URL("..", import.meta.url))] },
  },
});
