import { shq } from "../util/shell.ts";

export const HARNESS_SYNC_PATH = "/v1/harness-sessions/sync";
const CLAUDE_AGENT_SDK_VERSION = "0.3.358";
const ACP_SDK_VERSION = "2.15.0";

const HARNESS_SETUP: Record<"claude-code" | "antigravity", string[]> = {
  "claude-code": [
    `npm install --no-audit --no-fund --silent @anthropic-ai/claude-agent-sdk@${CLAUDE_AGENT_SDK_VERSION}`,
  ],
  antigravity: [
    `npm install --no-audit --no-fund --silent @agentclientprotocol/sdk@${ACP_SDK_VERSION}`,
    `command -v agy >/dev/null || [ -x "$HOME/.local/bin/agy" ] || { echo "agy is not installed on this computer; have the person install Google's Antigravity CLI (the harness skill's antigravity reference says how to check readiness with doctor), then run this script again" >&2; exit 1; }`,
  ],
};

export interface HarnessLaunch {
  sessionId: string;
  harness: "claude-code" | "antigravity";
  bridgeSource: string;
  driverSource: string;
  collectorSource?: string;
  token: string;
  modelToken?: string;
  cwd: string;
  model?: string;
  smallModel?: string;
  resume?: string;
  archivePaths: string[];
}

function embed(file: string, source: string, marker: string): string[] {
  return [`base64 -d > ${file} <<'${marker}'`, Buffer.from(source).toString("base64"), marker];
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
    ...(launch.modelToken ? ["--model-token", shq(launch.modelToken)] : []),
    ...(launch.model ? ["--model", shq(launch.model)] : []),
    ...(launch.smallModel ? ["--small-model", shq(launch.smallModel)] : []),
    ...(launch.resume ? ["--resume", shq(launch.resume)] : []),
    ...launch.archivePaths.flatMap((path) => ["--archive-path", shq(path)]),
  ];
  return [
    "set -eu",
    `echo "harness session ${launch.sessionId}"`,
    'bin="$HOME/.qm-harness/bin"',
    'mkdir -p "$bin"',
    'cd "$bin"',
    `[ -f package.json ] || printf '{"private":true,"type":"module"}\\n' > package.json`,
    ...embed("bridge.mjs", launch.bridgeSource, "QM_HARNESS_BRIDGE"),
    ...embed(`${launch.harness}.mjs`, launch.driverSource, "QM_HARNESS_DRIVER"),
    ...(launch.collectorSource
      ? embed("collect-logs.mjs", launch.collectorSource, "QM_HARNESS_COLLECTOR")
      : ["rm -f collect-logs.mjs"]),
    ...HARNESS_SETUP[launch.harness],
    init.join(" "),
    `node bridge.mjs start --dir ${dir}`,
    "",
  ].join("\n");
}
