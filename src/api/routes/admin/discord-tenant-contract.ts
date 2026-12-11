import type { Tenant } from "../../../tenants/context.ts";

export interface DiscordUserMapping {
  discordUserId: string;
  email: string;
}

export interface DiscordTenantStatus {
  configured: boolean;
  connected: boolean;
  guildId?: string;
  guildName?: string;
  botUserId?: string;
  botUsername?: string;
  mappingCount: number;
  userMappings: DiscordUserMapping[];
  updatedBy?: string;
  updatedAt?: string;
  lastError?: string;
}

export interface DiscordTenantConnectInput {
  botToken?: string;
  guildId: string;
  userMappings: DiscordUserMapping[];
  updatedBy: string;
}

interface DiscordTenantRotateTokenInput {
  botToken: string;
  updatedBy: string;
}

interface DiscordTenantDisconnectInput {
  updatedBy: string;
}

export interface DiscordTenantAdminService {
  status(tenant: Tenant): Promise<DiscordTenantStatus>;
  connect(tenant: Tenant, input: DiscordTenantConnectInput): Promise<DiscordTenantStatus>;
  disconnect(tenant: Tenant, input: DiscordTenantDisconnectInput): Promise<DiscordTenantStatus>;
  rotateBotToken(tenant: Tenant, input: DiscordTenantRotateTokenInput): Promise<DiscordTenantStatus>;
}

export class DiscordConfigurationError extends Error {}
