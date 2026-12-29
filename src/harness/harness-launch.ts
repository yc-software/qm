import { shq } from "../util/shell.ts";

export const HARNESS_SYNC_PATH = "/v1/harness-sessions/sync";
const CLAUDE_AGENT_SDK_VERSION = "0.3.358";
const CODEX_VERSION = "0.180.0";

export const HARNESS_KINDS = ["claude-code", "codex"] as const;
export type HarnessKind = (typeof HARNESS_KINDS)[number];
export const HARNESS_NAMES: Record<HarnessKind, string> = { "claude-code": "Claude Code", codex: "Codex" };
const HARNESS_PACKAGES: Record<HarnessKind, string> = {
  "claude-code": `@anthropic-ai/claude-agent-sdk@${CLAUDE_AGENT_SDK_VERSION}`,
  codex: `@openai/codex@${CODEX_VERSION}`,
};

export interface HarnessLaunch {
  sessionId: string;
  harness: HarnessKind;
  bridgeSource: string;
  token: string;
  modelToken: string;
  cwd: string;
  model: string;
  smallModel?: string;
}

export function harnessLaunchScript(launch: HarnessLaunch): string {
  const dir = `"$HOME/.qm-harness/${launch.sessionId}"`;
  const init = [
    "node bridge.mjs init --dir",
    dir,
    "--harness",
    launch.harness,
    "--cwd",
    shq(launch.cwd),
    "--sync-url",
    `"$AGENT_API_URL${HARNESS_SYNC_PATH}"`,
    "--token",
    shq(launch.token),
    "--model-token",
    shq(launch.modelToken),
    "--model",
    shq(launch.model),
    ...(launch.smallModel ? ["--small-model", shq(launch.smallModel)] : []),
  ];
  return [
    "set -eu",
    `echo "harness session ${launch.sessionId}"`,
    'bin="$HOME/.qm-harness/bin"',
    'mkdir -p "$bin"',
    'cd "$bin"',
    `[ -f package.json ] || printf '{"private":true,"type":"module"}\\n' > package.json`,
    "base64 -d > bridge.mjs <<'QM_HARNESS_BRIDGE'",
    Buffer.from(launch.bridgeSource).toString("base64"),
    "QM_HARNESS_BRIDGE",
    `npm install --no-audit --no-fund --silent ${HARNESS_PACKAGES[launch.harness]}`,
    init.join(" "),
    `node bridge.mjs start --dir ${dir}`,
    "",
  ].join("\n");
}
