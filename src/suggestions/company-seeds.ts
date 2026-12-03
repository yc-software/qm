import { z } from "zod";
import {
  ideaSeeds,
  validEmoji,
  validIcon,
  WELCOME_APP_KINDS,
  type ActivitySeeds,
  type SuggestedActivity,
} from "../../plugins/chassis/src/suggested-activities.ts";
import type { ScopedConfigStore } from "../resolution/config-store.ts";
import type { ScopeId } from "../types.ts";

const text = z.string().trim().min(1);
const emoji = z.string().refine(validEmoji, "must be one emoji");

const activity = {
  id: z.string().min(1).max(64, "must be at most 64 characters, the longest id a dismissal accepts"),
  title: text,
  prompt: text,
  icon: z.string().refine(validIcon, "must be one emoji or a built-in icon name"),
};

const pageSchema = z.strictObject({
  jobs: z.array(
    z.strictObject({
      icon: emoji,
      title: text,
      trigger: text,
      needs: z.array(z.string().min(1)),
      prompt: text,
      source: text.optional(),
    }),
  ),
  bots: z.array(z.strictObject({ name: text, emoji, mandate: text, owns: z.array(text), prompt: text })),
  apps: z.array(z.strictObject({ title: text, description: text, kind: z.enum(WELCOME_APP_KINDS), prompt: text })),
  code: z.strictObject({ title: text, prompt: text }).optional(),
});

const seedsSchema = z
  .strictObject({
    activities: z.array(z.strictObject({ ...activity, source: text.optional() })),
    apps: z
      .record(z.string().min(1), z.array(z.strictObject({ ...activity, replaces: z.string().min(1).optional() })))
      .default({}),
    page: pageSchema.optional(),
  })
  .superRefine((seeds, ctx) => {
    const base = new Set(seeds.activities.map((entry) => entry.id));
    const seen = new Set<string>();
    const all = [
      ...seeds.activities.map((entry, index) => ({ entry, path: ["activities", index] })),
      ...Object.entries(seeds.apps).flatMap(([app, list]) =>
        list.map((entry, index) => ({ entry, path: ["apps", app, index] })),
      ),
    ];
    for (const { entry, path } of all) {
      if (seen.has(entry.id)) ctx.addIssue({ code: "custom", path: [...path, "id"], message: "repeats an earlier id" });
      seen.add(entry.id);
      const replaces = "replaces" in entry ? entry.replaces : undefined;
      if (replaces && !base.has(replaces))
        ctx.addIssue({ code: "custom", path: [...path, "replaces"], message: `names no activity in activities` });
    }
  });

export function parseActivitySeeds(value: unknown): ActivitySeeds {
  const parsed = seedsSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(
    parsed.error.issues.map((issue) => `${["seeds", ...issue.path].join(".")}: ${issue.message}`).join("; "),
  );
}

export async function starterActivities(
  deps: {
    config?: Pick<ScopedConfigStore, "getActivitySeeds">;
    fallback: SuggestedActivity[];
  },
  org: ScopeId,
): Promise<{ welcome?: ActivitySeeds; activities: SuggestedActivity[] }> {
  const welcome = (await deps.config?.getActivitySeeds(org)) ?? undefined;
  return { ...(welcome ? { welcome } : {}), activities: ideaSeeds(welcome)?.activities ?? deps.fallback };
}
