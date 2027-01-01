import { slackRetryAfterMs } from "./payloads.ts";
export const SHARED_SLACK_HISTORY_LIMIT = 15;

function publicHttpsUrl(raw: string | undefined): string | undefined {
  const url = raw ? URL.parse(raw) : null;
  return url?.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
}

export function slackHistoryRateLimitMessage(
  error: unknown,
  opts: { setupUrl?: string; managed?: boolean; format?: "slack" } = {},
): string | undefined {
  const retryMs = slackRetryAfterMs(error);
  if (retryMs === undefined) return undefined;
  const retry = retryMs > 0 ? `in ${Math.ceil(retryMs / 1000)} seconds` : "shortly";
  const message = `Slack is temporarily limiting history reads, so I may be missing earlier context. Try again ${retry}`;
  const setupUrl = opts.managed ? publicHttpsUrl(opts.setupUrl) : undefined;
  if (!setupUrl) return opts.format === "slack" ? undefined : `${message}.`;
  const setup =
    opts.format === "slack"
      ? `<${setupUrl.replace(/&/g, "&amp;").replace(/</g, "%3C").replace(/>/g, "%3E").replace(/\|/g, "%7C")}|set up your own Slack app>`
      : `[set up your own Slack app](${setupUrl})`;
  return `${message}, or ${setup}.`;
}
