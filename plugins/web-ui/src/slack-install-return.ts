import { html, nothing } from "lit";
import { Check } from "lucide";
import { icon } from "./icons";

const SLACK_ERRORS: Record<string, string> = {
  slack_install_cancelled:
    "The install was cancelled in Slack. Choose Add to Slack in your QM conversation when you're ready.",
  workspace_already_connected: "That Slack workspace is already connected to another QM workspace.",
  workspace_not_enabled: "QM can't be added to that Slack workspace. Choose your own company's workspace.",
};

export interface SlackInstallReturn {
  tone: "ok" | "err";
  message: string;
}

export function takeSlackInstallReturn(): SlackInstallReturn | null {
  const url = new URL(location.href);
  const failure = url.searchParams.get("slack_error");
  const connected = url.searchParams.get("slack") === "connected";
  if (!failure && !connected) return null;
  url.searchParams.delete("slack_error");
  if (connected) url.searchParams.delete("slack");
  history.replaceState(history.state, "", url);
  return failure
    ? { tone: "err", message: SLACK_ERRORS[failure] ?? `Slack wasn't connected (${failure}). Try Add to Slack again.` }
    : { tone: "ok", message: "Connected to Slack. You can return to your QM conversation." };
}

export function slackInstallReturnNotice(r: SlackInstallReturn | null) {
  if (!r) return nothing;
  if (r.tone === "err") return html`<div class="form-error" role="alert" id="slack-install-return">${r.message}</div>`;
  return html`<div class="success-notice" role="status" id="slack-install-return">
    <span class="success-mark" aria-hidden="true">${icon(Check, 12)}</span><span>${r.message}</span>
  </div>`;
}
