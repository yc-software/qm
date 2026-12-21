import { spawn } from "node:child_process";
import { cp, lchown, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const APP_UID = 10001;
export const APP_GID = 10001;
export const reportError = (stage, error) =>
  console.error(`Render app runner ${stage} failed:`, error instanceof Error ? error.message : String(error));

export async function chownTree(root, uid, gid) {
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (info.isSymbolicLink()) continue;
    if (info.uid !== uid || info.gid !== gid) {
      try {
        await lchown(current, uid, gid);
      } catch (error) {
        if (error.code === "EPERM" || error.code === "EOPNOTSUPP") {
          reportError(`chown ${current}`, error);
          return;
        }
        if (error.code !== "ENOENT") throw error;
      }
    }
    if (!info.isDirectory()) continue;
    const entries = await readdir(current).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) stack.push(join(current, entry));
  }
}

function git(args, cwd, env) {
  return new Promise((resolveGit, rejectGit) => {
    const child = spawn("git", args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (error) => rejectGit(new Error(`Could not start Git for the app source: ${error.message}`)));
    child.on("exit", (code, signal) =>
      code === 0
        ? resolveGit(Buffer.concat(stdout).toString("utf8"))
        : rejectGit(
            new Error(
              `App source Git command failed (${signal ?? code}): ${Buffer.concat(stderr).toString("utf8").trim()}`,
            ),
          ),
    );
  });
}

export async function readManifest(manifestPath, privileged) {
  if (privileged) {
    const secret = await stat(manifestPath);
    if (secret.mode & 0o004 || secret.uid !== 0 || (secret.mode & 0o040 && secret.gid === APP_GID))
      throw new Error(`Render app runner refuses a manifest the app user can read: ${manifestPath}`);
  }
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const url = new URL(manifest.url);
  if (
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    typeof manifest.token !== "string" ||
    !manifest.token ||
    /[\r\n\0]/.test(manifest.token) ||
    typeof manifest.commit !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(manifest.commit) ||
    typeof manifest.entrypoint !== "string" ||
    !manifest.entrypoint.trim() ||
    manifest.entrypoint.includes("\0")
  )
    throw new Error("Invalid Render app source manifest");
  return manifest;
}

export async function prepareRenderApp(manifestPath, appDir, env = process.env) {
  return checkout(await readManifest(manifestPath, false), appDir, env);
}

export async function checkout(manifest, appDir, env) {
  const staging = await mkdtemp(join(tmpdir(), "qm-render-source-"));
  const gitEnv = {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: Bearer ${manifest.token}`,
    GIT_CONFIG_KEY_1: "http.followRedirects",
    GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_KEY_2: "credential.helper",
    GIT_CONFIG_VALUE_2: "",
  };
  try {
    await git(["init", "--quiet"], staging, gitEnv);
    await git(["fetch", "--quiet", "--no-tags", "--depth=1", manifest.url, manifest.commit], staging, gitEnv);
    await git(["checkout", "--quiet", "--detach", "FETCH_HEAD"], staging, gitEnv);
    if ((await git(["rev-parse", "HEAD"], staging, gitEnv)).trim() !== manifest.commit)
      throw new Error("Render app source does not match the selected commit");
    await rm(join(staging, ".git"), { recursive: true });
    await mkdir(appDir, { recursive: true });
    for (const entry of await readdir(appDir)) await rm(join(appDir, entry), { recursive: true, force: true });
    await cp(staging, appDir, { recursive: true, verbatimSymlinks: true });
    return manifest.entrypoint;
  } finally {
    await rm(staging, { recursive: true, force: true }).catch((error) =>
      reportError("remove staging directory", error),
    );
  }
}
