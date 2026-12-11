import { z } from "zod";

export const discordSnowflake = z
  .string()
  .min(17)
  .max(20)
  .refine((id) => {
    return [...id].every((digit) => digit >= "0" && digit <= "9") && id[0] !== "0";
  });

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
  })
  .strict();

export type DiscordSettings = z.infer<typeof discordSettingsSchema>;
