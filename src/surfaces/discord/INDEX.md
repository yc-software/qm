# src/surfaces/discord: one Discord bot per workspace, Gateway in and REST out, on top of generic-chat

Covers: `src/surfaces/discord/`

A workspace (tenant) admin connects one Discord bot to one Discord server ("guild"). This directory stores that binding, keeps the bot logged in to the Discord Gateway with discord.js, turns Gateway events into generic-chat protocol-2 events, and implements `GenericChatClient` on discord.js so the shared generic-chat runtime can post, edit, delete, pin, react and show typing. Turn handling, approvals, mirroring and delivery belong to `src/surfaces/generic-chat/`, not here. The generic-chat "account" of every Discord chat, DMs included, is the bound guild id. Example: an admin PUTs `/v1/admin/discord-tenant` with a bot token, a guild id and user mappings; `connect` checks the token with Discord, stores it in the secret store and writes the settings with a new `version`; the reconciler logs the bot in; a guild message reaches `messageCreate`, is normalized by `normalizeDiscordMessageEvent` and handed to `runtime.inbound.dispatch`; replies and queued deliveries go out through `createDiscordClient`.

## Entry points

- `src/surfaces/discord/integration.ts#createDiscordIntegration`: built once in `src/wiring.ts#createDiscordIntegration`; returns `admin`, `start`, `stop`. `start` is called with the other background work (`src/wiring.ts#discord.start()`), so only when `src/wiring.ts#backgroundWorkEnabled` is true.
- `GET`, `PUT`, `DELETE /v1/admin/discord-tenant` (`src/api/routes/admin.ts#/v1/admin/discord-tenant`): the handlers in `src/api/routes/admin/discord-tenant.ts#putDiscordTenant` call `status`, `connect` and `disconnect` of `src/surfaces/discord/admin.ts#createDiscordAdmin`. A thrown `DiscordConfigurationError` becomes a 400 that shows its message to the admin (`src/api/routes/admin/discord-tenant.ts#invalid_discord_tenant`). The settings page is `plugins/web-ui/src/admin/discord.ts#/api/discord-tenant`.
- `src/surfaces/discord/client.ts#createDiscordClient`: handed to the shared chat runtime in `src/wiring.ts#createDiscordClient(getClient, canDm)`.
- `src/surfaces/discord/client.ts#DISCORD_HOST`: surface kind `discord` and its flags; wiring reads it for the surface registry and the approval-card routes.
- `src/surfaces/discord/gateway.ts#createDiscordGateway`: Gateway listeners for message create, update, delete, bulk delete, reaction add and remove, and button clicks. `src/surfaces/discord/integration.ts#startBinding` starts them once the bot is ready and matches the configuration.
- Timers: the ownership sweeper `discover` and, while the lease is held, the reconcile sweeper `sync`, both every 60 s and once at start (`src/surfaces/discord/integration.ts#DISCOVERY_INTERVAL_MS`).
- Imported elsewhere: `discordSettingsSchema` by `src/tenants/settings.ts#discordSettingsSchema`, `discordPrincipal` by `src/api/routes/admin/principal-links.ts#discordPrincipal`.

## Can and can't

