# Connections settings: proposal

Status: proposed, not built. This describes where people and admins would connect Slack and other apps in Settings. Today's behavior comes first, as `main` has it.

## Today

Connections live in four places, and some apps appear in more than one.

| Where                            | Who                   | What it holds                                                                                                                      |
| -------------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Settings › General › Connections | everyone              | The person's Slack account, and a grid of catalog apps from [Composio](./composio.md) and apps MCP servers declare for the catalog |
| Browse › Keychain › Accounts     | everyone              | Apps an admin set up on Connectors, and MCP servers with their own sign-in                                                         |
| Settings › Connectors            | org admins and owners | OAuth apps for the built-in connectors, and the list of built-in connectors                                                        |
| Settings › Slack                 | org admins and owners | The workspace bot, external audience, pinned message and acknowledgment emoji                                                      |

The org's Composio key comes from the deployment or is a service credential an admin grants on Settings › Credentials.

What this causes:

- **Two systems link a person's apps, and General shows one.** General's grid lists catalog apps and the apps MCP servers declare for the catalog, but not OAuth apps set up on Connectors or MCP servers with their own sign-in. Where a person has no usable Composio key and no MCP server declares an app, General says "App connections aren’t available for your account yet. Ask your administrator to enable them." (`src/api/routes/composio.ts`) with a Try again button, even when the org has OAuth apps the person can link from Keychain.
- **Slack shows up four times:** the person's account on General, the same account in Keychain, an OAuth app on Connectors, and the workspace bot on the Slack page. The Connectors row is a separate Slack app with user scopes that lets each person link their own account (`src/connectors/oauth.ts`), while the workspace bot is set up on the Slack page. An org that has just connected its workspace still sees "Slack · Not configured" on Connectors.
- **Optional things read as errors.** A new deployment's Connectors page lists every built-in connector as "Not configured · Requires an OAuth app".
- **Admins can't see everything people can connect.** MCP servers with their own sign-in (`mcpPublicOAuthClients` in `src/mcp/mcp-tool-service.ts`) appear in Keychain but not on Connectors, and no page shows how many people use each app.
- **Keychain mixes accounts with credentials,** and it is reached from Browse, not Settings.

## Proposal

One page per audience, named by owner the way My spend and Spend are.

### Settings › My connections (everyone)

- One row per app, whatever signs it in. Four sources offer apps today: built-in OAuth providers an admin set up (`PROVIDERS` in `src/connectors/oauth.ts`), MCP servers with their own sign-in, apps an MCP server declares for the catalog, and the Composio catalog.
  - Rows match on the catalog's toolkit id. Declared apps carry one already, and `withConnectorApps` in `src/mcp/connector-apps.ts` merges them with catalog rows today. A built-in provider covers the toolkits whose API hosts in `APP_CONNECTION_ROUTES` (`src/connectors/app-connection-routes.ts`) are among its own `hosts` in `PROVIDERS`, so Google covers Gmail, Google Calendar, Google Tasks, Google Drive, Google Docs, Google Sheets and Google Slides. Slack, Notion and GitHub have no route and share their provider's id; X's toolkit is Twitter, an alias kept once on its `PROVIDERS` entry. An MCP server with its own sign-in has no toolkit id and stays its own row.
  - Where two sources offer the same app, new connections use a built-in provider first, then an app an MCP server declares, then the catalog. A connection a person already made through another of them stays connected and stays their row.
- Connected apps come first, each with Manage, which opens the account page Keychain opens today. Available apps follow, each with Connect.
- Slack is a row like any other: the person's own Slack account, linked through Slack's own sign-in where the org set one up, or through the catalog.
- With nothing to connect, one line: "No apps to connect yet. An admin adds them in Organization › Connections." There is no Try again.
- People who can open Organization › Connections also see one line linking to it.

It replaces General's Connections section and Keychain's Accounts group.

### Organization › Connections (org admins and owners)

It replaces Connectors and is open to the same people: org admins and owners. Top to bottom:

- **Slack**, described below.
- **Apps people can connect:** each app set up for the org and where its sign-in comes from: the deployment, an OAuth app or an MCP server. Catalog apps are not listed one by one; the App catalog covers them. A badge appears only where an admin has to act: Disabled, as Credentials calls it, or a broken sign-in, which opens the error the provider returned.
- **Add app** takes an OAuth app. Apps nobody has set up are a picker of logos inside Add app, not rows with a status.
- **App catalog:** whether a Composio key reaches the org, from the deployment or as a service credential, with a link to Settings › Credentials, where that key is granted today.

### Slack

Slack sits at the top of Organization › Connections and leaves the settings nav. It is not also a row in Apps: the sign-in people use to link their own Slack accounts is set in the Slack section only.

What the section shows depends on where the workspace connection comes from:

| Workspace connection                                                                                                                   | The section shows                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| None                                                                                                                                   | The Add to Slack card, and nothing else                                                                                                                 |
| An app QM's setup service is creating for the company, not yet connected                                                               | The Add to Slack card, with the setup checklist (`qm-slack-setup`) in place of its button, at the step it has reached: the token, then Slack's approval |
| QM's own Slack app, or the app its setup service created for the company                                                               | The workspace's name and "QM app", with Re-add, Disconnect and Settings                                                                                 |
| A custom app: tokens an admin pasted, an app the agent created from a config token, or an HTTP-mode app attached with a signing secret | The workspace's name and "Custom app", with Disconnect and Settings                                                                                     |
| An app the agent created from a config token, not yet installed                                                                        | The Add to Slack card, with that app's install link and Disconnect in place of its button, since QM's own app can't be added while it is there          |
| Tokens in the deployment's environment                                                                                                 | The workspace's name and "Set by the deployment", with Settings and no Disconnect                                                                       |
| Incomplete tokens in the deployment's environment                                                                                      | The Add to Slack card with the custom-app guide, and a line that the deployment's own Slack tokens are incomplete                                       |

