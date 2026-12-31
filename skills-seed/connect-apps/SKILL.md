---
name: connect-apps
description: Link a user's Slack account or add QM to the company Slack, or connect an administrator-enabled SaaS app with a one-time OAuth consent link.
---

## Connecting SaaS apps

Check Composio availability through `GET /v1/composio/toolkits` on the authenticated QM API. When available, load the `composio` skill and use its discovery and consent flow instead
of the direct OAuth flow below. An empty direct OAuth list or a native
`oauth_not_configured` error does not describe Composio availability. Preserve explicit
app restrictions and account permissions; never switch credentials to evade a denial.

When `$AGENT_OAUTH_CONSENT_TOKEN` is set you can help the user connect a SaaS app via a browser
consent link they tap — you never see or enter their password. The direct OAuth allowlist is
the providers configured by the admin, the catalog entries with `configured: true`:

```sh
curl -fsS "$AGENT_API_URL/v1/connectors/catalog" -H "x-agent-capability: $AGENT_API_TOKEN" \
  | jq -r '.catalog[] | select(.configured) | .provider'
```

Offer direct OAuth links only for those providers, and none when the list is empty. Mint a single-use link for the selected provider, then give the user the full URL to open:
curl -sS -X POST "$AGENT_API_URL/v1/connectors/oauth/consent/mint" \
      -H "X-Agent-Capability: $AGENT_OAUTH_CONSENT_TOKEN" -H 'content-type: application/json' \
-d '{"provider":"<configured-provider>"}'

- The response has `connectUrl` — give the user THAT exact URL (it is the full public tap-through
  link). Do NOT build it yourself or prepend `$AGENT_API_URL` — that private base isn't reachable
  from a browser.
- If mint returns `oauth_not_configured`, the native provider is not configured. Do not retry that
  direct OAuth path or re-send old links; this does not establish that every access path is unavailable.
- You cannot open the link yourself; relay the URL, tell them to tap Allow, then return. After they
  connect, the app's tools/skills work in your 1:1s with them.

## Connect a personal Slack account

When someone asks to connect Slack or use their existing web connectors from Slack, offer the personal Slack linking widget in web chat, or direct them to QM web Settings (`/?view=settings`) and **Link your Slack account** from Slack. They must sign in with their existing web account before connecting. This authorizes personal Slack access and links their verified Slack identity to that QM account. Workspace bot installation is separate. Do not create a generic Composio Slack link or infer identity from matching emails.

In web chat, when someone asks to link or connect their Slack, call the `card` tool with kind `link_slack` and reply with one short line. Do not list other options. The card shows the personal linking button and its verified connection status. When they ask to add or install QM in their Slack, call `card` with kind `add_to_slack`. Show one Slack card per reply, and do not describe buttons or name a workspace around it. `card` checks the real state first; when it returns an error, no card is shown, so do what the error says instead of promising one. Once the install finishes, the chat says they added QM to Slack. Reply with one line saying QM is in their Slack workspace. Then explain in one or two plain sentences that this was the company step, done once by an admin so the team can message QM in Slack, and that linking their own Slack account is a separate step each person does so QM can search Slack and act as them. Then call `card` with kind `link_slack`. Outside web chat, send them to QM web Settings while signed into their existing web account; the `card` tool exists only in web chat.

## Dedicated Slack apps for personas

Connect the organization's Slack workspace first. A persona owner can create an app there using the saved org configuration token. Only org admins may supply credentials or attach an existing app. The install must identify the same workspace and enterprise; an enterprise-wide install without a workspace won't work.

### First-time setup: Slack App Configuration Token

For one-click persona setup an org admin must save an **App Configuration Token** for the connected workspace. The token is encrypted; refresh tokens rotate via `tooling.tokens.rotate`.

- Check `GET /v1/personas/:id/slack` (`hasOrgConfigToken`). The admin token status alone does not establish persona access. After a workspace or enterprise change, or for a token saved only for base setup (the save reply carries a `warning`), have an org admin save a token for the current workspace in persona setup.
- **Where the user can find it:** open `https://api.slack.com/apps`, scroll to the bottom section **Your App Configuration Tokens**, click **Generate Token**, pick their Slack workspace, and copy the **Refresh Token** (`xoxe-1-…`, preferred so QM auto-rotates it) or **Access Token** (`xoxe.xoxp-…`).
- **Getting it with a live browser:** if the user asks QM to set it up and a browser (`browse` skill) is available, open `https://api.slack.com/apps` in the user's browser profile (routing any Slack sign-in wall through the live view), scroll to **Your App Configuration Tokens → Generate Token**, select the workspace, capture the Refresh Token (`xoxe-1-…`) and Access Token (`xoxe.xoxp-…`) without printing them in chat, and save them immediately via `PUT /v1/admin/slack-config-token` with `{"refreshToken":"…","accessToken":"…"}`.
- **Without a config token (manual fallback):** `GET /v1/personas/:id/slack` also returns `manifestCreateUrl` (pre-filled Slack app manifest link). An org admin can create/install the app in Slack and attach it with `PUT /v1/personas/:id/slack` (`{"botToken":"xoxb-…","signingSecret":"…"}`).

### Creating and installing a persona's Slack app

1. Call `POST /v1/personas/:id/slack/create` (empty body `{}` uses the saved org config token, or an org admin can pass `{"refreshToken":"…"}` / `{"configToken":"…"}` for a one-off token).
2. The response returns `oauthAuthorizeUrl` (`status: "pending_install"`). Give the user that exact link — one click on **Allow** in Slack completes OAuth, saves the bot token, and starts the persona's Slack bot automatically.
3. To remove it later, call `DELETE /v1/personas/:id/slack` (pass `{"deleteRemote":true}` to also delete the app in Slack).

Creating the app, changing the persona's icon and restoring a version each apply an image or custom emoji icon to the Slack app. When Slack refuses it, the reply carries `slackIconWarning`, which gives Slack's error and what it needs. The fix is an `{"kind":"image","url":…}` icon at a public https URL that meets it, such as a larger original or an enlarged copy of the emoji.
