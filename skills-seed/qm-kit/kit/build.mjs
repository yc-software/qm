import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";

const [appArg, outArg] = process.argv.slice(2);
if (!appArg) {
  console.error("usage: node build.mjs <app dir> [out dir]");
  process.exit(2);
}
const app = resolve(appArg);
const out = resolve(outArg ?? join(app, "public", "kit"));
const kit = import.meta.dirname;

const manifest = ["package.json", "package-lock.json"].map((f) => readFileSync(join(kit, f)));
const hash = createHash("sha256").update(manifest[0]).update(manifest[1]).digest("hex").slice(0, 12);
const tools = join(process.env.QM_KIT_CACHE ?? join(homedir(), ".cache", "qm-kit"), hash);
if (!existsSync(join(tools, "node_modules", ".bin", "tailwindcss"))) {
  mkdirSync(tools, { recursive: true });
  for (const f of ["package.json", "package-lock.json"]) copyFileSync(join(kit, f), join(tools, f));
  execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: tools, stdio: "inherit" });
}

const modules = join(tools, "node_modules");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

copyFileSync(join(kit, "theme.css"), join(tools, "theme.css"));
const input = join(tools, "input.css");
const quoted = (path) => JSON.stringify(path);
writeFileSync(
  input,
  [
    `@import "tailwindcss" source(none);`,
    `@source ${quoted(app)};`,
    `@source not ${quoted(out)};`,
    `@source not ${quoted(join(app, "node_modules"))};`,
    `@import "./theme.css";`,
    "",
  ].join("\n"),
);
execFileSync(join(modules, ".bin", "tailwindcss"), ["-i", input, "-o", join(out, "app.css"), "--minify"], {
  cwd: tools,
  stdio: ["ignore", "inherit", "inherit"],
});

copyFileSync(join(modules, "lucide", "dist", "umd", "lucide.min.js"), join(out, "lucide.js"));
copyFileSync(join(modules, "chart.js", "dist", "chart.umd.min.js"), join(out, "chart.js"));
for (const font of ["geist", "geist-mono"]) {
  cpSync(join(modules, "@fontsource-variable", font, "files"), join(out, "files"), {
    recursive: true,
    filter: (src) => !src.endsWith(".woff") && !src.includes("-italic"),
  });
}

console.log(`qm-kit built into ${relative(process.cwd(), out) || "."}`);
