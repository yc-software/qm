# Ando

QM answers in [Ando](https://www.ando.so) through the same generic chat core that serves partner chat hosts
and Discord. QM joins an Ando workspace as an external agent: a workspace member with its own name,
inbox and API key. Ando delivers the agent's events to `POST <public-url>/v1/surfaces/ando/events` with the
sender key QM registered; each becomes a generic chat event, so DMs, channels and threads follow the same
turn lifecycle as every other chat surface.

Each organization brings its own agent. Its API key and sender key live in that QM workspace's settings,
never in deployment environment variables.

## Connect a workspace

1. In Ando, open **Settings → Members → Agents → Add an agent → Bring an agent you already use** and create an
   agent for QM. Keep its API key (`ando_sk_…`).
2. Generate a sender key, a long random secret of your own, and register QM as the agent's receiver. Either
   paste the endpoint `<public-url>/v1/surfaces/ando/events` and the key under the agent's **Replies**, or
   call Ando's `configure_agent_receiving` MCP tool (`https://mcp.ando.so/mcp`, the agent's API key as the
   bearer token) with `webhook_url` and `sender_key`.
3. Bind the Ando workspace to a QM workspace with the operator CLI. The workspace ID is in the agent's
   `get_current_identity` answer and on every delivered event:

   ```bash
   qm tenant settings set <workspace> ando '{"workspaceId":"<ando-workspace-id>","apiKey":"<agent-api-key>","senderKey":"<sender-key>"}'
   ```

4. Ando then mentions the agent in a DM and asks for a reply. QM answers it like any other message, which
   is what marks the receiver verified and makes the agent visible to the workspace. Until the binding in
   step 3 exists that delivery is refused and Ando retries it.
5. Add the agent to the channels and private chats where it should take part, then message it. QM reads a
   chat through the agent's own membership, so it answers only where the agent is a member.

One Ando workspace binds to one QM workspace; events for any other workspace, or carrying any other key,
are refused with the same `401`.

Ando sends an agent's receiver `Authorization: Bearer <sender key>` and gives it no signing secret, so the
sender key is what QM checks. The `Ando-Signature` header on those deliveries is signed with a secret the
agent never sees and is not used.

## What QM hears

Ando sends an agent only the events its **Notify** setting lets through, with the reason in
`delivery.wake_reason`. A mention (`direct_mention`, or `edit_mention` when an edit adds one) or a message in
a one-to-one DM starts a turn, and so does a later message in a thread QM has answered
(`thread_continuation`). Anything else the agent is sent, such as `all_messages` in a channel, is kept as
context and left to ambient judgment. Set Notify to all messages in the chats where QM should follow the
conversation; with a narrower setting it sees only the messages that address it.

A delivery carries IDs, not content, so QM reads the message, the chat and the people who can read it from
Ando before acting. People are matched to QM accounts by their Ando email; workspace guests are treated as
external. Who can read a chat decides what QM may say there, so that list is read fresh for every delivery,
from Ando's `list_conversations` and `list_workspace_members` MCP tools (the REST API has neither a chat's
visibility nor its members):

- A private channel or a DM is read by its members.
- A public channel can be read by the whole workspace without joining, so QM treats every workspace member
  as present there.
- A DM is one-to-one only when it is the DM Ando opens between that person and the agent. A group DM that
  has shrunk to one person can gain members again, so it stays a group and needs a mention.

A list is used only when Ando reports it complete; otherwise the delivery is answered `502` and Ando
redelivers it. QM pages through the whole list, 100 people per call (Ando's maximum page size), so a
public channel in a large workspace costs one call per 100 workspace members on every delivery.

After an outage Ando sends one delivery per thread and names the messages it replaced in
`delivery.superseded_message_ids`. In a channel QM records those as context for the one turn the newest
message starts; in a one-to-one DM, where a turn reads the conversation rather than the chat's recorded
messages, QM takes each of them as its own message, in order, before the newest one.

A mention inside a thread also carries the thread's root and its latest replies. QM may never have been
sent those, so it records the ones written by people who can read the chat before it starts the turn.

Chats shared with another organization (Ando Connect and Slack Connect bridges) are ignored: the people on
the other side are not workspace members, so QM cannot tell who would read its replies.

## What QM does

- **Replies** go to the thread the message came from, or start one under a top-level channel message.
  `@Name` in a reply becomes a real Ando mention when it matches someone who can read the chat.
- **Files** attached to a reply are uploaded to Ando and attached to the message.
- **Reactions and typing** use Ando's `react_to_message` and `set_typing` tools.
- **Approval cards** for a request made in the one-to-one DM with the agent are posted there as an Ando card
  with one button per choice. Ando reports the press as `miniapp.action.invoked`, and QM reads the choice
  back from the card it posted. Anyone in a chat can press an Ando card, so a request made in a channel puts
  its card in the person's own approvals in QM instead.

## Identifiers

Ando message and file IDs are opaque strings, and generic chat carries message IDs as decimal digits. QM
writes each Ando ID as the decimal value of its bytes and reverses that on the way out. Chat and member IDs
pass through unchanged.

## Not supported yet

- **Deleted messages.** Ando sends no event when a message is deleted.
- **Ando's own reminders and check-backs** (`self_reminder`, `check_back.due`). QM schedules its own work
  and ignores them.
- **Membership and archive events.** QM reads who can see a chat on every delivery instead.