- One bot and one guild per workspace, and a guild or bot belongs to one workspace: unique indexes in `db/migrations/0057-discord-integration.sql#tenants_discord_guild_uidx`; a violation becomes "already connected to another QM workspace" (`src/surfaces/discord/admin.ts#23505`).
- Can't change an existing binding's guild or bot application; disconnect first (`src/surfaces/discord/admin.ts#Disconnect the existing bot before changing its server or application`). The first save needs `botToken`. A later save without it keeps the stored token and `version` and changes only the mappings, `updatedAt` and `updatedBy`.
- A save with `botToken` checks it against Discord without a Gateway login: it must be a bot token and the bot must be able to read the guild (`src/surfaces/discord/rest.ts#verifyDiscordInstallation`). A save without it makes no Discord call.
- User mappings (Discord user id to email): each user and each email once (`src/surfaces/discord/admin.ts#Each person can be linked only once`), and every email must pass `deps.members`, wired to `src/wiring.ts#vouchedInternalEmails`. `userMappings` is the whole wanted list: links missing from it are removed, and leaving the field out removes all of them (`src/surfaces/discord/admin.ts#syncLinks`).
- `discord:` principal links can't be created through the general principal-link route (`src/api/routes/admin/principal-links.ts#DISCORD_LINKS_LIVE_IN_DISCORD_SETTINGS`).
- Only the process holding the leader lease `discord-gateway` logs bots in and runs the Discord delivery relay, and it takes the lease only while at least one binding exists (`src/surfaces/discord/integration.ts#discord-gateway`). In any other process the client answers 503 (`src/surfaces/discord/client.ts#is not connected`).
- A bot stopped for a configuration fault stays stopped until a save that includes `botToken`; the same token works. The fault is stored as `gatewayError`, `startBinding` does not start a config that has one, and only a save with `botToken` writes a new `version` without it (`src/surfaces/discord/integration.ts#slot.stopped`). Faults: a rejected token, a `ShardDisconnect` event (`src/surfaces/discord/integration.ts#closeReason`; code 4014 means the Message Content intent is off), removal from the guild, or a ready bot that is not the configured bot in the configured guild. Any other login failure, including the 25 s login timeout, is retried at the first reconcile after `src/surfaces/discord/integration.ts#IDENTIFY_SPACING_MS` (86.4 s).
- Inbound covers only the bound guild and DMs with the bot (`src/surfaces/discord/events.ts#messagePlace`). A DM event is dropped unless the Discord user is linked to an email and is a current member of the guild (`src/surfaces/discord/events.ts#normalizedUser`). In a guild channel an unlinked user is passed on without an email, which generic-chat classifies as an external guest (`src/surfaces/generic-chat/adapter.ts#isExternalGuest`).
- Guild channels are always external groups, even for linked members (`groupsAreExternal` in `src/surfaces/discord/client.ts#DISCORD_HOST`): generic-chat ignores button clicks there (`src/surfaces/generic-chat/inbound.ts#who.openGroup`), and with `cardsInDmsOnly` the approval-card route gives a destination only for a DM (`src/surfaces/generic-chat/approvals.ts#dmOnly`).
- A button click is passed on only when the clicking user is linked and, in a DM, still in the guild; anyone else gets an ephemeral refusal (`src/surfaces/discord/gateway.ts#CANT_APPROVE`).
- Replies can't ping anyone: every send and edit carries `src/surfaces/discord/client.ts#ALLOWED_MENTIONS` with an empty `parse`.
- Outbound sizes (`src/surfaces/discord/client.ts#DISCORD_LIMITS`): a post is split at 2,000 characters; at most 10 files and 10 MiB per message, further files go into follow-up messages; a file over 10 MiB is left out and named in a notice; more than 25 buttons is a 400. An edit over 2,000 characters is refused with 400, not split, and an edit can't add files (`src/surfaces/discord/client.ts#editOptions`).
- DMs out: for `post` and `update` the recipient must be a current guild member and `canDm` must hold, meaning the user's linked email passes `deps.members` (`src/surfaces/discord/client.ts#validatedDm`, `src/surfaces/discord/integration.ts#canDm`). `typing`, `delete`, `pin` and `react` skip both checks. A post with `recipient_user_id` goes to that user's DM, not to `chat_id` (`src/surfaces/discord/client.ts#dmForRecipient`). Group DMs are refused (`src/surfaces/discord/client.ts#is not one-to-one`).
- Threads: `thread_id` is first looked up as a thread under `chat_id`. If there is none, it is taken as a message id in `chat_id` and a thread is started from that message, named from its text, at most 100 characters (`src/surfaces/discord/client.ts#sendThread`). A thread under another parent is a 400.
- Files: inbound downloads come only from the two Discord CDN hosts, over https, without following redirects (`src/surfaces/discord/client.ts#DISCORD_CDN_HOSTS`). Outbound files are native attachments; `file_ids`, `fileUrl` and `upload` answer 400.
- Errors (`src/surfaces/discord/client.ts#discordRefusal`): a Discord 404 stays 404, 403 becomes 422, other 4xx except 401, 408 and 429 keep their status. These and the client's own 4xx are final refusals for a delivery (`src/delivery/relay.ts#refusedStatus`). Anything else, including the 503 for a bot that is not connected, is rethrown and the delivery is retried.

