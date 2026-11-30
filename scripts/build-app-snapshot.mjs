import { build } from "esbuild";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
await build({
  entryPoints: [resolve(root, "plugins/web-ui/src/app-snapshot.ts")],
  outfile: resolve(root, "src/deploy/vendor/app-snapshot.js"),
  bundle: true,
  minify: true,
  legalComments: "none",
  format: "iife",
  platform: "browser",
  target: "es2022",
});
