export const SLACK_CONVERSATIONS_CREATE_NAME_MAX = 80;

export function slackChannelSlug(raw: string, truncate = true): string {
  const input = raw.trim().toLowerCase();
  let out = "";
  let prevDash = false;
  for (let i = 0; i < input.length && (!truncate || out.length < SLACK_CONVERSATIONS_CREATE_NAME_MAX); i++) {
    const code = input.charCodeAt(i);
    const alnum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (alnum || code === 95) {
      out += input[i];
      prevDash = false;
    } else if (out.length > 0 && !prevDash) {
      out += "-";
      prevDash = true;
    }
  }
  while (out.endsWith("-")) out = out.slice(0, -1);
  return out;
}