## State

- `tenants.settings->'discord'` (`src/surfaces/discord/settings.ts#discordSettingsSchema`), durable: `guildId`, `guildName`, `botUserId`, `botUsername`, `tokenRef`, `version`, `updatedAt`, `updatedBy`, `gatewayError`. Written through `src/surfaces/discord/settings.ts#qm_set_discord_settings` under the advisory lock `discord-config:<tenant id>` (`src/surfaces/discord/settings.ts#withDiscordSettings`) by `connect`, `disconnect` and `src/surfaces/discord/integration.ts#recordError`.
- Secret store, durable (built in `src/wiring.ts#deriveConnectorKey(config.connectorSecretKey, "discord")`): the bot token under `discord-<tenant id>-<version>`. Replaced and disconnected tokens are deleted. The token is in neither the settings nor `status`.
- User mappings, durable: principal links from `discord:<user id>` to an email with origin `discord-settings` (`src/surfaces/discord/settings.ts#DISCORD_LINK_ORIGIN`). They are not part of the settings object.
- SQL function `qm_discord_bindings` (`db/migrations/0057-discord-integration.sql#qm_discord_bindings`): tenant id and settings `version` of each serving tenant that has a binding, optionally for one guild. It is the reconciler's wanted list and the guild-to-tenant lookup.
- In memory only, rebuilt by the reconciler after a restart: `slots` (per tenant: version, live bot, start in progress, stopped, retry time), `active` (guild id to live bot), `lookups` (tenant lookups in flight) and the gateway's per-message event queue.

## Already here, don't rebuild

- Splitting a reply into Discord-sized messages: `src/surfaces/discord/client.ts#planDiscordMessage`.
- Send deduplication: a nonce hashed from the guild id, part number, idempotency key, destination, body and file names and sizes, sent with `enforceNonce` (`src/surfaces/discord/client.ts#stableNonce`).
- Token and guild check without a Gateway login: `src/surfaces/discord/rest.ts#verifyDiscordInstallation`.
- discord.js REST sent through the global `fetch`: `src/surfaces/discord/rest.ts#discordRestOptions`. `src/surfaces/discord/gateway.ts#discordGatewayClient` applies it and fixes the intents and partials.
- Who a Discord user is: `src/surfaces/discord/settings.ts#discordLinkedEmail` for one user, `src/surfaces/discord/settings.ts#discordUserMappings` for all. Id validation: `src/surfaces/discord/settings.ts#discordSnowflake`.
- Lookalikes: guild membership is checked by `src/surfaces/discord/gateway.ts#currentGuildMember` (inbound, returns a boolean) and by `src/surfaces/discord/client.ts#memberFor` (outbound, throws 404). Both force a REST fetch; the Gateway client does not request the Server Members intent.

## Files

