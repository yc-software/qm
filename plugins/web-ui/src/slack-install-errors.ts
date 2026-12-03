const SLACK_INSTALL_ERRORS: Record<string, string> = {
  slack_install_cancelled:
    "The install was cancelled in Slack. Choose Add to Slack in your QM conversation when you're ready.",
  workspace_already_connected: "That Slack workspace is already connected to another QM workspace.",
  workspace_not_enabled: "QM can't be added to that Slack workspace. Choose your own company's workspace.",
};

export const slackInstallErrorMessage = (code: string) =>
  SLACK_INSTALL_ERRORS[code] ?? `Slack wasn't connected (${code}). Try Add to Slack again.`;
