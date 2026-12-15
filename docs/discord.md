# Connect your Discord bot

Discord is optional. A QM workspace admin connects one Discord server to one dedicated Discord bot. No inbound public endpoint is required: QM listens through the Discord Gateway. Configure QM's existing `CONNECTOR_SECRET_KEY` before connecting. QM stores the bot token through its encrypted secret store (or Vault, where configured) and never returns it in the admin API.

1. In the [Discord Developer Portal](https://discord.com/developers/applications), create an application. In **Bot**, turn on **Message Content Intent** and save. QM does not need Presence Intent or Server Members Intent. Leave the Interactions Endpoint URL blank so button events come through the Gateway.
2. In **Installation**, enable **Guild Install**, then install with the `bot` scope. Give the bot **View Channels**, **Send Messages**, **Create Public Threads**, **Send Messages in Threads**, **Read Message History**, **Add Reactions**, and **Attach Files**. Add **Pin Messages** if you want the bot to pin messages. Do not give it Administrator. Use Discord channel permission overrides to limit where the bot can read or post.
3. In Discord **User Settings → Developer**, enable **Developer Mode**, then right-click the server and choose **Copy Server ID**. Right-click each teammate and choose **Copy User ID**. Only link identities you have verified: linking an account is equivalent to granting it that member's private QM access in bot DMs.
4. In QM, open **Admin → Organization → Discord**. Enter the server ID and the bot token, then link Discord user IDs to existing QM member emails. Each link is saved as a principal link from `discord:<user id>` to the member's email, so it also appears under the workspace's principal links, marked as created by the Discord settings; only links with that mark grant DM access, and disconnecting the bot removes them. The token stays write-only. You can update the roster without replacing the token; to rotate the token, save a new one in the same form.
5. DM the bot, or mention it in a channel where it has access. QM starts a native Discord thread for a channel mention. You can follow up in the same thread without mentioning it again. Server conversations are always treated as external; they do not carry a member's private workspace authority. Private approvals belong in authorized DMs.

To disconnect, use QM's **Disconnect** button. To remove the app from the server, also remove the bot in Discord. If a token was exposed, reset it in Discord before entering a replacement in QM.

## Differences from Slack

Discord uses native threads, typing indicators, Unicode reactions, attachments, and buttons. Discord does not provide a Slack-style user-scoped ephemeral message for an ordinary chat message; private notices go to DMs. QM can recall chat it has observed; this adapter does not implement server-wide search of historical Discord messages, Slack channel membership or Slack-specific UI and slash commands.

## Connection recovery

Discord's client library reconnects after transient Gateway failures. If Discord rejects the token or Gateway configuration, QM stops that bot and shows the reason on the admin page. Fix the indicated setting, then save the current or replacement bot token to resume. Editing linked users alone takes effect without reconnecting.

Before rolling back to a QM version without Discord support, disconnect the configured bots while the Discord-aware version is still running. Older builds reject tenant settings containing the Discord configuration key.
