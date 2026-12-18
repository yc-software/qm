# Slack surface (Socket Mode)

The Slack surface, run **in-process with the agent core**: core boots it when
Slack tokens are present in its env and hands it a direct client into core's
services. **Socket Mode** means no public URL, ingress, domain, or TLS — it opens
an outbound WebSocket to Slack, so you can run it from a laptop or any box with
internet.

```
Slack  ⇄ (WebSocket)  slack surface (in core)  ── direct calls ──▶  core services (Pi)
```

## 1. Create the Slack app (one paste)

1. Go to <https://api.slack.com/apps> → **Create New App** → **From a manifest**.
2. Pick your workspace, paste [`manifest.json`](./manifest.json), create.
3. **Install to Workspace** (OAuth & Permissions → Install). Copy the
   **Bot User OAuth Token** → `xoxb-…` → `SLACK_BOT_TOKEN`.
4. **Basic Information → App-Level Tokens → Generate Token and Scopes**: add the
   `connections:write` scope, generate. Copy `xapp-…` → `SLACK_APP_TOKEN`.

(Socket Mode is already enabled by the manifest. No request URLs to configure.)

### Slack Agents (top-bar pin)

The manifest enables Slack's [Agents & AI Apps](https://docs.slack.dev/ai/developing-agents)
feature (`agent_view`) so users can pin the app to the Slack top bar and open it anywhere.
Conversations in the resulting split pane are ordinary DM thread messages and flow through
the normal DM machinery unchanged. Thread titles, context passing and suggested prompts
are not implemented.

Two caveats:

- **Paid plan required.** Slack only serves the AI-apps experience on paid plans (the
  Developer Program sandbox also works).
- **Existing installs must update the manifest and reinstall** to pick up the
  `assistant:write` scope and the `assistant_thread_started` and
  `assistant_thread_context_changed` events (Slack requires both to enable the feature;
  the plugin acknowledges them as no-ops). Installs that don't update keep working
  exactly as before.

### Activity cards

