# Agent swarms

A swarm coordinates ordinary QM sessions. The initiating session is its root;
workers have their own durable transcripts, runs, identity, and editable JSON
character/context. The existing authenticated session viewer lists worker sessions
with a `Swarm worker` title. Worker transcripts remain read-only for ordinary messages in the web UI, but the requesting human can approve or decline pending approvals there. Discovery returns their session IDs and portal-relative
`sessionUrl` links. Session activity and results use the normal viewer and run APIs.

## Deployment

Sandbox resources are always on. Configure a sandbox backend with its required
credentials and deployment-specific settings. Workers use the provider of the scope's selected computer, or the deployment default when none is selected. An initial
`backend` override chooses another configured provider that supports creation and
retirement. That choice is stored once; later default changes never move workers
to another provider, and the selected computer's files are never copied.

Swarms are available to every internal person; swarm routes refuse external callers
and members. `SWARMS_ENABLED=false` is the deployment kill switch.

The `swarms` durable-map table has its own registered migration,
`durable-map/swarms/0001`. Apply registered migrations through the normal QM deploy
path before starting workers. Memory stores implement the same contract for tests;
they are not a production durability substitute. Swarms are unavailable with
mixed memory/Postgres stores so execution leases and writes share one authority.

Each swarm board and worker computer records its swarm's id (`swarmId`), which is how
a Slack bot's turn is kept off a person's swarm computers. Releases from before that
field leave it unset; `durable-map/swarms/0040-stamp-computers` stamps the computers of
existing swarms once at startup. Drain an older release's cores and workers before
upgrading from it, because a computer the older release provisions after that migration
stays unmarked. A computer a person's swarm takes as its forum counts as used by a person;
`durable-map/swarms/0041-mark-forums-person-used` marks the forums of existing
swarms the same way once at startup and needs the same drain first.

## Agent API

These routes appear in `/v1/apis` and work from every agent turn that can use QM's
self-API. Use the existing `x-agent-capability: $AGENT_API_TOKEN` header. Swarm
operations require a token bound to the current session and a real durable run.
An agent using a token minted during a human turn is still an **agent**, not a
human author. Request bodies cannot set identity, authorization, or provenance.

### Spawn one or a pool

`POST /v1/swarm`:

```json
{
  "action": "spawn",
  "requestId": "initial-pool",
  "count": 3,
  "contexts": [
    { "group": "implementation", "role": "planner" },
    { "group": "implementation", "role": "worker" },
    { "group": "implementation", "role": "reviewer" }
  ],
  "text": "Coordinate a small implementation. Report findings through swarm messages."
}
```

Any spawn — initial or later, by the root or by a worker — may choose the
model for the workers it creates with optional `model`, `effort` (a thinking
level) and `fastMode`, e.g.
`{"action":"spawn","requestId":"r1","count":8,"model":"gpt-6.1-sol","effort":"medium","fastMode":false,"text":"..."}`.
The choice is stored on each new member (visible in inspect), applies to every
turn that worker takes, and is inherited by workers it spawns unless they choose
again. Workers do not copy the root's runtime: fields nobody chose resolve like any
subagent turn, from the org subagent default and then the owner's default. An
unavailable model fails closed at dispatch.

Optional `settings` overrides the defaults below at initial spawn. The backend
can configure defaults with `SWARM_DEFAULTS`, a JSON object such as
`{"agents":16,"turnMs":900000}`. Values must be positive safe integers within the
safety bounds; unknown settings are rejected. Resolved settings and the chosen `backend` are stored once. Identical
initial requests can be retried. Later spawns by the root session may pass
`settings` again to change any setting except `turnMs` (for example, to raise
`agents`); workers inherit the settings and cannot reconfigure the swarm. The
backend cannot change after creation.

Omit `count` to spawn one; `contexts` also determines the count when provided. A
single `context` supplies the same initial JSON to every worker. Context may be any
JSON value, not just a role object. `contexts` must match the requested count.
The root is enrolled on the first spawn; workers can recursively call the same API.

