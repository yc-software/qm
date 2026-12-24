#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bin="${QM_HARNESS_HOME:-$HOME/.qm-harness}/bin"
mkdir -p "$bin"
cp "$here/bridge.mjs" "$bin/bridge.mjs"
cd "$bin"
[ -f package.json ] || printf '{"private":true,"type":"module"}\n' > package.json
npm install --no-audit --no-fund --silent @anthropic-ai/claude-agent-sdk@0.3.358
echo "bridge ready: node $bin/bridge.mjs"
