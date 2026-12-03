const activityIcons = ["schedule", "app", "deck", "people", "calendar", "book"] as const;

export interface SuggestedActivity {
  id: string;
  title: string;
  prompt: string;
  icon: string;
  source?: string;
}

interface AppActivity extends SuggestedActivity {
  replaces?: string;
}

export const WELCOME_APP_KINDS = ["dashboard", "tracker", "tool", "page"] as const;

export interface WelcomeJob {
  icon: string;
  title: string;
  trigger: string;
  needs: string[];
  prompt: string;
  source?: string;
}

export interface WelcomeBot {
  name: string;
  emoji: string;
  mandate: string;
  owns: string[];
  prompt: string;
}

export interface WelcomeApp {
  title: string;
  description: string;
  kind: (typeof WELCOME_APP_KINDS)[number];
  prompt: string;
}

export interface WelcomePage {
  jobs: WelcomeJob[];
  bots: WelcomeBot[];
  apps: WelcomeApp[];
  code?: { title: string; prompt: string };
}

export interface ActivitySeeds {
  activities: SuggestedActivity[];
  apps: Record<string, AppActivity[]>;
  page?: WelcomePage;
}

export function ideaSeeds(seeds: ActivitySeeds | undefined): ActivitySeeds | undefined {
  return seeds && (seeds.activities.length || !seeds.page) ? seeds : undefined;
}

export function validEmoji(value: string): boolean {
  return (
    value.length <= 32 &&
    [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)].length === 1 &&
    /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(value)
  );
}

export function validIcon(value: string): boolean {
  return [...activityIcons, "yc"].includes(value) || validEmoji(value);
}

export function parseSuggestedActivities(value: string | undefined): SuggestedActivity[] {
  if (!value?.trim()) return [];
  const invalid = () =>
    new Error(
      "WEB_UI_SUGGESTED_ACTIVITIES must be a JSON array of up to 12 unique activities with id, title, prompt, and icon",
    );
  if (value.length > 20_000) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw invalid();
  }
  if (!Array.isArray(parsed) || parsed.length > 12) throw invalid();
  const ids = new Set<string>();
  return parsed.map((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw invalid();
    const { id, title, prompt, icon } = item as Record<string, unknown>;
    if (
      typeof id !== "string" ||
      !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) ||
      ids.has(id) ||
      typeof title !== "string" ||
      !title.trim() ||
      title.length > 65 ||
      typeof prompt !== "string" ||
      !prompt.trim() ||
      prompt.length > 1200 ||
      typeof icon !== "string" ||
      !validIcon(icon)
    )
      throw invalid();
    ids.add(id);
    return { id, title: title.trim(), prompt: prompt.trim(), icon };
  });
}