The response is `202` with reserved members. A durable outbox provisions their
computers, creates sessions, adds the original participants, and queues initial
turns. Discovery shows `reserved`, `ready`, or `failed` and any provisioning error.
Restarts resume the same reservations rather than allocating another computer.
Provisioning gets three attempts. Terminal failures retire owned computers and
remove empty sessions; unresolved cleanup remains recorded and retried. Failed
reservations still consume the finite lifetime agent budget, preventing unlimited
provider creation/retry loops.

Each worker gets a dedicated **blank** computer owned by the parent's
authorization scope. No parent files are copied. Data access, keychain policy,
memory resolution, and approval grants continue through QM's existing scope and
identity rules; a worker turn carries no person's authority of its own. Session
grants belong only to the session that received them, not its workers. A computer's backing storage key
is not an authorization principal. Existing provider persistence behavior is
unchanged; swarms add no filesystem snapshots, immutable copies, or restores.

Every swarm gets one shared board computer in the swarm scope, created with the
first worker. `inspect` returns it as `board.sandboxId`, and every worker carries
it as `forumSandboxId`; the root session and all workers reach it with
`execute`'s `sandbox_id`. Board creation is part of each worker's provisioning and
fails that worker like any other provisioning failure. The board outlives worker
cleanup so its files remain available to the root. To use an existing computer instead,
supply `forumSandboxId` naming an authorized sandbox in the same scope; no board is
then created. Only a swarm a person starts can take one: a swarm a Slack bot starts
never takes a forum, whether the bot names one or a person spawning into that swarm
does, so it always uses its own board. Every worker still gets its own blank private
computer.
The forum ID appears in peer metadata and the worker prompt; select it explicitly
with `execute`'s `sandbox_id` for commands that should use the shared computer.
This is not a new filesystem synchronization feature. Workers using a forum share
that disk and must coordinate concurrent writes themselves. Failed worker creation
never retires the existing forum.

### Identity, peers, and character

`GET /v1/swarm` returns `id`, `self`, `peers`, `backend`, `settings`, and `expiresAt` when a work window is set. Peer
records keep trusted IDs, ancestry, session links, storage selection, and lifecycle
state separate from arbitrary `context` data. Only this swarm is listed, not every
session with the same owner, and never all private sessions in the organization.

`POST /v1/swarm` with `{"action":"context","context":{"role":"reviewer"}}`
replaces the caller's own context. There is no update-other-peer operation. The
character is supplied to the agent as untrusted metadata on subsequent turns.
Setting fields such as `id`, `scopeId`, or `depth` in context changes no authority.

### Messages and audience selection

`POST /v1/swarm`:

```json
{
  "action": "send",
  "requestId": "review-request",
  "audience": ["member-id"],
  "text": "Please check the proposed change and reply with your findings."
}
```

The response includes a durable message `id` and monotonic per-swarm `seq`.
`audience` is either a list of recipient IDs or the string `"all"`. IDs are
validated against eligible, ready peers. Duplicates collapse into one recipient;
reordering IDs does not change a retry. `"all"` includes every eligible member,
including the sender. An empty list records a shared message without waking anyone.

Messages record intended recipients, author kind, authenticated actor, sender
agent identity (`senderId`), ordinary QM session (`senderSessionId`), and optional
`replyTo`. Other authorized swarm members can read
them even if they were not in the intended audience. Root and worker participant
rosters must remain the original roster; changes fail closed. Current scope and
identity authorization is rechecked before access and execution.

Workers in a swarm a person started run as that person, so only that person's own
turns, and the swarm's own workers, may `send` or `spawn` into it, goals included.
Another participant's turn in the same session can still inspect and read the swarm
but cannot hand its workers work. The swarm record is shared by every core that serves
it, including older cores still running during a blue-green deploy, so the rule also holds
where workers take work: delivery and run binding refuse any message another person wrote
into such a swarm, and workers' mailboxes and reads skip it. The root still reads every
message. A swarm a Slack bot started keeps its own rules, described below.

