import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, extname } from "node:path";
import { Scanner } from "@tailwindcss/oxide";
import { compile } from "tailwindcss";
import { LRUCache } from "lru-cache";

export const APP_KIT_PREFIX = "/__qm_kit/v1/";

const require = createRequire(import.meta.url);
const tailwindDir = dirname(require.resolve("tailwindcss/package.json"));

const fontFiles = (fontCss: string) => {
  const dir = `${dirname(fontCss)}/files`;
  return readdirSync(dir)
    .filter((name) => name.endsWith(".woff2"))
    .map((name) => [`files/${name}`, { file: `${dir}/${name}`, type: "font/woff2" }] as const);
};

const ASSETS: Record<string, { file: string; type: string }> = Object.fromEntries([
  ["lucide.js", { file: require.resolve("lucide/dist/umd/lucide.min.js"), type: "text/javascript; charset=utf-8" }],
  [
    "chart.js",
    { file: `${dirname(require.resolve("chart.js"))}/chart.umd.min.js`, type: "text/javascript; charset=utf-8" },
  ],
  ...fontFiles(require.resolve("@fontsource-variable/geist/wght.css")),
  ...fontFiles(require.resolve("@fontsource-variable/geist-mono/wght.css")),
]);

const SOURCE_EXTENSIONS = new Set(["html", "htm", "js", "mjs", "cjs", "jsx", "ts", "tsx", "vue", "svelte", "md"]);

const extensionOf = (path: string) => extname(path).slice(1).toLowerCase();

export const isAppKitSource = (path: string): boolean => SOURCE_EXTENSIONS.has(extensionOf(path));

interface AppKitFile {
  path: string;
  data: Uint8Array;
}

export interface ServedSource {
  commit: string;
  sourceFiles: () => Promise<AppKitFile[]>;
}

export interface AppKitResponse {
  status: number;
  type: string;
  body: Uint8Array | string;
  cacheControl: string;
  etag?: string;
}

const theme = readFile(new URL("./app-kit.css", import.meta.url), "utf8");
const themeTag = theme.then((css) =>
  createHash("sha256")
    .update(css)
    .update((require("tailwindcss/package.json") as { version: string }).version)
    .digest("hex")
    .slice(0, 12),
);

const stylesheets = new Map<string, Promise<string>>();
const stylesheet = (path: string) => {
  let content = stylesheets.get(path);
  if (!content) stylesheets.set(path, (content = readFile(path, "utf8")));
  return content;
};

async function compileAppCss(files: readonly AppKitFile[]): Promise<string> {
  const decoder = new TextDecoder();
  const sources = files.map((f) => ({ content: decoder.decode(f.data), extension: extensionOf(f.path) }));
  const candidates = sources.length ? new Scanner({}).scanFiles(sources) : [];
  const compiler = await compile(await theme, {
    base: tailwindDir,
    loadStylesheet: async (id, base) => {
      const path = id === "tailwindcss" ? `${tailwindDir}/index.css` : require.resolve(id, { paths: [base] });
      return { path, base: dirname(path), content: await stylesheet(path) };
    },
  });
  return compiler.build(candidates);
}

const compiled = new LRUCache<string, string>({
  maxSize: 32 * 1024 * 1024,
  sizeCalculation: (css) => css.length,
});
const compiling = new Map<string, Promise<string>>();

async function appCss(etag: string, source: ServedSource): Promise<string> {
  const cached = compiled.get(etag);
  if (cached !== undefined) return cached;
  let pending = compiling.get(etag);
  if (!pending) {
    pending = source
      .sourceFiles()
      .then(compileAppCss)
      .then((css) => {
        compiled.set(etag, css);
        return css;
      })
      .finally(() => compiling.delete(etag));
    compiling.set(etag, pending);
  }
  return pending;
}

export async function appKitResponse(
  pathname: string,
  servedSource: () => Promise<ServedSource | null>,
  ifNoneMatch: string | undefined,
): Promise<AppKitResponse> {
  const name = pathname.slice(APP_KIT_PREFIX.length);
  if (name === "app.css") {
    const source = await servedSource();
    if (!source) return notFound();
    const etag = `"${source.commit}-${await themeTag}"`;
    const css = { type: "text/css; charset=utf-8", cacheControl: "no-cache", etag };
    if (ifNoneMatch === etag) return { ...css, status: 304, body: "" };
    return { ...css, status: 200, body: await appCss(etag, source) };
  }
  const asset = Object.hasOwn(ASSETS, name) ? ASSETS[name] : undefined;
  if (!asset) return notFound();
  return {
    status: 200,
    type: asset.type,
    body: await readFile(asset.file),
    cacheControl: "public, max-age=86400",
  };
}

function notFound(): AppKitResponse {
  return { status: 404, type: "text/plain; charset=utf-8", body: "not found", cacheControl: "no-store" };
}
