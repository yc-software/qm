import { randomUUID } from "node:crypto";
import type { ScopeId } from "../types.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { PackConfig } from "./normalize.ts";
import type { ClaimedRow } from "../tenants/claim.ts";

export type PackKind = "git" | "mcp";
type SyncMode = "pinned" | "tracked";
type TrustTier = "internal" | "third-party";

interface ImportRecord {
  at: number;
  commit: string;
  status: "ok" | "error";
  error?: string;
  counts?: Record<string, number>;
}

export interface SkillPack {
  id: string;
  kind: PackKind;
  url: string;
  ref: string;
  syncMode: SyncMode;
  trustTier: TrustTier;
  config?: PackConfig;
  targetScopeId: ScopeId;
  subset: "all" | string[];
  authCredentialSlug?: string;
  createdBy: string;
  sourceEditedBy?: string;
  createdAt: number;
  lastImport?: ImportRecord;
  updateAvailable?: boolean;
  available?: number;
}

export type NewSkillPack = Omit<SkillPack, "id" | "createdAt" | "lastImport" | "sourceEditedBy">;
export type SkillPackPatch = Partial<Pick<SkillPack, "url" | "ref" | "syncMode" | "trustTier" | "subset" | "config">>;

export interface SkillPackStore {
  create(input: NewSkillPack): Promise<SkillPack>;
  get(id: string): Promise<SkillPack | null>;
  list(): Promise<SkillPack[]>;
  claimTenants(): Promise<ClaimedRow[]>;
  update(id: string, patch: SkillPackPatch, editor: string): Promise<SkillPack>;
  updateStatus(id: string, status: Pick<SkillPack, "available" | "updateAvailable">): Promise<SkillPack>;
  remove(id: string): Promise<void>;
  recordImport(id: string, result: ImportRecord): Promise<void>;
}

export function createSkillPackStore(opts: { backing: DurableMap<SkillPack>; now?: () => number }): SkillPackStore {
  const packs = opts.backing;
  const now = opts.now ?? (() => Date.now());
  async function merge(id: string, patch: Partial<SkillPack>): Promise<SkillPack> {
    const merged = await packs.merge(id, patch);
    if (!merged) throw new Error(`unknown skill pack: ${id}`);
    return merged;
  }
  return {
    async create(input) {
      const pack: SkillPack = { ...input, id: randomUUID(), createdAt: now() };
      await packs.put(pack.id, pack);
      return pack;
    },
    get: (id) => packs.get(id),
    list: () => packs.all(),
    claimTenants: () => packs.claimTenants(),
    async update(id, patch, editor) {
      if (!("url" in patch || "ref" in patch)) return merge(id, patch);
      const merged = await packs.update(id, (current) => {
        const next = { ...current, ...patch };
        if (next.url !== current.url || next.ref !== current.ref) next.sourceEditedBy = editor;
        return next;
      });
      if (!merged) throw new Error(`unknown skill pack: ${id}`);
      return merged;
    },
    async updateStatus(id, { available, updateAvailable }) {
      return merge(id, {
        ...(available !== undefined && { available }),
        ...(updateAvailable !== undefined && { updateAvailable }),
      });
    },
    remove: (id) => packs.delete(id),
    async recordImport(id, result) {
      await packs.merge(id, { lastImport: result });
    },
  };
}
