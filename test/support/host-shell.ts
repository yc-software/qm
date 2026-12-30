import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function hostScript(script: string, home: string, guest: RegExp, root = home, temp = join(root, "tmp")): string {
  mkdirSync(temp, { recursive: true });
  const rootRe = escapeRegExp(root);
  const remapPath = new RegExp(`${escapeRegExp(temp)}/|${rootRe}/tmp/|${rootRe}(?![A-Za-z0-9._-])|/tmp/`, "g");
  const body = script
    .replace(/\btimeout (?:-k \d+ )?\d+ /g, "")
    .replace(guest, root)
    .replace(remapPath, (m) => (m === "/tmp/" ? `${temp}/` : m));
  return `export HOME=${JSON.stringify(home)}; ${body}`;
}

export function runOnHost(
  root: string,
  script: string,
  opts: { env?: NodeJS.ProcessEnv; input?: Buffer } = {},
): { stdout: Buffer; stderr: Buffer; exitCode: number } {
  mkdirSync(join(root, "tmp"), { recursive: true });
  const host = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key === "PATH" || key.startsWith("GIT_CONFIG_")),
  );
  const r = spawnSync("sh", ["-c", script], {
    encoding: "buffer",
    maxBuffer: 128 * 1024 * 1024,
    env: { ...host, ...opts.env, COPYFILE_DISABLE: "1" },
    input: opts.input,
  });
  return {
    stdout: r.stdout ?? Buffer.alloc(0),
    stderr: r.stderr ?? Buffer.alloc(0),
    exitCode: r.status ?? (r.signal ? 137 : -1),
  };
}
