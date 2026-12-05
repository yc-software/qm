import type { TemplateResult } from "lit";
import type { BotCron } from "./bot-presence";
import { api, type ProjectIcon } from "./core-bridge";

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
  crons?: BotCron[];
}

export interface OwnCredential {
  id: string;
  service: string;
  accountLabel?: string;
}

export interface PersonaGrant {
  scopeId: string;
  role: PersonaRole;
  grantedBy?: string;
  grantedAt?: number | string;
  label?: string;
  avatarUrl?: string;
  personasEnabled: boolean;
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
export const ROLE_ORDER: PersonaRole[] = ["owner", "write", "read"];
export const ROLE_HINTS: Record<PersonaRole, string> = {
  owner: "Manage access and credentials",
  write: "Change instructions and skills",
  read: "Chat with it",
};
export const savePersonaAccess = (
  id: string,
  access: ReadonlyArray<Pick<PersonaGrant, "scopeId" | "role" | "pinned">>,
): Promise<unknown> =>
  api(`/api/personas/${encodeURIComponent(id)}/access`, {
    method: "PUT",
    body: JSON.stringify({
      access: access.map(({ scopeId, role, pinned }) => ({ scopeId, role, ...(pinned ? { pinned } : {}) })),
    }),
  });
export const canEditPersona = (role: PersonaRole): boolean => role === "owner" || role === "write";
export const canSharePersona = (role: PersonaRole): boolean => role === "owner";
export const cronTitle = (cron: BotCron): string =>
  cron.title?.trim() || cron.action?.trim() || cron.message?.trim() || "Scheduled task";
