import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");
const CACHE = resolve(ROOT, "node_modules/.cache/ci-lint");

type Result = { code: number; output: string };
type Check = { name: string; run: () => Promise<Result> };

function exec(command: string, args: string[]): Promise<Result> {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd: ROOT, env: { ...process.env, FORCE_COLOR: "1" } });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", (error) => done({ code: 1, output: output + error.message }));
    child.on("close", (code) => done({ code: code ?? 1, output }));
  });
}

const npmRun =
  (script: string, ...args: string[]) =>
  () =>
    exec("npm", ["run", "--silent", script, ...(args.length ? ["--", ...args] : [])]);

async function typeAwareFiles(): Promise<string[] | undefined> {
  const config: any[] = (await import(pathToFileURL(resolve(ROOT, "eslint.config.mjs")).href)).default;
  const typeAware = config.filter(
    (entry) => entry.languageOptions?.parserOptions?.projectService || entry.languageOptions?.parserOptions?.project,
  );
  const files = typeAware.flatMap((entry) => entry.files ?? [undefined]);
  return files.every((file) => typeof file === "string") ? files : undefined;
}

async function tracked(): Promise<Result> {
  const { code, output } = await exec("git", ["-c", "core.ignorecase=true", "ls-files", "-ci", "--exclude-standard"]);
  if (code !== 0) return { code, output };
  if (!output.trim()) return { code: 0, output: "" };
  return {
    code: 1,
    output: `These tracked files match .gitignore; remove them from Git:\n${output}Images go on the PR, not in the repo (AGENTS.md). A product asset needs its own !path line in .gitignore.\n`,
  };
}

async function eslintChecks(): Promise<Check[]> {
  const files = await typeAwareFiles();
  if (!files) return [{ name: "ESLint", run: npmRun("lint") }];
  const cache = ["--cache", "--cache-strategy", "content", "--cache-location", `${CACHE}/eslint`];
  return [
    { name: "ESLint", run: npmRun("lint", ...cache, ...files.flatMap((file) => ["--ignore-pattern", file])) },
    {
      name: "ESLint (type-aware, uncached)",
      run: () => exec("node_modules/.bin/eslint", ["--no-error-on-unmatched-pattern", ...files]),
    },
  ];
}

const checks: Check[] = [
  { name: "No tracked file is ignored", run: tracked },
  {
    name: "Formatting",
    run: npmRun("format:check", "--cache", "--cache-strategy", "content", "--cache-location", `${CACHE}/prettier`),
  },
  ...(await eslintChecks()),
  { name: "Dead code (knip)", run: npmRun("lint:knip") },
  { name: "Oxlint", run: npmRun("lint:ox") },
  { name: "Tenant ratchet", run: npmRun("lint:tenancy") },
  { name: "Code indexes", run: () => exec("node", ["scripts/index-check.ts"]) },
];

const started = performance.now();
const results = await Promise.all(
  checks.map(async ({ name, run }) => {
    const begin = performance.now();
    const result = await run();
    const seconds = ((performance.now() - begin) / 1000).toFixed(1);
    process.stdout.write(`${result.code === 0 ? "ok  " : "FAIL"} ${name} (${seconds}s)\n`);
    if (result.code !== 0) process.stdout.write(`${result.output.trimEnd()}\n\n`);
    return result.code === 0;
  }),
);
const failed = results.filter((ok) => !ok).length;
process.stdout.write(
  `${failed ? `${failed} lint check(s) failed` : "All lint checks passed"} in ${((performance.now() - started) / 1000).toFixed(1)}s\n`,
);
process.exitCode = failed ? 1 : 0;
