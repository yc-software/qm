# Connections settings: proposal

Status: proposed, not built. This describes where people and admins would connect Slack and other apps in Settings. Today's behavior comes first, as `main` has it.

## Today

Connections live in four places, and some apps appear in more than one.

| Where                            | Who      | What it holds                                                                         |
| -------------------------------- | -------- | ------------------------------------------------------------------------------------- |
| Settings › General › Connections | everyone | The person's Slack account, and a grid of catalog apps from [Composio](./composio.md) |
| Browse › Keychain › Accounts     | everyone | Apps an admin set up on Connectors, and MCP servers with their own sign-in            |
| Settings › Connectors            | admins   | OAuth apps for the built-in connectors, and the list of built-in connectors           |
| Settings › Slack                 | admins   | The workspace bot, external audience, pinned message and acknowledgment emoji         |

The org's Composio key is a service credential an admin grants on Settings › Credentials.

What this causes:

- **Two systems link a person's apps, and General shows one.** General's grid lists only Composio catalog apps. Where a person has no usable Composio key, General says "App connections aren’t available for your account yet. Ask your administrator to enable them." (`src/api/routes/composio.ts`) with a Try again button, even when the org has OAuth apps the person can link from Keychain.
- **Slack shows up four times:** the person's account on General, the same account in Keychain, an OAuth app on Connectors, and the workspace bot on the Slack page. The Connectors row is a separate Slack app with user scopes that lets each person link their own account (`src/connectors/oauth.ts`), while the workspace bot is set up on the Slack page. An org that has just connected its workspace still sees "Slack · Not configured" on Connectors.
- **Optional things read as errors.** A new deployment's Connectors page lists every built-in connector as "Not configured · Requires an OAuth app".
- **Admins can't see everything people can connect.** MCP servers with their own sign-in (`mcpPublicOAuthClients` in `src/mcp/mcp-tool-service.ts`) appear in Keychain but not on Connectors, and no page shows how many people use each app.
- **Keychain mixes accounts with credentials,** and it is reached from Browse, not Settings.

## Proposal

One page per audience, named by owner the way My spend and Spend are.

### Settings › My connections (everyone)

- One row per app, whatever signs it in: an org OAuth app, an MCP server's own sign-in or the Composio catalog. QM picks the sign-in, so an app never shows twice. Where two offer the same app, the org's own sign-in wins over the catalog.
- Connected apps come first, each with Manage, which opens the account page Keychain opens today. Available apps follow, each with Connect.
- Slack is a row like any other: the person's own Slack account.
- With nothing to connect, one line: "No apps to connect yet. An admin adds them in Organization › Connections." There is no Try again.
- Admins also see one line linking to Organization › Connections.

It replaces General's Connections section and Keychain's Accounts group.

### Organization › Connections (admins)

It replaces Connectors. Top to bottom:

- **Slack**, described below.
- **Apps people can connect:** each app set up for the org, where its sign-in comes from (the deployment, an OAuth app, an MCP server or the catalog) and how many people have connected it, most used first. A badge appears only where an admin has to act: Off, or a broken sign-in.
- **Add app** takes an OAuth app or an MCP server. Apps nobody has set up are a picker of logos inside Add app, not rows with a status.
- **App catalog:** the org's Composio key, moved off Credentials. It is Off until an admin adds a key.

### Slack

Slack sits inside Organization › Connections and leaves the settings nav.

- **Not connected:** one card with a primary Connect Slack button, and nothing else until Slack is connected.
  - Where the deployment offers QM's own Slack app, the button connects. "Use your own Slack app instead" opens four numbered steps: create the app from QM's manifest, install it to the workspace, make an app-level token, and paste both tokens.
  - Where only a custom app is possible, the steps show straight away, and Connect Slack turns on once both tokens are pasted.
- **Connected:** one row naming the workspace and its app (QM app or custom app), with Settings. Settings opens Connections › Slack, grouped into sections the way General and Models are:
  - **Workspace:** the connection with Re-add or Disconnect, and the guide to replace it with, or switch to, a custom Slack app. These act at once.
  - **People's Slack accounts:** how many people linked their account, where that sign-in comes from (the deployment or an OAuth app set here), and what linking lets QM do: search and read Slack as that person, DMs included.
  - **Audience:** External Slack audience, with its own Save.
  - **How QM shows up:** Pinned channel message and Acknowledgment emoji, with one Save for both.

A deployment without Slack shows no Slack section. One without a Composio key shows the App catalog as Off.

### Settings › General

General loses its Connections section. The model plan buttons say Sign in, so Connect only ever means apps.

### Browse › Keychain

Keychain keeps only credentials: the keys and files people paste for the agent.

## Open decisions

- **Where Slack lives.** Inside Organization › Connections with its own sub-page, as above, or as its own settings page beside Connections. Its own page is one click closer, but sits beside Connections as if Slack were not one.
- **The org page's name.** Connections pairs with My connections. Integrations is the usual admin word, but two names for one list read as two different things in review. Apps is taken by QM's own apps.
- **Personal Composio keys.** Whether a Composio key a person adds in Keychain still turns the catalog on for them once the org key lives on Organization › Connections.

## New work

- **My connections:** merge connector providers, MCP servers with their own sign-in and catalog apps into one row per app, with one rule for an app two of them offer.
- **Organization › Connections:** rename Connectors and its route, fold Built-in connectors into the Apps list, add a form for MCP servers (today only the admin API adds one), and a picker for apps nobody has set up.
- **Usage:** a count of the people who connected each app, across connector accounts, MCP sign-ins and catalog connections.
- **App catalog:** the Composio key as one org setting instead of a granted credential.
- **Slack:** the not-connected card; Slack's sign-in OAuth app set from the Slack settings; a count of linked Slack accounts; the workspace's name for a custom app, where the row falls back to "Slack workspace" today when QM has no team name; and a Save per section, so Acknowledgment emoji waits for Save instead of saving on each change.
- **Keychain** drops its Accounts group. Account pages stay and open from My connections.
- **First-run welcome:** it draws General's apps grid today and would show My connections' rows instead.

## Not covered

- What a person sees for an app that needs an admin first.
- Browsing the catalog beyond search.
- Slack with only one of its two tokens saved.
