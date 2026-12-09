import { canvasToast } from "./split";

const SLACK_ERRORS: Record<string, string> = {
  slack_install_cancelled:
    "The install was cancelled in Slack. Choose Add to Slack in your QM conversation when you're ready.",
  workspace_already_connected: "That Slack workspace is already connected to another QM workspace.",
  workspace_not_enabled: "QM can't be added to that Slack workspace. Choose your own company's workspace.",
};

export function showSlackInstallReturn(): void {
  const url = new URL(location.href);
  const failure = url.searchParams.get("slack_error");
  const connected = url.searchParams.get("slack") === "connected";
  if (!failure && !connected) return;
  canvasToast(
    failure
      ? (SLACK_ERRORS[failure] ?? `Slack wasn't connected (${failure}). Try Add to Slack again.`)
      : "Connected to Slack. You can return to your QM conversation.",
  );
  url.searchParams.delete("slack_error");
  if (connected) url.searchParams.delete("slack");
  history.replaceState(history.state, "", url);
}
