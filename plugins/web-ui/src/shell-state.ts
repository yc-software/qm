import type { PersonaView } from "./bot-types";
import type { ActivitySeeds, SuggestedActivity } from "../../chassis/src/suggested-activities.ts";
import { isPhone } from "./viewport.ts";

export type AuthMode = "portal" | "dev";

export interface Me {
  browserErrors?: { dsn: string; release?: string; tracesSampleRate?: number };
  analytics?: { module: string; options?: unknown };
  companyName?: string | null;
  workspace?: string | null;
  welcome?: ActivitySeeds;
  suggestedActivities?: SuggestedActivity[];
  suggestedActivitiesGeneration?: boolean;
  individualModelAuth?: boolean;
  modelAuthConnected?: boolean;
  mode?: AuthMode;
  user: string;
  personalScope: string;
  org: string;
  slackWorkspaceUrl?: string | null;
  slackAppIconUrl?: string | null;
  slackConnected?: boolean;
  appConnections?: boolean;
  chatSurfaces?: { kind: string; label: string; mark?: string; url?: string }[];
  impersonatedBy?: string | null;
  displayName?: string | null;
  hasSentWebMessage?: boolean;
  supportSlackUrl?: string;
  teammate?: string;
  permissions?: string[];
}

const VIEWS = [
  "chats",
  "activity",
  "inbox",
  "calendar",
  "app",
  "contexts",
  "webhooks",
  "crons",
  "loops",
  "files",
  "keychain",
  "apps",
  "memory",
  "skills",
  "personas",
  "meetings",
  "settings",
] as const;
export type View = (typeof VIEWS)[number];

export function isView(view: string | null | undefined): view is View {
  return (VIEWS as readonly (string | null | undefined)[]).includes(view);
}

export const appState = {
  me: null as Me | null,
  currentView: "chats" as View,
  viewRenderSeq: 0,
  topEl: null as HTMLElement | null,
  listEl: null as HTMLElement | null,
  mainEl: null as HTMLElement | null,
  botRailEl: null as HTMLElement | null,
  botDetailsEl: null as HTMLElement | null,
};

export function freshThreadRef(): string {
  return `web:${appState.me?.user ?? "anon"}:${crypto.randomUUID()}`;
}

export function orgName(fallback = "your organization"): string {
  return appState.me?.companyName?.trim() || fallback;
}

export function can(key: string): boolean {
  return appState.me?.permissions?.includes(key) === true;
}

export function canView(view: View): boolean {
  if (view === "loops") return can("loops");
  if (view === "inbox" || view === "calendar") return can("inbox");
  if (view === "activity") return botRailLayout();
  return true;
}

export function botRailLayout(): boolean {
  return can("bot-first") && !isPhone();
}

export const personasState = { list: [] as PersonaView[] };