Notification state is persisted as `pending`, `mailbox`, `queued` with a durable
`runId`, `handed`, or `failed`. In a swarm a bot started, once anyone else has posted or a person's turn has worked on its computers,
a notification for the root or for a worker the bot may no longer direct is stored as
`mailbox` instead of waking it, so no bot turn runs for it; a person's next turn in the
root reads it. A queued notification means the run was accepted, not that the agent has
finished. Idle recipients wake through the normal durable worker queue. Active
recipients receive queued turns, not forged human steer signals.
Notification enqueue uses a stable deduplication key so a crash between enqueue
and acknowledgment does not enqueue another run. Agent-only turns have no Slack
delivery target, and the delivery layer also refuses swarm result delivery.

By default a message wakes its recipients. With `wake:false` each recipient
gets a `mailbox` notification instead: no turn runs,
and the message is handed to the recipient at the start of its next turn, whatever
starts it, or to a running goal turn like a queued message. They count as delivered
once the turn's opening entry that carries them is saved, even if that turn later
stops or fails, because they are already in its transcript. Wake when the recipient
must act or answer; use `wake:false` for status, findings, and acks it can act on
later. An idle recipient sees a `wake:false` message only when something else wakes it.
Turns outside swarm delivery see their mailbox only while the swarm's
participant rosters are unchanged. Sending to oneself does not wake oneself unless
the message carries a goal. When
`notifications` is set, every woken recipient consumes that budget; `wake:false`
messages do not.

### Worker goals

A worker turn normally ends when the worker replies, and the worker then waits
for its next message. To keep a worker working, any member can attach a goal to
`spawn` or `send`, including a goal sent to itself:

```json
{
  "action": "send",
  "requestId": "lane-goal",
  "audience": ["member-id"],
  "text": "Work through every archive for your lane.",
  "goal": { "objective": "Exhaust the lane's archives", "floor": { "minMs": 3600000 }, "token_cap": 2000000 }
}
```

The goal is installed as the worker session's goal when that turn starts, and the
turn runs under the normal goal loop: the worker is prompted to continue until the
goal's governor approves completion or pauses it, or an optional `token_cap` is
spent. While a worker's goal is open, every turn it runs is a goal turn, whatever
woke it: swarm messages reach it mid-turn, it can wait on them, and it runs without
the swarm `turnMs` deadline; when `turnMs` is set, other turns keep it. `floor` and `token_cap` take the same keys as the goal tool, and
neither is required. Goals go to workers, not the root session (a goal sent to
`all` skips the root and the sender), and a goal cannot be sent with `wake:false`. The worker treats the agent that sent the goal as the user for it and
messages that agent when it needs a decision. When a goal is complete, the worker
decides what comes next: a new goal for itself, a message to whoever must act, or
other work. Each goal message
installs a fresh goal once (a retried delivery does not reinstall it), so sending
a goal again replaces a paused or finished one and starts a new token budget.

While a goal turn runs, messages sent to that worker do not wait for the turn to
end. The turn checks for the worker's queued messages after each tool call (at
most every few seconds) and each time the worker ends a reply, including the reply
that would end the turn. It screens them like a mid-turn message and hands them
over in order, on the tool result or with the next prompt. When the turn returns
without being stopped or cancelled, it marks them handed in the swarm and
withdraws their queued turns, so they never run again; if the turn fails or is
stopped first they stay queued and run as their own turns. A goal in one of them replaces the running goal at once,
so any member can redirect a busy worker; its work floor counts from when the
message was sent. A message the screen blocks stays queued, with every message
after it, and runs as its own turn later; a blocked mailbox message reaches the
next turn only as a notice that it was withheld.

A worker blocked on another agent can call goal action update `"wait"` with a note
naming what it waits for. The goal's clock stops and the call returns with the
next message that reaches the worker, resuming the goal, or after 30 minutes so the
worker can reassess.

### Ask, read, and tail

`GET /v1/swarm?read=1&after=0&waitMs=0` returns at most 32 messages. Advance `after`
to the last `seq` to tail without rereading prior pages. `waitMs` may be at most
the stored `settings.waitMs` (10,000 by default); a timeout returns an empty
`messages` array, not a fabricated response.

