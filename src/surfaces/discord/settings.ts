import { z } from "zod";
import type { AdvisoryLock } from "../../persistence/advisory-lock.ts";
import type { PgPool } from "../../persistence/pg-pool.ts";
import type { Tenant } from "../../tenants/context.ts";

export class DiscordConfigurationError extends Error {}

export const discordSnowflake = z
  .string()
  .min(17)
  .max(20)
  .refine((id) => [...id].every((digit) => digit >= "0" && digit <= "9") && id[0] !== "0");

export const discordSettingsSchema = z
  .object({
    guildId: discordSnowflake,
    guildName: z.string(),
    botUserId: discordSnowflake,
    botUsername: z.string(),
    tokenRef: z.string().min(1),
    userMappings: z.array(z.object({ discordUserId: discordSnowflake, email: z.email() }).strict()),
    version: z.uuid(),
    updatedAt: z.iso.datetime(),
    updatedBy: z.string().min(1),
    gatewayError: z.string().optional(),
  })
  .strict();

export type DiscordSettings = z.infer<typeof discordSettingsSchema>;

export type DiscordStore = { pg: Pick<PgPool, "forTenant">; lock: AdvisoryLock };

export async function readDiscordSettings({ pg }: DiscordStore, tenant: Tenant) {
  const row = (
    await pg.forTenant(tenant).q("SELECT settings->'discord' AS discord FROM tenants WHERE id = $1", [tenant.id])
  )[0];
  return row?.discord ? discordSettingsSchema.parse(row.discord) : undefined;
}

export async function writeDiscordSettings({ pg }: DiscordStore, tenant: Tenant, config: DiscordSettings | null) {
  await pg
    .forTenant(tenant)
    .q("SELECT qm_set_discord_settings($1::uuid, $2::jsonb)", [tenant.id, config && JSON.stringify(config)]);
}

export function withDiscordSettings<T>({ lock }: DiscordStore, tenant: Tenant, work: () => Promise<T>) {
  return lock.withLock(`discord-config:${tenant.id}`, work);
}
