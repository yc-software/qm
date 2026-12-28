import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { type FileHandle, mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { LRUCache } from "lru-cache";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { DurableByteStore } from "../files/durable-byte-store.ts";
import { collectBytes } from "../util/bytes.ts";
import { swallowAs } from "../util/errors.ts";
import { normalizeRelPath } from "./deploy-fs.ts";

export interface DeployGitInputFile {
  path: string;
  data: string | Uint8Array;
  mode?: DeployGitTreeFile["mode"];
}

export interface DeployGitTreeFile {
  path: string;
  sha: string;
  size: number;
  mode: "100644" | "100755";
}

export type DeployGitBlobRef = Pick<DeployGitTreeFile, "path" | "sha"> & Partial<Pick<DeployGitTreeFile, "mode">>;

export interface DeployGitStore {
  commit(input: {
    deploymentId: string;
    version: number;
    files: DeployGitInputFile[];
    deletedPaths?: string[];
    parent?: string;
    message?: string;
    ref?: string;
  }): Promise<string>;
  treeOf(appId: string, commitSha: string): Promise<DeployGitTreeFile[]>;
  filesOf(appId: string, commitSha: string, paths?: string[]): Promise<DeployGitInputFile[]>;
  readChunk(
    appId: string,
    commit: string,
    path: string,
    offset: number,
    maxBytes: number,
  ): Promise<{ data: Uint8Array; sizeBytes: number } | null>;
  filesIn(appId: string, entries: readonly DeployGitBlobRef[]): Promise<DeployGitInputFile[]>;
  bundle(appId: string, commitSha: string): Promise<Uint8Array>;
  setRef(appId: string, ref: string, sha: string): Promise<void>;
  deleteRef(appId: string, ref: string): Promise<void>;
  refOf(appId: string, ref: string): Promise<string | null>;
  repoUrl(appId: string): Promise<string>;
}

export interface DeployGitArchive {
  deploymentId: string;
  bundleB64?: string;
  blobKey?: string;
  etag: string;
  updatedAt: number;
}

export interface DeployGitStoreOptions {
  repoRoot?: string;
  gitBin?: string;
  archiveStore?: DurableMap<DeployGitArchive>;
  archiveBytes?: DurableByteStore;
}

export const deployCurrentGitRef = "refs/heads/current";
export const deployCommitRef = (sha: string): string => `refs/deploy-commits/${sha}`;
const DEFAULT_REPO_ROOT = join(tmpdir(), "qm-deploy-git");
const GIT_AUTHOR = ["-c", "user.name=QM", "-c", "user.email=deployments@qm.local"];
const ARCHIVE_ETAG_FILE = "qm-archive-etag";

interface GitResult {
  code: number;
  stdout: Buffer;
}

export function createDeployGitStore(opts: DeployGitStoreOptions = {}): DeployGitStore {
  const repoRoot = opts.repoRoot ?? DEFAULT_REPO_ROOT;
  const gitBin = opts.gitBin ?? "git";
  const archiveStore = opts.archiveStore;
  const archiveBytes = opts.archiveBytes;
  const repoPath = (appId: string): string => join(repoRoot, `${safeRepoName(appId)}.git`);

  async function gitResult(
    args: string[],
    options: { cwd?: string; okExitCodes?: number[]; input?: string; outputFd?: number } = {},
  ): Promise<GitResult> {
    const ok = new Set(options.okExitCodes ?? [0]);
    return new Promise((resolveGit, rejectGit) => {
      const child = spawn(gitBin, args, {
        cwd: options.cwd,
        stdio: [options.input === undefined ? "ignore" : "pipe", options.outputFd ?? "pipe", "pipe"],
      });
      if (options.input !== undefined) {
        child.stdin!.on("error", rejectGit);
        child.stdin!.end(options.input);
      }
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout?.on("data", (d) => stdout.push(Buffer.from(d)));
      child.stderr!.on("data", (d) => stderr.push(Buffer.from(d)));
      child.on("error", rejectGit);
      child.on("close", (code) => {
        if (ok.has(code ?? -1)) return resolveGit({ code: code ?? -1, stdout: Buffer.concat(stdout) });
        rejectGit(new Error(`git ${args.join(" ")} exited ${code}: ${Buffer.concat(stderr).toString("utf8").trim()}`));
      });
    });
  }

  const closeBlob = (file: FileHandle) => file.close().catch(swallowAs("deploy-git: close source blob", undefined));
  const blobs = new LRUCache<string, { file: FileHandle; sizeBytes: number }>({
    max: 16,
    dispose: ({ file }) => void closeBlob(file),
  });

  const git = async (
    args: string[],
    options: { cwd?: string; okExitCodes?: number[]; input?: string } = {},
  ): Promise<Buffer> => (await gitResult(args, options)).stdout;

  async function localArchiveEtag(repo: string): Promise<string | null> {
    try {
      return (await readFile(join(repo, ARCHIVE_ETAG_FILE), "utf8")).trim() || null;
    } catch {
      return null;
    }
  }

  async function archiveBundleBytes(archive: DeployGitArchive): Promise<Buffer> {
    if (archive.blobKey && archiveBytes) {
      const blob = await archiveBytes.open(archive.blobKey);
      if (blob) return (await collectBytes(blob.stream)).data;
    }
    if (archive.bundleB64 != null) return Buffer.from(archive.bundleB64, "base64");
    throw new Error(
      `deploy git archive for ${archive.deploymentId} has no readable bundle (blobKey=${archive.blobKey ?? "none"})`,
    );
  }

  async function restoreArchive(appId: string, archive: DeployGitArchive): Promise<string> {
    const repo = repoPath(appId);
    const tmp = await mkdtemp(join(tmpdir(), "qm-deploy-git-bundle-"));
    try {
      const bundle = join(tmp, "repo.bundle");
      const data = await archiveBundleBytes(archive);
      await rm(repo, { recursive: true, force: true });
      await mkdir(repoRoot, { recursive: true });
      await writeFile(bundle, data);
      await git(["init", "--bare", repo]);
      await git(["--git-dir", repo, "symbolic-ref", "HEAD", deployCurrentGitRef]);
      await git(["--git-dir", repo, "fetch", bundle, "+refs/*:refs/*"]);
      await writeFile(join(repo, ARCHIVE_ETAG_FILE), `${archive.etag}\n`, "utf8");
      return repo;
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  async function storeArchive(appId: string, data: Buffer, etag: string): Promise<void> {
    if (!archiveStore) return;
    if (archiveBytes) {
      const { blobKey } = await archiveBytes.put(data);
      await archiveStore.put(appId, { deploymentId: appId, blobKey, etag, updatedAt: Date.now() });
    } else {
      await archiveStore.put(appId, {
        deploymentId: appId,
        bundleB64: data.toString("base64"),
        etag,
        updatedAt: Date.now(),
      });
    }
  }

  async function persistArchive(appId: string, repo: string): Promise<void> {
    if (!archiveStore) return;
    const tmp = await mkdtemp(join(tmpdir(), "qm-deploy-git-bundle-"));
    try {
      const bundle = join(tmp, "repo.bundle");
      const refs = await gitResult(["--git-dir", repo, "show-ref"], { okExitCodes: [0, 1] });
      if (refs.code === 1) {
        await archiveStore.delete(appId);
        return;
      }
      await git(["--git-dir", repo, "bundle", "create", bundle, "--all"]);
      const data = await readFile(bundle);
      const etag = createHash("sha256").update(data).digest("hex");
      await storeArchive(appId, data, etag);
      await writeFile(join(repo, ARCHIVE_ETAG_FILE), `${etag}\n`, "utf8");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  async function migrateArchive(archive: DeployGitArchive): Promise<void> {
    if (!archiveStore?.update || !archiveBytes || archive.bundleB64 == null) return;
    const { blobKey } = await archiveBytes.put(Buffer.from(archive.bundleB64, "base64"));
    const slim: DeployGitArchive = {
      deploymentId: archive.deploymentId,
      blobKey,
      etag: archive.etag,
      updatedAt: archive.updatedAt,
    };
    await archiveStore.update(archive.deploymentId, (cur) =>
      cur.bundleB64 != null && cur.etag === archive.etag ? slim : cur,
    );
  }

  async function ensureRepo(appId: string): Promise<string> {
    const repo = repoPath(appId);
    const archive = archiveStore ? await archiveStore.get(appId) : null;
    if (archive) {
      await migrateArchive(archive).catch(swallowAs("deploy-git: archive blob migration", undefined));
      const hasRepo = existsSync(join(repo, "HEAD"));
      if (!hasRepo || (await localArchiveEtag(repo)) !== archive.etag) return restoreArchive(appId, archive);
      return repo;
    }
    if (existsSync(join(repo, "HEAD"))) return repo;
    await mkdir(repoRoot, { recursive: true });
    await git(["init", "--bare", repo]);
    await git(["--git-dir", repo, "symbolic-ref", "HEAD", deployCurrentGitRef]);
    return repo;
  }

  async function checkoutForCommit(
    appId: string,
    parent: string | undefined,
    keepParentFiles: boolean,
  ): Promise<{ repo: string; workdir: string }> {
    const repo = await ensureRepo(appId);
    const workdir = await mkdtemp(join(tmpdir(), "qm-deploy-git-"));
    await git(["clone", "--quiet", repo, workdir]);
    if (parent) await git(["checkout", "--quiet", parent], { cwd: workdir });
    if (!keepParentFiles) await clearWorktree(workdir);
    return { repo, workdir };
  }

  async function treeOf(appId: string, commitSha: string): Promise<DeployGitTreeFile[]> {
    const repo = await ensureRepo(appId);
    const format = "%(objectmode) %(objectname) %(objectsize)%x09%(path)";
    const out = await git(["--git-dir", repo, "ls-tree", "-r", "-z", `--format=${format}`, commitSha]);
    return out
      .toString("utf8")
      .split("\0")
      .filter(Boolean)
      .map((entry): DeployGitTreeFile => {
        const tab = entry.indexOf("\t");
        const [mode, sha, size] = entry.slice(0, tab).split(" ");
        const path = entry.slice(tab + 1);
        if (mode === "100644" || mode === "100755") return { mode, sha: sha!, size: Number(size), path };
        if (mode === "120000") throw new Error(`${path} is a symlink; symlinks are not deployable`);
        if (mode === "160000") throw new Error(`${path} is a git submodule; submodules are not deployable`);
        throw new Error(`unexpected git tree entry: ${entry}`);
      })
      .sort(byPath);
  }

  async function filesIn(appId: string, entries: readonly DeployGitBlobRef[]): Promise<DeployGitInputFile[]> {
    if (entries.length === 0) return [];
    const repo = await ensureRepo(appId);
    const shas = [...new Set(entries.map((entry) => entry.sha))];
    const out = await git(["--git-dir", repo, "cat-file", "--batch"], { input: `${shas.join("\n")}\n` });
    const blobs = new Map<string, Buffer>();
    let at = 0;
    for (const sha of shas) {
      const eol = out.indexOf(10, at);
      if (eol < 0) throw new Error(`truncated git cat-file output at ${sha}`);
      const [name, type, sizeText] = out.subarray(at, eol).toString("utf8").split(" ");
      if (sizeText === undefined) {
        at = eol + 1;
        continue;
      }
      const size = Number(sizeText);
      const end = eol + 1 + size;
      if (end + 1 > out.length || out[end] !== 10) throw new Error(`truncated git cat-file output for ${sha}`);
      if (type === "blob") blobs.set(name!, out.subarray(eol + 1, end));
      at = end + 1;
    }
    return entries.map((entry) => {
      const data = blobs.get(entry.sha);
      if (!data) throw new Error(`missing blob ${entry.sha} for ${entry.path}`);
      return { path: entry.path, data, mode: entry.mode };
    });
  }

  return {
    async commit(input) {
      const { repo, workdir } = await checkoutForCommit(
        input.deploymentId,
        input.parent,
        input.deletedPaths !== undefined,
      );
      try {
        await writeFiles(workdir, input.files);
        for (const path of input.deletedPaths ?? []) await rm(join(workdir, normalizeRelPath(path)), { force: true });
        await git(["add", "-A", "--force"], { cwd: workdir });
        const diff = await gitResult(["diff", "--cached", "--quiet"], { cwd: workdir, okExitCodes: [0, 1] });
        const changed = diff.code === 1;
        if (!changed && input.parent) return input.parent;
        await git(
          [
            ...GIT_AUTHOR,
            "commit",
            "--quiet",
            ...(changed ? [] : ["--allow-empty"]),
            "-m",
            input.message ?? `deploy v${input.version}`,
          ],
          {
            cwd: workdir,
          },
        );
        const sha = (await git(["rev-parse", "HEAD"], { cwd: workdir })).toString("utf8").trim();
        await git(
          ["push", "--quiet", repo, `HEAD:${deployCommitRef(sha)}`, ...(input.ref ? [`+HEAD:${input.ref}`] : [])],
          { cwd: workdir },
        );
        await persistArchive(input.deploymentId, repo);
        return sha;
      } finally {
        await rm(workdir, { recursive: true, force: true });
      }
    },
    treeOf,
    async filesOf(appId, commitSha, paths) {
      const wanted = paths ? new Set(paths.map(normalizeRelPath)) : null;
      const entries = await treeOf(appId, commitSha);
      return filesIn(appId, wanted ? entries.filter((entry) => wanted.has(entry.path)) : entries);
    },
    async readChunk(appId, commit, path, offset, maxBytes) {
      const key = JSON.stringify([appId, commit, path]);
      let blob = blobs.get(key);
      if (!blob) {
        const entry = (await treeOf(appId, commit)).find((file) => file.path === path);
        if (!entry) return null;
        const repo = repoPath(appId);
        const temp = join(repo, randomUUID());
        const file = await open(temp, "wx+", 0o600);
        try {
          await rm(temp);
          await gitResult(["--git-dir", repo, "cat-file", "blob", entry.sha], { outputFd: file.fd });
        } catch (error) {
          await closeBlob(file);
          throw error;
        }
        blob = { file, sizeBytes: entry.size };
        blobs.set(key, blob);
      }
      const { file, sizeBytes } = blob;
      if (offset && offset >= sizeBytes) return null;
      const data = Buffer.alloc(Math.min(maxBytes, sizeBytes - offset));
      const { bytesRead } = await file.read(data, 0, data.length, offset);
      if (bytesRead !== data.length) throw new Error(`Incomplete git blob ${commit}:${path} at offset ${offset}`);
      return { data, sizeBytes };
    },
    filesIn,
    async bundle(appId, commitSha) {
      const repo = await ensureRepo(appId);
      const tmp = await mkdtemp(join(tmpdir(), "qm-deploy-git-bundle-"));
      try {
        const bundle = join(tmp, "repo.bundle");
        await git(["--git-dir", repo, "bundle", "create", bundle, deployCommitRef(commitSha)]);
        return await readFile(bundle);
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    },
    async setRef(appId, ref, sha) {
      const repo = await ensureRepo(appId);
      await git(["--git-dir", repo, "update-ref", ref, sha]);
      await persistArchive(appId, repo);
    },
    async deleteRef(appId, ref) {
      const repo = await ensureRepo(appId);
      await git(["--git-dir", repo, "update-ref", "-d", ref]);
      await persistArchive(appId, repo);
    },
    async refOf(appId, ref) {
      const repo = await ensureRepo(appId);
      const { code, stdout } = await gitResult(["--git-dir", repo, "rev-parse", "--verify", "--quiet", ref], {
        okExitCodes: [0, 1],
      });
      return code === 0 ? stdout.toString("utf8").trim() : null;
    },
    repoUrl: ensureRepo,
  };
}

async function clearWorktree(workdir: string): Promise<void> {
  for (const entry of await readdir(workdir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    await rm(join(workdir, entry.name), { recursive: true, force: true });
  }
}

async function writeFiles(root: string, files: DeployGitInputFile[]): Promise<void> {
  for (const file of files) {
    const rel = normalizeRelPath(file.path);
    const target = resolve(root, rel);
    const back = relative(root, target);
    if (back.startsWith("..") || isAbsolute(back)) throw new Error(`app git file escapes worktree: ${file.path}`);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, typeof file.data === "string" ? file.data : Buffer.from(file.data));
  }
}

function safeRepoName(appId: string): string {
  return appId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function byPath(a: DeployGitTreeFile, b: DeployGitTreeFile): number {
  if (a.path < b.path) return -1;
  if (a.path > b.path) return 1;
  return 0;
}