To ask, send a message, keep its `id`, then read with `replyTo=<id>&waitMs=10000`.
The responding agent sends with `replyTo` set to that ID. Replies can use
`wake:false` when the requester is already waiting. Replies an agent receives through a read with `replyTo` count as handed to it, so its next turn does not see them again; other reads leave its mailbox as it was. Waiting does not hold a
swarm transaction, provision lock, or other agent's run lease. It does not promise
an answer: an active recipient may finish its current turn first, and mutually
waiting agents time out rather than holding each other indefinitely. Prefer
asynchronous work over nested waits when the worker pool is saturated.

`requestId` is required for spawn and send, at most 128 bytes. Retry the **same
payload and requestId** to get the original reservation/message. Reusing a key
with different content fails. Context updates are simple replacements.

## Human API

Human callers use `GET` and `POST /v1/sessions/:id/swarm` (the web app's
`/api/sessions/:id/swarm`) as the signed-in person. The caller must already be
allowed to view that session and belong to the swarm scope. People can inspect the
swarm and send `control` actions; `spawn`, `send`, `context` and message reads are
agent-only. Request actor and provenance selector fields are rejected rather than
ignored. Human-origin actions are separately recorded; their asynchronous
notifications run as queued agent turns.

Agent operations require credentials bound to the exact session, run attempt, and
unexpired execution lease. Swarm writes recheck that lease inside their database
transaction; credentials from replaced attempts cannot authorize new work. Completed, failed, queued, and expired runs cannot authorize agent swarm
operations. A Slack bot's turn cannot direct a person's swarm: `inspect`, `spawn`,
`send`, `context`, `control` and message reads refuse it unless a bot's turn started
the swarm. Once anyone other than that bot has posted a swarm message, or a person's turn has worked on one of the swarm's computers, the bot's root
turn and every worker it started lose that access too. Only the bot's own turns
can add workers to a swarm a bot started: a person's turn that tries is refused, so
every worker in a bot-started swarm is the bot's work and runs as the bot. A swarm counts as bot-started when the turn that starts it does a bot's work, and forks of its workers are bot work too. The same rule covers the board and worker computers a
swarm creates: a bot's turn that may not direct the swarm cannot list them, reach them with
`sandbox_id`, make one the conversation's default, use one a person made the default, or
run on its own worker computer. The check runs each time the turn uses a computer, so a
turn that is already running loses that access as soon as someone else posts or a person's turn works on one of those computers. Background
jobs on those computers are covered too: the bot's `background` list leaves them out, it
cannot watch them, and a watch it armed while it could stops reading the job's output.
When the bot loses that access, its turns still running in the swarm's threads or on the swarm's computers are told to stop, and the process reaper sweeps right away: it stops the bot's background jobs on the swarm's board and worker computers and marks them reaped, by the rule in [Sandbox resources](sandbox-resources.md) that stops a bot's jobs on any computer it may no longer use. The reaper is the only thing that stops them, and one sweep runs at a time across instances, so a job a running sweep missed waits for the next periodic sweep.
A computer supplied as `forumSandboxId` stays an ordinary computer of its scope, which is
why a swarm a bot starts never takes one, from the bot or from a person: every computer in
a swarm a bot starts belongs to the swarm. A person's own swarm can still take one, and
taking it counts as a person using that computer, so from then on a Slack bot's turn can
no longer use it, even when the bot made it.
Worker sessions never inherit the root session's command or security-screen
approval grants; a worker must obtain its own approval. Auto screening receives host-verified swarm delegation provenance, so routine delegated tasks and in-swarm reporting are distinguished from external instructions. Delegation does not authorize credential disclosure, permission changes, or overriding higher-priority instructions; those remain screened. Frozen swarm roster checks
apply to swarm notifications, not ordinary human follow-ups in the root session.

Each outbox sweep selects at most 16 pending swarms and reconciles resources for at
most four concurrently, advancing through pending pages so failed cleanup cannot
monopolize the batch. Notification delivery uses a separate four-slot pool and
per-swarm lock, so ready recipients can receive work even when all resource slots
are occupied. Each phase has a 30-second reconciliation deadline and each provisioning
attempt has a 10-second deadline. A timed-out worker fails without receiving work;
its private-resource cleanup remains durable and retries on later sweeps, including
after a late provider completion. The explicitly shared forum is never retired by
worker cleanup. Unsettled operations retain their execution slot and swarm lock
until their side effects finish; timeout never permits overlapping cleanup or
unbounded provider calls. A later process can retire stale provisioning after the
original process releases its locks or exits. Providers that never settle leave
cleanup pending rather than being treated as successfully cleaned up; four stuck
resource operations exhaust only this instance's resource capacity until a slot is
released. Pending selection remains single-flight until its underlying database
query settles, even when a sweep reports a selection timeout.