- **Add to Slack card:** the first-run Slack card (`qm-onboarding-slack`), with its Add to Slack button as the one primary action. It gains the states below, and first-run and Settings › Onboarding show the same card, so the places can't drift apart. Chat's `add_to_slack` card (`src/agent/agent-tools/card.ts`) shows it too where QM can be added in one click, and otherwise keeps refusing, with its pointer moved from Settings → Slack to Organization › Connections.
  - Where the deployment offers QM's own Slack app, the button adds it, and "Use your own Slack app instead" opens today's custom-app guide from `plugins/web-ui/src/admin/integrations.ts`, with its Validate and connect button, the same guide the Workspace section opens.
  - Where only a custom app is possible, because the deployment has no Slack setup service or the service hasn't enabled this org, the card shows the guide straight away and no Add to Slack button, as today's Workspace card hides it then.
  - Where the setup service can't be reached, the card keeps Add to Slack and shows the service's error, as first-run does today, so an outage doesn't steer anyone to a custom app that would then block QM's own.
  - While QM's setup service is creating the company's app, the setup checklist (`qm-slack-setup`) takes the place of the card's own heading and button, at the step it has reached; only chat shows it today.
  - For an app the agent created that nobody has installed, the card shows that app's install link and Disconnect in place of its button.
  - For incomplete deployment tokens, the card shows the custom-app guide, as today's Workspace card does, since pasted tokens take over from the deployment's, with a line that the deployment's own tokens are incomplete.
- **Who can add Slack:** an owner outranked by someone with a higher role, an org admin or an owner with developer access, can't add Slack, re-add it or paste a custom app's tokens today (`authorizeSlackConnect` in `src/api/routes/admin/slack-installation.ts`). For them the card says someone with a higher role adds Slack instead of offering the button, and Re-add and the custom-app guide don't show. Disconnect stays.
- **Settings** opens Connections › Slack, grouped into sections the way General and Models are:
  - **Workspace:** the connection, and the guide to replace it with, or switch to, a custom Slack app. These act at once.
  - **People's Slack accounts:** where that sign-in comes from (the deployment or an OAuth app set here, with the catalog as the fallback) and what linking lets QM do: search and read Slack as that person, DMs included.
  - **Audience:** External Slack audience, with its own Save.
  - **How QM shows up:** Pinned channel message and Acknowledgment emoji, with one Save for both.

### Settings › General

General loses its Connections section.

### Browse › Keychain

Keychain keeps only credentials: the keys and files people paste for the agent, a personal Composio key included.

## Open decisions

- **Where Slack lives.** Inside Organization › Connections with its own sub-page, as above, or as its own settings page beside Connections. Its own page is one click closer, but sits beside Connections as if Slack were not one.
- **The org page's name.** Connections pairs with My connections. Integrations is the usual admin word, but two names for one list read as two different things in review. Apps is taken by QM's own apps.

## New work

- **My connections:** merge the four sources into one row per app in the shared app list (`externalApps` in `src/api/routes/composio.ts`, over `connectorApps`), which the catalog, the connections list and the authorize route's refusal already read, so all three apply the one rule for an app two of them offer; derive each built-in provider's toolkits from `APP_CONNECTION_ROUTES` rather than a second list. Chat's app catalog (`/v1/composio/toolkits`) serves the same merged rows, and the connect-apps skill (`skills-seed/connect-apps/SKILL.md`) follows the same order instead of using the catalog whenever it is available.
- **Organization › Connections:** rename Connectors and its route, fold Built-in connectors into the Apps list, and put apps nobody has set up in Add app's picker.
- **Slack:** move the workspace card onto Organization › Connections; reuse the first-run Slack card for the not-connected state, giving it the own-app link, the inline guide, the setup checklist, the not-yet-installed app's link, the incomplete-tokens line and the higher-role line in both places; set Slack's sign-in OAuth app from the Slack section; show the workspace's name for a custom app, where the row falls back to "Slack workspace" today when QM has no team name; tell the two cases today's `setupUnavailable` flag covers apart, an org the setup service hasn't enabled and a service that can't be reached; tell QM's app from a custom one by the install record's `installId`, which QM's setup service sets, instead of by whether an app token is saved, so an HTTP-mode custom app stops reading as QM's app when managed Slack is on; and a Save per section, so Acknowledgment emoji waits for Save instead of saving on each change.
- **Chat:** the `add_to_slack` card's refusals point to Organization › Connections instead of Settings → Slack.
- **Settings › Onboarding:** its Slack app step shows the Add to Slack card instead of always sending admins to make a custom app, and its OAuth apps step links to Organization › Connections instead of Connectors.
- **Keychain** drops its Accounts group. Account pages stay and open from My connections.
- **First-run welcome:** it draws General's apps grid today and would show My connections' rows instead.

## Follow-ups

These are separate changes after the restructure, each judged on its own:

- **Usage:** how many people connected each app, most used first, and how many linked their Slack account. Catalog connections live in Composio, so counting them means asking Composio's API.
- **MCP servers in Add app:** a form to add an MCP server with its own sign-in. Today only the admin API adds one; servers added that way already show in the Apps list.

## Not covered

- What a person sees for an app that needs an admin first.
- Browsing the catalog beyond search.
- A custom Slack app with only one of its two tokens saved.