| File                                  | What it is                                                                                                                                                                               |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/surfaces/discord/admin.ts`       | Connect, disconnect and status of a workspace's bot; syncs user mappings into principal links. Exports `createDiscordAdmin`, `DiscordLinkChange`.                                        |
| `src/surfaces/discord/client.ts`      | `GenericChatClient` on discord.js: destinations, threads, DMs, message splitting, error mapping. Exports `createDiscordClient`, `DISCORD_HOST`, `planDiscordMessage`.                    |
| `src/surfaces/discord/events.ts`      | Pure normalization of Discord snapshots into generic-chat events. Exports `normalizeDiscord*Event`, `discordEventId`, `discordReactionName`, `discordShouldHandleGuild`.                 |
| `src/surfaces/discord/gateway.ts`     | discord.js client options and the Gateway listeners. Exports `createDiscordGateway`, `discordGatewayClient`.                                                                             |
| `src/surfaces/discord/integration.ts` | Lease-held reconciler that logs bots in and out, plus tenant lookup and the DM permission check. Exports `createDiscordIntegration`.                                                     |
| `src/surfaces/discord/rest.ts`        | REST options and the installation check. Exports `discordRestOptions`, `verifyDiscordInstallation`.                                                                                      |
| `src/surfaces/discord/settings.ts`    | Settings schema, read, write and lock; mapping helpers. Exports `discordSettingsSchema`, `readDiscordSettings`, `writeDiscordSettings`, `discordPrincipal`, `DiscordConfigurationError`. |

## Tests

- Run with `npm test` (`package.json#run-pg-tests.mjs`); the runner gives each test file its own Postgres database (`scripts/run-pg-tests.mjs#QM_TEST_TEMPLATE_DATABASE`). No test reaches Discord.
- `test/discord-integration.test.ts` (two tenants in Postgres, mocked `REST.prototype.get`, fake Gateway clients): the token is stored only as a secret, one guild binds to one tenant, guild-channel turns are external and DM turns internal, a stalled login and close code 4014 are not retried in a loop, a mappings-only save does not restart the bot.
- `test/discord-privacy.test.ts` (a built app): a linked member's guild-channel turn runs in a guest scope without personal memory, keychain, connectors or session tools; the same person's DM is private.
- `test/discord-client.test.ts` (discord.js doubles): splitting at 2,000 characters and 10 files, threads only under their parent, DMs only to current guild members with the recheck on post and edit but not on typing or delete, 403 and 404 as final refusals.
- `test/discord-gateway-events.test.ts`: normalization to protocol-2 events, other guilds and unlinked DMs dropped, a delete waits for the same message's create, clicks are acknowledged before work.
- `test/discord-inbound.test.ts`: an id-only deletion tombstones the mirrored row in place; an unlinked member's mention gets a guest notice and starts no turn.
- `test/discord-rest.test.ts` (local HTTP/2 server): the setup check, the Gateway lookup and multipart file posts work through the global `fetch`.
- These tests assert on user-facing wording: the oversize-file notice, both button refusals, "already connected", "Message Content Intent", "Discord rejected the bot token", "could not verify the bot with Discord".

## Traps

- The branches for a missing secret store (`src/surfaces/discord/admin.ts#CONNECTOR_SECRET_KEY`, `src/surfaces/discord/integration.ts#!deps.secrets`) do not run in a built app: `buildApp` throws first when the key is missing (`src/wiring.ts#CONNECTOR_SECRET_KEY is required`). Only a direct `createDiscordIntegration` call without `secrets` reaches them.
- `connect` writes the settings and signals the reconciler before it syncs the mappings. A link refused at that point (a `discord:` principal already linked with another origin, or a `PrincipalLinkError`) fails the request with the bot already saved (`src/surfaces/discord/admin.ts#The bot was saved, but a user link was refused`).
- Saving mappings without a token keeps `gatewayError`, so a stopped bot stays stopped (`src/surfaces/discord/admin.ts#next = { ...prior, ...edit }`).
- A save reaches the running bots at once only in the lease holder. In another process `changed` only tries for the lease, so the holder picks the change up at its next reconcile, up to 60 s later (`src/surfaces/discord/integration.ts#resync`).
- `resolveTenant` is not a pure lookup: it disposes the live bot when the binding's tenant or version no longer matches (`src/surfaces/discord/integration.ts#resolveTenant`). Each call runs one `qm_discord_bindings` query; only concurrent calls for the same guild share it.
- For a message in a thread, the event's `chat.id` is the parent channel and `thread_id` is the thread's channel id (`src/surfaces/discord/gateway.ts#channelSnapshot`).
- `chat.members` is never the channel roster: it is the acting user and the bot, and only the bot for a guild-channel deletion (`src/surfaces/discord/events.ts#chatFor`).
- A deletion event carries the bot as `message.user` and a `created_at` computed from the message id (`src/surfaces/discord/events.ts#normalizeDiscordDeletionEvent`). A bulk delete resolves its place once, from the first message.
- Reaction and button events bypass the per-message queue that orders create, update and delete (`src/surfaces/discord/gateway.ts#orderedMessages`).
- `typing` sends only on `typing: true`; `false` is a no-op. With a `thread_id` that has no thread yet, it starts the thread (`src/surfaces/discord/client.ts#destination`).
- When a post is split, `post` returns the id of the last message only.
- For `update`, `delete`, `pin` and `react`, a `thread_id` equal to `message_id` targets `chat_id`, where a thread's starter message lives (`src/surfaces/discord/client.ts#messageChannel`).
