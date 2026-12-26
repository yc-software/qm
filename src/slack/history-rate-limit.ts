import { slackRetryAfterMs } from "./payloads.ts";
export const SHARED_SLACK_HISTORY_LIMIT = 15;

export function slackHistoryRateLimitMessage(
  error: unknown,
  opts: { setupUrl?: string; managed?: boolean; format?: "slack" } = {},
): string | undefined {
  const retryMs = slackRetryAfterMs(error);
  if (retryMs === undefined) return undefined;
  const retry = retryMs > 0 ? `in ${Math.ceil(retryMs / 1000)} seconds` : "shortly";
  const message = `Slack is temporarily limiting history reads, so I may be missing earlier context. Try again ${retry}`;
  if (!opts.managed) return opts.format === "slack" ? undefined : `${message}.`;
  let setupUrl: string | undefined;
  try {
    const url = new URL(opts.setupUrl ?? "");
    if (url.protocol === "https:" && !url.username && !url.password) setupUrl = url.href;
  } catch {
    setupUrl = undefined;
  }
  if (!setupUrl) return opts.format === "slack" ? undefined : `${message}.`;
  const setup =
    opts.format === "slack"
      ? `<${setupUrl.replace(/&/g, "&amp;").replace(/</g, "%3C").replace(/>/g, "%3E").replace(/\|/g, "%7C")}|set up your own Slack app>`
      : `[set up your own Slack app](${setupUrl})`;
  return `${message}, or ${setup}.`;
}