Slack threads show a live activity card while QM works. The Slack app must support
[`task_card`](https://docs.slack.dev/reference/block-kit/blocks/task-card-block) blocks and
have `chat:write`.

One flat task card shows what QM is doing and is updated in place. It appears once QM has
been working for fifteen seconds without posting anything. When QM has already posted in the
thread during the turn, the card is added to the bottom of its latest message and removed
again when QM posts something new or the work ends; otherwise it is posted on its own under
the conversation's persona and deleted at the same points.
The card's title is **Still working:**
followed by the current step's tool `purpose`; while subagents do the work, a subagent's latest
step is used instead. Background jobs and watches show their own purpose. The card's details
line is an "Open in QM" link to the exact web conversation with normal authorization,
followed by the elapsed time after the first minute ("Open in QM · 2m"); without a
configured web URL, it is the state in plain text (for example "Working on it · 2m").
Quiet ambient turns, unthreaded DMs and work that ends within fifteen seconds of QM's last
message do not create cards. Cards are visible to everyone in their thread; cards standing alone, and
edits that only add, change or remove a card, are excluded from conversation history.

Waiting cards survive turns and restarts. Only this conversation's registered background
jobs and enabled, unexpired process monitors count, not recurring crons or agent prose.
Unwatched exits become visible when checked, reconciled during sandbox setup, or expired.
Commands and monitor instructions are never rendered.

A five-second sweep refreshes activity and retries transient failures; a sweep that would
render the same card writes nothing. Durable receipts and per-thread leases preserve card
identity across workers; expired run leases are shown as waiting, not working. Slack has no
conditional writes: late updates are repaired, and an ambiguous initial post can duplicate
if Slack does not deduplicate `client_msg_id`. An outage can leave a stale card until
recovery. Status calls have a separate five-second timeout and never delay reply delivery.

Once no activity remains and the thread has no reply waiting in the delivery outbox, the
card is deleted and no longer tracked. Later work creates a fresh card. Native session status
and Stop events are not used.

> **Running locally alongside another developer? Each dev needs their OWN app.**
> See [Local dev with multiple developers](#local-dev-with-multiple-developers)
> below — set the manifest `name`/`display_name` to `agent-<yourname>` before
> creating, so you don't share a bot identity.

## 2. Run

One process — core boots the Slack surface itself when the tokens are in its env:

```bash
cd ~/Programming/qm
nvm use
ORG_ID=acme ANTHROPIC_API_KEY=… \
SLACK_BOT_TOKEN=xoxb-… SLACK_APP_TOKEN=xapp-… \
npm start
```

(`OPENAI_API_KEY` or `OPENROUTER_API_KEY` works in place of `ANTHROPIC_API_KEY`; the base
model follows whichever provider you configure.)

(Or put the tokens in the repo-root `.env` — `npm start` loads it via
`node --env-file-if-exists`.) It logs `connected as @agent …` when live; without
the tokens, core simply runs without Slack.

## 3. Use it

- **DM the bot** anything → it replies in the DM (one continuous session per DM). While it's
  working on your reply you'll see a **⚙ Working…** status message; once the agent starts
  producing text, the reply streams in place by editing that same message — so the wait is
  never blank and there's never a duplicate post.
- **@mention it in a channel** → it replies in a thread (one session per thread). After
  a real Slack mention in that thread, **just keep talking in the thread — no need to
  re-@mention.** The bot then _listens_
  to every reply and decides whether to chime in **like a thoughtful coworker** (a "turn
  detection" step in the core): it answers a question or a request aimed at it, but stays out
  of a back-and-forth between other people. When it decides to stay quiet it posts nothing at
  all (no spinner, no "I'll stay out of it"). An explicit @mention always gets a reply, and a
  _new_ top-level message still needs an @mention to start a fresh thread.
- **Share a file** with it (DM or @mention with an attachment) → it downloads the file
  and the agent can read/process it; **ask it to send a file** and it uploads the produced
  file back into the thread. Bytes travel **out-of-band**: the plugin streams them to the
  core's blob endpoint (`POST /v1/blobs`) and the turn carries only a lightweight `blobId`,
  so files up to **~1 GB** (Slack's own per-file limit), up to 10 per message, ride the same
  path — no more squeezing base64 into the 1 MB turn body. Outbound files are fetched back
  from the core (`GET /v1/blobs/:id`) and uploaded via `files.uploadV2`. **Only Slack-hosted
  files are ingested** — externally-hosted ("remote") files are refused, since fetching an
  off-Slack URL from the plugin host would be an SSRF / token-leak vector.
- **Replies render natively.** The agent emits standard Markdown; the plugin translates it
  to Slack "mrkdwn" before posting (`toSlackMrkdwn` in [`lib.ts`](./lib.ts)) so `**bold**`,
  `[links](url)`, `# headers`, and `- bullets` show as Slack styling instead of raw markup.
- **The agent can react with emoji — a Slack-only feature with two paths.**
  For explicit reaction requests inside a normal assistant turn, the plugin teaches the agent the
  reply convention via a surface instruction in the turn's `gatewayContext` (`REACTION_INSTRUCTION`):
  include a directive like `[[react: eyes white_check_mark]]` anywhere in the reply. The reply can be
  **just the directive with no other text** — the agent then reacts silently, the way a human drops a 👍
  without typing anything (no "(no response)" placeholder, and the streamed status is torn down
  cleanly rather than flashing an empty bubble). The plugin parses the directive out of the reply
  (`extractReactions` in [`lib.ts`](./lib.ts)), removes it from the text, and applies the emoji
  with `reactions.add` to the message that triggered the turn — or, when the directive carries an
  `@ <id>` target (`[[react: tada @ ~abc123]]`), to that _specific_ earlier message instead. So the
  agent can resolve a phrase like "react to Alice's last message," each channel turn
  reconstructs the conversation as structured roled turns (`renderConversationView`, fed by a
  best-effort `conversations.history`/`replies` fetch that reuses the `channels:history` /
  `groups:history` scopes); every reaction-eligible message carries a **short, stable id** in
  brackets like `[~abc123]` — the message's Slack `ts` packed into base36 (`encodeTs`), written
  **once** on that message's turn. The agent copies that `~id` into the directive and the plugin
  **decodes it straight back to the `ts`** (`decodeTs` — no lookup map), validated against the set of
  message ts it actually showed this turn so a stale/forged id is dropped rather than reacting to the
  wrong message. The id is short (~10 chars vs a 17-char raw timestamp) and STABLE (it always points
  at the same message, so persisting it never drifts,
  unlike the old positional `[N]` handle). A raw `@ <ts>` still works for back-compat. In-thread
  replies are tagged `(reply)` so the agent sees thread structure, and the parent of any listed reply
  is pulled in alongside it (`recentWindow`/`arrangeForDisplay`).
  The **bot token never leaves the plugin**. Names are normalized against the
  **complete Slack emoji set** — `:eyes:`, `eyes`, or a literal char all work, including the ~1900
  standard emoji, ZWJ sequences (`🧑‍💻` → `technologist`), the `❤️`/`❤` variation-selector forms,
  and skin tones (`👍🏽` → `+1::skin-tone-4`). That table (`src/emoji-map.ts`) is built at module load
  from the [`emoji-datasource`](https://www.npmjs.com/package/emoji-datasource) package
  (iamcal/emoji-data, the dataset Slack itself uses) — bump the dependency to refresh it. Names are
  deduped and capped; a per-emoji failure (or a missing
  scope) is logged, never breaking the reply. The directive is also stripped from streamed partials
  so it never flashes while the reply types out.
  Separately, unprompted channel-thread messages can be acknowledged before the assistant turn runs:
  Slack passes `gatewayContext.reactionGuidance`, the core detector may return `status: "react"` with
  emoji names, and the plugin applies those to the triggering message without posting a reply.
- **The agent also HEARS reactions — if someone reacts to a message, it can see it.** With the
  `reactions:read` scope and the `reaction_added` / `reaction_removed` events, a reaction the bot has
  a **stake** in is surfaced to the agent: a reaction on its **own** message, a reaction in a **DM**
  with it, or one on a **thread root it's following** (`shouldSurfaceReaction` in
  [`lib.ts`](./lib.ts)). Everything else — a stray reaction in a channel it merely sits in —
  is ignored, so a busy channel never floods the agent. A relevant reaction is delivered as an
  **unprompted turn** (exactly like a thread-follow message): the core runs **turn detection**, so a
  passing 👍 stays silent while a ✅ on the bot's "shall I deploy?" gets acted on. The reacted message
  is read once via `reactions.get` so the agent sees its text **and its full current emoji set** —
  e.g. _"Alice reacted with :white_check_mark: on your message: …(it now has :white_check_mark: :eyes:)"_
  (`buildReactionTurnText`). The bot's own reactions never loop back, and the same emoji the agent can
  read on recent messages are appended to the reaction-targeting list (`buildRecentMessages`), so it
  can read the slackmojis there too. The reactor is classified and the channel audience is computed
  exactly as for a message — so a reaction in a Slack-Connect / guest-containing context never makes
  the bot respond — and that full audience is resolved (stake → dedup → coalesce → membership) **before**
  any message content is read, so a non-internal channel's content is never fetched. A burst of reactions on
  one message is **collapsed** to a single turn while one is in flight (`reactionsInFlight` guard), so an
  emoji-pile can't wake the agent once per emoji. _(Bounded by design: a reaction on someone else's non-root reply
  inside a followed thread isn't surfaced — the message thread-follow path owns that conversation.)_
- **Commands matching a configured approval rule ask for approval in Slack.** No command-policy
  rules ship by default. Every approval card has the same shape: **the agent asks, QM shows
  the facts.** The first line is the request in the agent's own words, as plain text that
  cannot carry Slack formatting, links or mentions. Under it one small line holds what QM
  itself knows about the request, which the agent cannot word, and then up to four buttons:
  **Allow**, **Always allow**, **Decline** and **Review details**. There is no heading, no
  argument list and no confirm dialog.
  For a command that hits an administrator-configured `require_approval` rule, the request is
  the purpose the agent gave the command (else core's one-line summary of it), and the small
  line is core's summary when both exist, the first line of the command and why it was flagged. A command the card cannot show whole gets **Review details**.
  For a tool call that asks for approval, the request is the `purpose` the agent wrote on the
  call: one sentence asking for what it wants to do. Core refuses a call that needs approval
  and has no `purpose`, so the agent asks again with one; `mcp_call` takes `purpose` beside
  `args`. The small line names the tool as core knows it: what a standing grant for it would
  cover (`Server / tool`), else the tool's identifier. The arguments stay behind **Review
  details**, read from the structured call core stores with the approval, not from the
  approval's command text, which core cuts at 500 characters. A held message or a quarantined
  tool output the security screen flagged shows the screen's own question and why it was
  flagged.
  **Allow** covers only what the card shows. **Always allow** appears only when core offers a
  standing grant for every call on the card and they all name the same grant, and it grants
  on the click. For a tool call the small line already names what the grant covers; for any
  other card, and whenever core sent a caution with the grant, one more small line above the
  buttons says what **Always allow** covers and carries the caution. Each grant covers the
  matched rule, not only the exact command text; deny rules still cannot be bypassed. This
  works whether the turn _paused_ awaiting approval (`pending_approval`) or _finished with a
  reply but skipped_ the gated command (collect-mode `ok` + `pendingApprovals`, what the real
  agent does) — in the latter case the card is posted alongside the reply.
  **Calls core holds together arrive as one card.** When core reports a batch for an approval
  (independent calls to the same tool held in one turn), Slack posts a single card for all of
  them: the request once when the calls share it (one line per distinct request when they do
  not), and the tool with how many calls, as `Server / tool × 12`. One click decides exactly the calls the card shows, in the order shown, in one turn with one reply; **Decline** runs none of them. Core files calls under one card wherever the card goes to a person (a turn in Slack, an automation fire, a card sent to someone's DM from a web session); a chat host still gets one card per call, and a tool that offers no standing grant never shares a card. The system prompt asks, once and only when a connector tool can ask for approval, for such calls to be sent together with one shared `purpose`.
  The buttons carry the card's request and a digest of the requests it shows. If core holds a
  different set when an **Allow** or **Always allow** click arrives (some were decided
  elsewhere), nothing is decided and the card is redrawn with what core holds now.
  **Review details** opens a Slack modal
  with every call: the tool, every argument in full, and each call's own request when they
  differ or the card had to cut it; for a command, the whole command and why it was flagged. The
  modal is read from core when it opens, shows only to the person who asked, and pages with
  **Previous** / **Next** when the calls do not fit one view. It opens with a placeholder first
  because Slack honours a click's trigger for three seconds; opening and paging need no scope
  beyond the interactivity the buttons already use. A long call is split across the modal's pages, each within Slack's limits for a view (100 blocks, 250 kB), so every call can be read whole and allowed in Slack.
  The card settles to one small line once core accepts the decision and stays that way: **✅ Allowed
  ·** the tool and how many calls, then the request when the calls share one; a command shows
  its request alone, or the command when it has neither purpose nor summary. A standing grant adds what it covers and a link to the Approvals
  section of web Settings, where it can be revoked. The agent's reply
  arrives as a new message. A card posted away from where the request was made (asked in a
  channel or group DM, by a subagent or an automation, or on another surface) carries one
  small line saying where it came from, linked to the Slack thread when there is one, else to
  the conversation on the web when chat web links are on, and plain words otherwise. The card
  is posted with link previews off. The line stays on the card through every redraw and under
  the decision. When core refuses the turn and still holds the
  approval, the buttons come back with the reason; when core reports the approval expired,
  the card reads no longer active. A card that is out of date (its calls changed since it was posted, or it offers a grant core no longer offers) is redrawn on an **Allow** or **Always allow** click with what core holds now, and the next click decides; **Decline** needs no match and declines whatever core still holds under the card. The credential card has the same buttons and receipt: **Allow** is one-time access, **Always allow** is ongoing access, and **Decline**; it asks in QM's own words and never shows the requester's purpose text.
- **Hand-offs are plain DMs.** When channel work needs another member's own logins, files or
  memory, the agent follows the `hand-off` skill: in Open conversations it uses the requester's own
  access; otherwise it sends that person a DM through `POST /v1/reach` with the full request, and
  says so only after reach confirms who it matched.
- In an **externally-shared (Slack Connect) channel**, or any channel/mpim whose audience
  includes a **guest or external member**, it stays silent in-channel and replies privately
  (ephemeral) — and uploads no file there — internal-only (spec §9). Group DMs (mpim) aren't
  handled yet (it says so out-of-band rather than mis-scoping them).

> **Re-install after upgrading to file sharing.** The `files:read` / `files:write` scopes
> were added to `manifest.json`; update the app's scopes (or re-create from the manifest)
> and **reinstall to the workspace** so Slack grants them, then restart the plugin.

> **Re-install after upgrading to emoji reactions.** The `reactions:write` scope was added to
> `manifest.json`. Update the app from the manifest and **reinstall to the workspace** so Slack
> grants it, then restart the plugin — otherwise the agent's reactions are silently dropped
> (logged as a missing-scope hint).

> **Re-install after upgrading to inbound reactions.** The `reactions:read` scope and the
> `reaction_added` / `reaction_removed` events were added to `manifest.json`. Update the app from
> the manifest and **reinstall to the workspace** (re-subscribing the events), then restart the
> plugin — otherwise the bot won't receive reactions others add, and `reactions.get` reads fail.

> **Re-install after upgrading to workspace emoji.** The `emoji:read` scope lets the
> acknowledgment picker include custom workspace emoji. Update the app from the manifest and
> **reinstall to the workspace**, then restart the plugin.

> **Re-install after upgrading to thread-follow.** The `channels:history` / `groups:history`
> scopes and the `message.channels` / `message.groups` events were added to `manifest.json`.
> Update the app from the manifest and **reinstall to the workspace** (and re-subscribe the
> events), then restart the plugin — otherwise the bot won't see non-mention thread replies.

> **Re-install after upgrading to approval buttons.** The manifest now enables Slack
> interactivity so Block Kit button clicks are delivered as Socket Mode `block_actions`
> payloads. No public request URL is needed, but the app must be updated from the manifest
> and reinstalled.

> **Re-install after upgrading to group-DM thread-follow.** The `message.mpim` event and the
> `mpim:write` / `mpim:history` scopes were added to `manifest.json`. Update the app from the
> manifest and **reinstall to the workspace** (re-subscribing the events), then restart the
> plugin — otherwise the bot won't see non-mention messages in **group DMs (mpims)**, so it only
> ever responds there when explicitly @-mentioned.

## Local dev with multiple developers

Slack **Socket Mode load-balances events across every client connected to the same
app**. If two developers both run this plugin against one shared app, Slack delivers
each incoming message to only _one_ of them (round-robin) — so you each lose ~half
your messages, and a message can land on a teammate whose core is down. More config
won't fix it; the collision is the shared _app identity_.

**Fix: one Slack app per developer.** Separate apps = separate bot identities, and
Slack delivers each app's events only to that app's own connection — zero contention.

Each developer, once:

1. **Create your own app** from [`manifest.json`](./manifest.json) (step 1 above),
   but first change the manifest's `name` to `Agent (yourname)` and `bot_user.display_name`
   to `agent-yourname`. Install it; grab your own `xoxb-…` + `xapp-…`.
2. Put your tokens in the repo-root `.env` (gitignored — see [`.env.example`](../../.env.example)).
   Pick a distinct core `PORT` per dev if you share a machine.
3. `npm start` at the repo root. In Slack, talk to **your** bot: `@agent-yourname` / DM it.

Nothing shared, nothing to coordinate. The repo's `manifest.json` is the template;
your per-dev name + tokens live only in your local app and your gitignored `.env`.

## How it maps to the core

| Slack                                                                                                            | Core                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app_mention` / `message.im`                                                                                     | `POST /v1/turns`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `message.channels` / `message.groups` in a thread where the bot has a stake (it posted or was really @mentioned) | `POST /v1/turns` with `origin: {kind: "ambient"}` (+ serialized conversation context) → core runs turn detection; `status: "silent"` ⇒ post nothing; `status: "react"` ⇒ add reactions and post nothing                                                                                                                                                                                                                                                                                                                                                                |
| `reaction_added` / `reaction_removed` on a message the bot has a stake in (DM / own message / followed root)     | `reactions.get` to read the message + its emoji → `POST /v1/turns` with `origin: {kind: "ambient"}` → core runs turn detection; `status: "silent"` ⇒ post nothing; `status: "react"` ⇒ add reactions and post nothing                                                                                                                                                                                                                                                                                                                                                  |
| user id + `users.info` (guest/restricted/other-team → guest)                                                     | `actor` + `isExternalGuest`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `conversations.info.is_ext_shared`                                                                               | audience contains a non-internal member → core refuses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| DM channel                                                                                                       | `threadRef` = `dm:<channel>` (one continuous session per DM — channel-scoped; the assistant `thread_ts` only routes the reply + native typing status, never session identity)                                                                                                                                                                                                                                                                                                                                                                                          |
| channel `thread_ts` (root)                                                                                       | `threadRef` = `ch:<channel>:<root>` (one session per thread)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `TurnResult.reply`                                                                                               | posted in-thread; unprompted `refused` (`security_quarantine` included) → silent, addressed `refused` → requester-only (ephemeral in channels) except addressed `security_quarantine` → fixed in-thread acknowledgement; `pending_approval` (or `ok` + `pendingApprovals`, collect-mode) → Block Kit approval buttons                                                                                                                                                                                                                                                  |
| Block Kit approval button (`block_actions`)                                                                      | `POST /v1/turns` with `approval` (`once` / `always` / deny; `also` names the card's other calls)                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Pending `/v1/surface-context` request (hanging long-poll, source-authed)                                         | The agent's mid-turn context pull: core resolved the target (current conversation via the capability's opaque destination, or a directory-resolved public channel) and parked the request; the plugin enforces visibility (public, bot-member, not externally shared — or the current conversation itself, even private), fetches history with `before` paging + `match` filtering, and POSTs the messages back (`buildContextWindow`). The default injected window is small (`MAX_RECENT_MESSAGES`, env `SLACK_RECENT_MESSAGES`); context beyond it is pull, not push |

## Notes / next

- The failed-turn admin link needs **no Slack config**: when a turn comes back `refused`
  with a real failure, the core supplies the admin transcript deep link (`TurnResult.adminUrl`,
  built from the session org's portal) and the plugin appends it as `Full error:`. Absent when
  there's nothing to link (boundary refusals, no portal configured).
- `CHAT_WEB_LINKS=false` keeps links to QM's web app out of Slack messages: the `Full error:`
  link above, the DM topic and channel header "More settings", the channel welcome link, reply
  footers and the status card's "Open in QM". Each message keeps its text. Links stay where the
  next step only happens on the web, such as approving a command too long for Slack, and links
  the agent writes itself, such as published apps, are unaffected. Links are on by default.
- Channel audience is enumerated per-member: `computeChannelAudience` (lib.ts) resolves
  the full member list (with a Slack-Connect / guest external marker, and an actor-only
  fallback when membership is unreadable) so the core's audience-floor is fine-grained.

## History page size

`SLACK_HISTORY_LIMIT` optionally sets the live history/replies page size and default
`read_thread` result count for workspace-owned apps (integer 1–200). Without it,
owned apps request 200-message pages and return up to 100 messages by default.
Shared-app installations use 15 for both defaults regardless of this setting.
An explicit tool count overrides the result count, but not the live page size.
Stored mirror reads keep their existing window.

## Mirror context

Conversation context, `/v1/surface-context` and default Slack tool reads come from stored Slack events. `channel_history_fills` records, per channel and per thread, which Slack history has been stored: a channel from its boundary (oldest stored message) to now, a thread from its parent to its boundary (newest stored reply); `complete` marks a channel stored back to its start or a thread stored to its last reply. A read inside a recorded range uses stored events only. Any other read pulls one page (the history page size) from Slack with the bot token: for a channel the page older than its boundary, for a thread the page after its boundary. The page is stored with its record update in one transaction and extends a record only when it adjoins it, so a long thread fills over successive reads, each reporting `hasMore` until the last reply is stored, and a failure loses no stored page. A failed or rate-limited pull records nothing further; reads wait out Slack's Retry-After before trying again and meanwhile return stored events with a note. The bot joining a channel pulls its newest page again and forgets that channel's thread records, since events were missed while it was away. Rooms that may not be stored (external or guest rooms without external participants enabled, and external-access installs) are read live every time. Stored context may still omit events missed during an outage, reactions, and attachment details; `live:true` reads Slack directly.

Slack mirror records preserve provider subtypes so stored context uses the same system-message filtering as live context. A missing stored subtype means legacy or unobserved metadata; an empty subtype means a verified ordinary message. Partial event updates preserve omitted subtype and thread metadata. History fallback shares event content normalization and prefers fresh Slack duplicates.
