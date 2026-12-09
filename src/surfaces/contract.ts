import type { ActorAssertion, ConversationKind, DeliveryProvenance, OutgoingAttachment } from "../types.ts";

interface SurfaceRef {
  surface: string;
  account: string;
  workspace?: string;
  policyNamespace?: string;
  kind: ConversationKind;
  container: string;
  thread?: string;
}

export interface SurfaceUser {
  surface: string;
  account: string;
  id: string;
  principal: ActorAssertion;
  timezone?: string;
}

export interface SurfaceAccount {
  id: string;
  workspace?: string;
  policyNamespace?: string;
}

export interface ExternalAudienceAccess {
  companyDomains: string[];
  companyTeamIds: string[];
  serviceCredentials: string[];
}

export type TurnSurfaceOrigin = {
  author: Pick<SurfaceUser, "surface" | "account"> & { id?: string };
  workspace: string;
  policyNamespace?: string;
  replyThread?: string;
} & (
  | { audience: "internal" }
  | {
      audience: "external";
      access: ExternalAudienceAccess;
      guests?: true;
      connectorSource?: { connector: string; chatId: string; messageId: string };
    }
);

export function connectorSourceOf(origin?: TurnSurfaceOrigin) {
  if (origin?.audience === "external" && origin.guests && origin.connectorSource) {
    return { ...origin.connectorSource, account: origin.author.account };
  }
}

export function connectorSourceKey(origin?: TurnSurfaceOrigin): string | undefined {
  const source = connectorSourceOf(origin);
  return (
    source && JSON.stringify([source.account, origin?.author.id, source.connector, source.chatId, source.messageId])
  );
}

export function accountOf(origin: TurnSurfaceOrigin): SurfaceAccount {
  return { id: origin.author.account, workspace: origin.workspace };
}

interface OutboundMessage {
  text: string;
  attachments?: OutgoingAttachment[];
  provenance: DeliveryProvenance;
}

export interface SurfaceAction {
  id: string;
  label: string;
  style: "primary" | "danger" | "default";
  userIds?: readonly string[];
}

export interface SurfaceCapabilities {
  mirrored: boolean;
  liveReplies: boolean;
  nativeActor: boolean;
  externalParticipants: boolean;
  textOnly: boolean;
}

export const NON_WEB_PATHS = "skills' non-web paths apply, such as an ordinary authorization link";

export interface SurfacePromptHints {
  mentionSyntax: string;
  linkSyntax: string;
  autonomousStyle: string;
  conversationStyle: string;
}

export interface Surface<Native = unknown> {
  readonly kind: string;
  readonly label: string;
  readonly mark?: string;
  readonly capabilities: SurfaceCapabilities;
  readonly promptHints: SurfacePromptHints;
  post(ref: SurfaceRef, message: OutboundMessage, idempotencyKey: string): Promise<void>;
  threadTarget?(target: string, threadTs: string): Promise<string>;
  containerOf(target: string): string;
  principalFor(user: SurfaceUser): ActorAssertion;
  mention(user: SurfaceUser): string;
  native(kind: string): Native | null;
}
