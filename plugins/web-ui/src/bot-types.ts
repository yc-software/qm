import type { TemplateResult } from "lit";
import type { IconNode } from "lucide";
import { describeSchedule } from "./cron-format";
import { isSharedScopeId } from "./core-bridge";
import type { BotCron } from "./bot-presence";
import type { CoreSession, ProjectIcon } from "./core-bridge";

export type PersonaRole = "owner" | "write" | "read";

export interface PersonaView {
  id: string;
  name: string;
  description: string;
  instructions: string;
  icon?: ProjectIcon;
  createdBy: string;
  createdAt: number | string;
  updatedAt: number | string;
  version: number;
  role: PersonaRole;
  chatBots?: string[];
  crons?: BotCron[];
  pinnedSessions?: CoreSession[];
}

export interface OwnCredential {
  id: string;
  service: string;
  accountLabel?: string;
}

export interface PersonaAccessInput {
  scopeId: string;
  role: PersonaRole;
  label?: string;
  pinned?: boolean;
}

export interface PersonaGrant extends PersonaAccessInput {
  grantedBy?: string;
  grantedAt?: number | string;
  label?: string;
  pinned?: boolean;
}

export interface PersonaDetail extends PersonaView {
  access: PersonaGrant[];
  credentials: Array<{ grantId: string; service: string; ownerId: string }>;
  skills?: Array<{ id: string; name: string; description: string }>;
}

export type Flash = string | TemplateResult;
export type ManageField = "description" | "instructions";

export const ROLE_LABELS: Record<PersonaRole, string> = { owner: "Owner", write: "Can edit", read: "Can chat" };
const ROLE_HINTS: Record<PersonaRole, string> = {
  owner: "Manage access and credentials",
  write: "Change instructions and skills",
  read: "Chat with it",
};
export const ROLE_ORDER: PersonaRole[] = ["owner", "write", "read"];

export function personaRoleMenuOptions(
  opts: { scopeId?: string; removable?: boolean; hints?: boolean } = {},
): Array<{ value: string; label: string; description?: string }> {
  const channelOnly = Boolean(opts.scopeId && isSharedScopeId(opts.scopeId));
  const roles = channelOnly ? (["read"] as const) : ROLE_ORDER;
  return [
    ...roles.map((role) => ({
      value: role,
      label: ROLE_LABELS[role],
      ...(opts.hints ? { description: ROLE_HINTS[role] } : {}),
    })),
    ...(opts.removable ? [{ value: "none", label: "Remove access" }] : []),
  ];
}
export const canEditPersona = (role: PersonaRole): boolean => role === "owner" || role === "write";
export const canSharePersona = (role: PersonaRole): boolean => role === "owner";
export const cronTitle = (cron: BotCron): string =>
  cron.title?.trim() || cron.action?.trim() || cron.message?.trim() || "Scheduled task";
export const cronScheduleLabel = (cron: BotCron): string => (cron.enabled ? describeSchedule(cron.schedule) : "Paused");
export interface PersonaAction {
  glyph: IconNode;
  label: string;
  run: () => void;
}
