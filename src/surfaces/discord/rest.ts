import { DiscordAPIError, REST, Routes, type APIGuild, type APIUser } from "discord.js";
import { reportFailure } from "../../util/errors.ts";
import { DiscordConfigurationError } from "./settings.ts";

type RestOptions = NonNullable<ConstructorParameters<typeof REST>[0]>;
type DiscordRestOptions = Omit<RestOptions, "makeRequest">;

export function discordRestOptions(options: DiscordRestOptions = {}) {
  const makeRequest = globalThis.fetch as unknown as NonNullable<RestOptions["makeRequest"]>;
  return { ...options, makeRequest };
}

export async function verifyDiscordInstallation(token: string, guildId: string, options?: DiscordRestOptions) {
  const rest = new REST(discordRestOptions({ version: "10", timeout: 8_000, retries: 1, ...options })).setToken(token);
  try {
    const api = async <T>(route: `/${string}`, stage: "token" | "server") => {
      try {
        return (await rest.get(route)) as T;
      } catch (cause) {
        if (cause instanceof DiscordAPIError && cause.status === 401)
          throw new DiscordConfigurationError(
            "Discord rejected the bot token. Copy the token from the app’s Bot tab.",
            {
              cause,
            },
          );
        if (cause instanceof DiscordAPIError && stage === "server" && (cause.status === 403 || cause.status === 404))
          throw new DiscordConfigurationError(
            "The token is valid, but that bot cannot access this server. Check the server ID and install this exact bot with Guild Install.",
            { cause },
          );
        reportFailure(`Discord ${stage} verification`, cause);
        throw new DiscordConfigurationError(
          "QM could not verify the bot with Discord’s API. Try connecting again shortly.",
          {
            cause,
          },
        );
      }
    };
    const bot = await api<APIUser>("/users/@me", "token");
    if (!bot.bot) throw new DiscordConfigurationError("Use a Discord bot token, not a user or OAuth credential.");
    const guild = await api<APIGuild>(Routes.guild(guildId), "server");
    if (guild.id !== guildId) throw new DiscordConfigurationError("Discord returned a different server ID.");
    return { bot, guild };
  } finally {
    rest.clearHashSweeper();
    rest.clearHandlerSweeper();
  }
}
