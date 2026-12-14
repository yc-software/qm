import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, extname } from "node:path";
import { Scanner } from "@tailwindcss/oxide";
import { compile } from "tailwindcss";

export const APP_KIT_PREFIX = "/__qm_kit/v1/";

const require = createRequire(import.meta.url);
const tailwindDir = dirname(require.resolve("tailwindcss/package.json"));
const fontFiles = (pkg: string) => {
  const dir = `${dirname(require.resolve(`${pkg}/wght.css`))}/files`;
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
  ...fontFiles("@fontsource-variable/geist"),
  ...fontFiles("@fontsource-variable/geist-mono"),
]);

const SOURCE_EXTENSIONS = new Set(["html", "htm", "js", "mjs", "cjs", "jsx", "ts", "tsx", "vue", "svelte", "md"]);

interface AppKitFile {
  path: string;
  data: Uint8Array;
}

export interface ServedSource {
  commit: string;
  files: () => Promise<AppKitFile[]>;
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

async function compileAppCss(files: readonly AppKitFile[]): Promise<string> {
  const decoder = new TextDecoder();
  const sources = files
    .filter((f) => SOURCE_EXTENSIONS.has(extname(f.path).slice(1).toLowerCase()))
    .map((f) => ({ content: decoder.decode(f.data), extension: extname(f.path).slice(1).toLowerCase() }));
  const candidates = sources.length ? new Scanner({}).scanFiles(sources) : [];
  const compiler = await compile(await theme, {
    base: tailwindDir,
    loadStylesheet: async (id, base) => {
      const path = id === "tailwindcss" ? `${tailwindDir}/index.css` : require.resolve(id, { paths: [base] });
      return { path, base: dirname(path), content: await readFile(path, "utf8") };
    },
  });
  return compiler.build(candidates);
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
    return { ...css, status: 200, body: await compileAppCss(await source.files()) };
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
