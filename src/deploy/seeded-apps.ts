import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import { personalScope } from "../types.ts";
import { DeployAccessError, type DeployFile, type DeployService, type SigningAppActor } from "./deploy-service.ts";
import type { PublishedApp } from "./deploy-store.ts";

const SEEDS_DIR = fileURLToPath(new URL("../../apps-seed/", import.meta.url));

interface SeedSpec {
  displayName: string;
  entrypoint: string;
  connectors: string[];
}

const SEEDS: Readonly<Record<string, SeedSpec>> = {
  calendar: { displayName: "Calendar", entrypoint: "node server.mjs", connectors: ["www.googleapis.com"] },
  todos: { displayName: "To-dos", entrypoint: "node server.mjs", connectors: [] },
};

async function seedFiles(seed: string): Promise<DeployFile[]> {
  const root = join(SEEDS_DIR, seed);
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const abs = join(entry.parentPath, entry.name);
        return { path: relative(root, abs).split(sep).join("/"), data: await readFile(abs) };
      }),
  );
}

export function webUiOrigins(publicWebUrl: string | undefined): string[] {
  const url = publicWebUrl && URL.canParse(publicWebUrl) ? new URL(publicWebUrl) : null;
  return url?.protocol === "https:" ? [url.origin] : [];
}

export interface SeededApp {
  app: PublishedApp;
  customized: boolean;
  updateAvailable: boolean;
}

function gitBlobSha(content: string | Uint8Array): string {
  const data = typeof content === "string" ? Buffer.from(content) : content;
  return createHash("sha1").update(`blob ${data.byteLength}\0`).update(data).digest("hex");
}

export function seedFingerprint(tree: ReadonlyArray<{ path: string; sha: string }>): string {
  const lines = tree.map((f) => `${f.path}\0${f.sha}`).sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

export async function ensureSeededApp(
  deps: { deploy: DeployService; lock: AdvisoryLock; publicWebUrl?: string | undefined },
  person: string,
  seed: string,
  opts: { reset?: boolean; signOff: SigningAppActor["signOff"] },
): Promise<SeededApp> {
  const spec = Object.hasOwn(SEEDS, seed) ? SEEDS[seed] : undefined;
  if (!spec) throw new DeployAccessError("not_found", `no seeded app named ${seed}`);
  const files = await seedFiles(seed);
  const latest = seedFingerprint(files.map((f) => ({ path: f.path, sha: gitBlobSha(f.data) })));
  const lend = { createdBy: person, signOff: opts.signOff };
  return deps.lock.withLock(`seeded-app:${person.toLowerCase()}:${seed}`, async () => {
    const existing = await deps.deploy.seededApp(person, seed);

    const install = async (current: PublishedApp | null): Promise<SeededApp> => {
      const version = { entrypoint: spec.entrypoint, files, stampEnv: { QM_APP_OWNER: person } };
      const id = current
        ? (await deps.deploy.redeploy(current.id, { ...version, actor: person })).id
        : (
            await deps.deploy.deploy({
              ...version,
              ownerScopeId: personalScope(person),
              createdBy: person,
              seed,
              seedHash: latest,
            })
          ).id;
      if (current) await deps.deploy.setAppSeedHash(id, latest);
      if (!current?.displayName) await deps.deploy.setAppDisplayName(id, spec.displayName);
      const origins = webUiOrigins(deps.publicWebUrl);
      if (origins.length) await deps.deploy.setAppEmbedAncestors(id, origins);
      const app = await deps.deploy.setAppConnectors(id, spec.connectors, lend);
      return { app, customized: false, updateAvailable: false };
    };

    if (!existing || opts.reset) return install(existing);
    const source = await deps.deploy.source(existing.id, []);
    const customized = source !== null && seedFingerprint(source.tree) !== existing.seedHash;
    if (!customized && source !== null && existing.seedHash !== latest) return install(existing);
    const app = existing.connectors ? existing : await deps.deploy.setAppConnectors(existing.id, spec.connectors, lend);
    return { app, customized, updateAvailable: customized && existing.seedHash !== latest };
  });
}