### Worker controls

`POST` with `{action:"control",memberId,state}` sets a worker to `paused`,
`active`, or `stopped`. Humans in the swarm may control any worker; an agent may
control only itself or its descendants. The root session cannot be controlled.
Controls apply to descendants too. Pausing holds new notifications as pending
until the worker is resumed and returns queued runs that never started to pending;
retries and runs already started still run, and their goal turn is held. A goal
turn the swarm dispatched ends at the worker's next tool result or reply instead
of drawing keep-going prompts, and a goal wait returns; the goal stays open.
Resuming delivers the held notifications; a worker with none waits for its next
message. A person's own turn in the worker's thread is never held. Stopping is terminal:
pending notifications fail, unstarted queued runs are withdrawn, running turns are
aborted, and later turns in that worker session are refused. `inspect` reports each
peer's `control`. The web UI shows a Swarm strip on swarm sessions: a collapsed summary of
active, starting, paused, stopped, and failed workers; when expanded, workers
grouped under their parent (20 per group, with "show more"); per-worker Pause,
Resume, and Stop; and Pause all, Resume all, and Stop all (with a confirm), which
apply this action to the root's direct children so it cascades. The strip
refreshes every few seconds only while workers are active and the tab is visible.

## Defaults

| Setting                                          | Default          |
| ------------------------------------------------ | ---------------- |
| `agents` (root and failed reservations included) | 32               |
| `depth` below root                               | 4                |
| `contextBytes` / `textBytes`                     | 8,192 each       |
| `spawnRequests`                                  | unset (no limit) |
| `messages` including initial work                | unset (no limit) |
| `notifications` including initial work           | unset (no limit) |
| `lifetimeMs` from first spawn                    | unset (no limit) |
| `turnMs` per notification                        | unset (no limit) |
| `waitMs` per read                                | 10,000           |

The root and at least one worker require `agents >= 2`. All other settings accept
any positive integer; `turnMs` is limited only by the 2,147,483,647 ms timer ceiling. Read requests can still use `waitMs:0`.
`spawnRequests`, `messages`, `notifications`, `lifetimeMs`, and `turnMs` are off unless a
spawn or `SWARM_DEFAULTS` sets them. When set, they are enforced as budgets that are
reserved atomically with the members and messages that consume them. A set `turnMs`
is enforced as the turn's wall clock, except for workers with an open goal; existing
organization-wide limits can shorten it. Without `turnMs` or the message budgets,
only those organization-wide limits bound how long a turn runs or what it spends. Internal reconciliation limits,
the 32-message read page, and bounded run retry counts are not swarm
configuration.

When `lifetimeMs` is set and the window passes, history remains readable, but new
work, notifications, and character changes are rejected until the root extends
`lifetimeMs` on a later spawn. Swarms without `lifetimeMs` never expire. Human-initiated
ordinary session turns remain ordinary QM actions.
Workers and their durable results remain visible; computers can be retired
through the existing sandbox inventory. There is no automatic
filesystem export on retirement: publish useful outputs through existing Files
or your version-control workflow first.

## Verification

Run the focused suites with `DATABASE_URL=<disposable Postgres> node scripts/run-pg-tests.mjs test/swarm*.test.ts`.
`test/swarm-orchestrator.test.ts` exercises the HTTP spawn/reply flow across an application
restart with real durable state. These tests use deterministic model and sandbox doubles; live provider and
model acceptance remains a separate deployment check. The agent-board UI is
intentionally deferred.

Operators can set `SWARMS_ENABLED=false` to disable the swarm service, API,
agent discovery, and background reconciliation. Existing swarm records and
computers are retained. Already queued swarm turns fail without model execution
and are not retried. The default is `true`. Restart core and workers after changing
this deployment setting.
