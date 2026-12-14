import { z } from "zod";

export class DiscordConfigurationError extends Error {}

export function isDiscordId(id: string) {
  return id.length > 0 && id.length <= 20 && [...id].every((digit) => digit >= "0" && digit <= "9");
}

export const discordSnowflake = z
  .string()
  .min(17)
  .refine((id) => isDiscordId(id) && id[0] !== "0");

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
    gateway: z.object({ connected: z.boolean(), error: z.string().optional() }).strict().optional(),
  })
  .strict();

export type DiscordSettings = z.infer<typeof discordSettingsSchema>;
