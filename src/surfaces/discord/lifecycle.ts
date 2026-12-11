import { DiscordAPIError, DiscordjsErrorCodes, Status, type Client } from "discord.js";
import { jitteredBackoffMs } from "../../util/async.ts";

export const DISCORD_LOGIN_TIMEOUT_MS = 25_000;
export const DISCORD_GATEWAY_HEALTH_MS = 25_000;

export type DiscordGatewayFailure = {
  failures: number;
  message: string;
  paused: boolean;
  retryAt?: Date;
};

export function discordBotReady(client: Client | undefined): client is Client<true> {
  return Boolean(
    client?.isReady() && client.ws.shards.size > 0 && client.ws.shards.every((s) => s.status === Status.Ready),
  );
}

export function gatewayRetry(
  failures: number,
  now: number,
  closeCode?: number,
  error?: unknown,
): DiscordGatewayFailure {
  const count = Math.min(failures + 1, 16);
  if (closeCode === 4014) {
    return { failures: count, paused: true, message: "Enable Message Content Intent, then save the bot token again." };
  }
  if (
    closeCode === 4004 ||
    (error instanceof DiscordAPIError && error.status === 401) ||
    (typeof error === "object" && error !== null && "code" in error && error.code === DiscordjsErrorCodes.TokenInvalid)
  ) {
    return { failures: count, paused: true, message: "Discord rejected the bot token. Update it in Token rotation." };
  }
  if (closeCode !== undefined && [4010, 4011, 4012, 4013].includes(closeCode)) {
    return {
      failures: count,
      paused: true,
      message: "Discord refused the Gateway configuration. Check the bot settings before retrying.",
    };
  }
  return {
    failures: count,
    paused: false,
    message: "Discord Gateway is temporarily unavailable. QM will retry automatically.",
    retryAt: new Date(now + 15_000 + jitteredBackoffMs(count, { baseDelayMs: 15_000, maxDelayMs: 15 * 60_000 })),
  };
}
