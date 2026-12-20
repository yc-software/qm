import type { IncomingHttpHeaders } from "node:http";
import bolt from "@slack/bolt";

const { isValidSlackRequest } = bolt;
const MAX_SKEW_SECONDS = 5 * 60;

export function validSlackSignature(secret: string, headers: IncomingHttpHeaders, body: string): boolean {
  const signature = [headers["x-slack-signature"]].flat()[0];
  const ts = Number([headers["x-slack-request-timestamp"]].flat()[0]);
  if (!signature || !Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > MAX_SKEW_SECONDS) return false;
  return isValidSlackRequest({
    signingSecret: secret,
    body,
    headers: { "x-slack-signature": signature, "x-slack-request-timestamp": ts },
  });
}
