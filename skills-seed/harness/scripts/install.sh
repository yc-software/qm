#!/usr/bin/env bash
set -euo pipefail
harness="${1:-claude-code}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bin="$HOME/.qm-harness/bin"
mkdir -p "$bin"
cp "$here"/*.mjs "$bin/"
cd "$bin"
[ -f package.json ] || printf '{"private":true,"type":"module"}\n' > package.json
case "$harness" in
  claude-code)
    npm install --no-audit --no-fund --silent @anthropic-ai/claude-agent-sdk@0.3.358
    ;;
  antigravity)
    npm install --no-audit --no-fund --silent @agentclientprotocol/sdk@2.15.0
    command -v agy >/dev/null || [ -x "$HOME/.local/bin/agy" ] || curl -fsSL https://antigravity.google/cli/install.sh | bash
    ;;
  *)
    echo "usage: install.sh [claude-code|antigravity]" >&2
    exit 2
    ;;
esac
echo "bridge ready: node $bin/bridge.mjs"
