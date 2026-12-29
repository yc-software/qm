import { shq } from "../util/shell.ts";

export const HARNESS_SYNC_PATH = "/v1/harness-sessions/sync";
const CLAUDE_AGENT_SDK_VERSION = "0.3.358";

export interface HarnessLaunch {
  sessionId: string;
  bridgeSource: string;
  collectorSource?: string;
  token: string;
  modelToken: string;
  cwd: string;
  model: string;
  smallModel: string;
  archivePaths: string[];
}

export function harnessLaunchScript(launch: HarnessLaunch): string {
  const dir = `"$HOME/.qm-harness/${launch.sessionId}"`;
  const init = [
    "node bridge.mjs init --dir",
    dir,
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
    "--small-model",
    shq(launch.smallModel),
    ...launch.archivePaths.flatMap((path) => ["--archive-path", shq(path)]),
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
    ...(launch.collectorSource
      ? [
          "base64 -d > collect-logs.mjs <<'QM_HARNESS_COLLECTOR'",
          Buffer.from(launch.collectorSource).toString("base64"),
          "QM_HARNESS_COLLECTOR",
        ]
      : ["rm -f collect-logs.mjs"]),
    `npm install --no-audit --no-fund --silent @anthropic-ai/claude-agent-sdk@${CLAUDE_AGENT_SDK_VERSION}`,
    init.join(" "),
    `node bridge.mjs start --dir ${dir}`,
    "",
  ].join("\n");
}
