import type { Tenant } from "../tenants/context.ts";
import { hashId } from "../util/crypto.ts";
import type { ScopeId } from "../types.ts";
import type { SandboxHandle } from "../sandbox/sandbox.ts";
import type { SandboxAccessPlan } from "../sandbox/sandbox-resources.ts";
import {
  materializeSkillTree,
  packRoot,
  rehomeSkillPaths,
  renderSkillBody,
  skillDir,
  SKILLS_ROOT,
} from "./materialize.ts";
import { safeSkillFilePath, type SkillResolution } from "./skill-store.ts";
import { isSafeSkillName } from "./skill-name.ts";
import type { SkillResult } from "../tools/primitives.ts";
import { errMessage, swallow, swallowAs } from "../util/errors.ts";
import { loadActiveBundles } from "../core/orchestrator/turn-helpers.ts";
import type { OrchestratorDeps } from "../core/orchestrator/types.ts";

export interface TurnSkillsContext {
  tenant: Tenant;
  deps: Pick<OrchestratorDeps, "sandbox" | "skills" | "skillBundles" | "errors">;
  scopeId: ScopeId;
  sessionId: string;
  turnSessionKey: string;
  visibleSkillsForTurn: (sources?: readonly string[]) => Promise<SkillResolution[]>;
  accessResource: (id: string) => Promise<SandboxAccessPlan>;
  provisionResource: (access: SandboxAccessPlan) => Promise<SandboxHandle>;
  provision: () => Promise<SandboxHandle>;
}

export function createTurnSkills(ctx: TurnSkillsContext) {
  const { tenant, deps, scopeId, sessionId, turnSessionKey, visibleSkillsForTurn } = ctx;
  const laidTrees = new Set<string>();
  const materializationFailed = (err: unknown): never => {
    deps.errors?.record(
      tenant,
      { category: "skills", code: "tree_materialize_failed", message: errMessage(err), scopeLabel: scopeId, sessionId },
      err,
    );
    throw err;
  };
  const useSkill = async (name: string, file: string, sandboxId?: string, source?: string): Promise<SkillResult> => {
    const missing = { content: null, sourceScopeId: null };
    if (!isSafeSkillName(name)) return missing;
    try {
      if (safeSkillFilePath(file) !== file) return missing;
    } catch {
      return missing;
    }
    const resolution = (await visibleSkillsForTurn(source ? [source] : undefined)).find(
      (r) => r.skill?.manifest.name === name,
    );
    if (!resolution?.skill) return missing;
    const { id, version, manifest, scopeId: sourceScopeId } = resolution.skill;
    const asset = manifest.files?.find((f) => {
      try {
        return safeSkillFilePath(f.path) === file;
      } catch {
        return false;
      }
    })?.content;
    if (file !== "SKILL.md" && asset === undefined) return missing;
    void deps.skills?.recordUse(id).catch((e) => swallow("orchestrator: skill recordUse", e));
    const loadBundles = () =>
      deps.skillBundles ? loadActiveBundles(deps.skillBundles, [resolution]).catch(materializationFailed) : [];
    let bundles = resolution.screenedBundles;
    if (!manifest.files?.length) {
      if (resolution.skill.pack) bundles ??= await loadBundles();
      if (!bundles?.some((b) => b.files.length)) return { content: manifest.body, sourceScopeId };
    }
    const relative = `${SKILLS_ROOT}/${turnSessionKey}/${hashId([id, String(version)], 16)}`;
    const render = (root: string) =>
      file === "SKILL.md" ? renderSkillBody(resolution, root) : rehomeSkillPaths(resolution, asset!, root);
    const access = sandboxId !== undefined ? await ctx.accessResource(sandboxId) : undefined;
    if (access?.crossScope) return { content: render(relative), sourceScopeId };
    const handle = access ? await ctx.provisionResource(access) : await ctx.provision();
    const treeKey = `${handle.resourceId ?? handle.id}:${skillDir(relative, resolution)}`;
    if (!laidTrees.has(treeKey)) {
      await materializeSkillTree(deps.sandbox, handle, relative, resolution, bundles ?? (await loadBundles())).catch(
        materializationFailed,
      );
      laidTrees.add(treeKey);
    }
    const root = `${handle.rootDir}/${relative}`;
    const pack = packRoot(root, resolution);
    return {
      content: render(root),
      sourceScopeId,
      dir: skillDir(root, resolution),
      ...(pack ? { packDir: pack } : {}),
    };
  };
  const pruneSkills = async (handle: SandboxHandle): Promise<void> => {
    const visible = (await visibleSkillsForTurn()).flatMap((r) => (r.skill ? [r.skill, ...r.shadowed] : []));
    const keep = new Set(visible.map((skill) => hashId([skill.id, String(skill.version)], 16)));
    const stale = new Set<string>();
    const listed = await deps.sandbox
      .listDir(handle, SKILLS_ROOT)
      .catch(swallowAs("orchestrator: list skills to prune", [] as string[]));
    for (const path of listed) {
      const [root, conversation, identity] = path.split("/");
      if (root === SKILLS_ROOT && conversation && identity && !keep.has(identity))
        stale.add(`${SKILLS_ROOT}/${conversation}/${identity}`);
    }
    await Promise.all(
      [...stale].map((dir) =>
        deps.sandbox.removeDir(handle, dir).catch(swallowAs("orchestrator: stale skill cleanup", undefined)),
      ),
    );
  };

  return { useSkill, pruneSkills, forgetLaidTrees: () => laidTrees.clear() };
}
