#!/usr/bin/env bash
set -euo pipefail
TREE="$1"; DB="$2"; CORE_PORT="$3"; WEB_PORT="$4"; STUB_PORT="$5"; LOG="$6"
secret() { node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"; }
cd "$TREE"
env -i PATH="$PATH" HOME="$HOME" USER=qa ${EXTRA_ENV:-} \
  ORG_ID=acme CORE_ORG_ID=acme DEV_INSTANCE_ORG_ID=acme \
  PORT="$CORE_PORT" PUBLIC_PORT="$WEB_PORT" PUBLIC_WEB_URL="http://localhost:$WEB_PORT" WEB_UI_BASE=/ \
  DATABASE_URL="$DB" ADMIN_GRANTS="qa-tester@example.com:org_admin" \
  NODE_ENV=development PORTAL_LOCAL_AUTH_BYPASS=1 PORTAL_DEV_PRINCIPAL=qa-tester@example.com DEV_INSTANCE_ADMIN_PRINCIPAL=qa-tester@example.com \
  SLACK_BOT_TOKEN= SLACK_APP_TOKEN= DEV_INSTANCE_NO_SLACK=1 SHUTDOWN_DRAIN_MS=2000 \
  CORE_SIGNING_SECRET="$(secret)" CAPABILITY_SECRET="$(secret)" PORTAL_IDENTITY_SECRET="$(secret)" \
  CONNECTOR_SECRET_KEY="$(secret)" PORTAL_SESSION_SECRET="$(secret)" \
  ANTHROPIC_API_KEY=stub-key ANTHROPIC_BASE_URL="http://127.0.0.1:$STUB_PORT" \
  nohup node src/index.ts > "$LOG" 2>&1 &
echo $! > "$LOG.pid"
for i in $(seq 1 120); do
  if grep -q "public front door on http://localhost:$WEB_PORT" "$LOG"; then echo "core ready"; break; fi
  sleep 1
done
grep -q "public front door" "$LOG" || { echo "core not ready"; tail -40 "$LOG"; exit 1; }
curl -sS -X PUT "http://localhost:$WEB_PORT/api/admin/scopes/org%3Aacme/command-policy" -H 'content-type: application/json' -H "origin: http://localhost:$WEB_PORT" \
  -d '{"mode":"denylist","rules":[{"pattern":"QA-RAN-","decision":"require_approval","reason":"QA fixture gate"}]}'
echo
