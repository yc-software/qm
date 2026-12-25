# Sandbox resources and defaults

A sandbox is an independently recorded resource with an owning scope, provider, backing identity, and lifecycle state. Creating a sandbox provisions a blank machine without copying files or changing a default. Setting a default changes routing only. Background jobs retain the target on which they started.

Sandbox resources are always on. The `sandbox` tool provides lifecycle management; `execute` is the sole command launcher and `background` controls existing processes. `list` returns the available providers and supported actions. A deployment can add [its own providers](./sandbox-providers.md). Unsupported provider operations fail explicitly. Files publication is separate from sandbox management.

`execute` accepts `sandbox_id` for both foreground and background commands. Without a target, execution uses the scope's stored default. `set_default` accepts an ID or null; null clears the default. A bot's turn cannot change the default; [persistent subagent sessions](persistent-subagent-sessions.md) lists the turns that run as bot work. A person's own turn or an admin sets the default. A new scope has no default until a turn that may set one first needs one: the first command or file operation without `sandbox_id` creates a computer on the deployment's default provider and makes it the default, so a chat-only turn never creates one. That is every turn that is not bot work, the same turns that may call `set_default`: a person's own turn, an unprompted channel turn no bot's post woke, and the crons, loops, monitors, webhooks, background-job wakes, swarm workers, subagents, forks, conversation handoffs and resumed credential requests of a person's work, each acting as that person. Bot work, as listed in [persistent subagent sessions](persistent-subagent-sessions.md), gets no such computer and must name one it may use. A default cleared with `set_default` null is created again the same way on the next such command. Retiring a sandbox requires clearing its default and stopping its jobs first. Retirement is available only for providers with direct scope deletion. It never provisions or restores a machine. Once retirement begins, execution stays blocked; interrupted or failed cleanup remains visible and can be retried. Retirement deletes its working state, so durable outputs should be published to Files or git beforehand.

In Isolated posture, agent inventory and operations stay in the current owning scope. In Open posture, authenticated human turns and owner-authorized scheduled turns can also target the acting person's personal sandboxes and Open shared sandboxes where they are a current member. Access is rechecked for each operation; changing conversations does not transfer ownership or grant other participants personal access. Cross-context execution uses the target's existing workspace without copying the calling conversation's credentials, files, or capability tokens onto it. Defaults remain local to their owning scope. Cross-context commands must satisfy both the calling conversation's and target sandbox's command policies. Network access is narrowed to satisfy both egress policies. Provider-native recovery status includes its own expiry; a sandbox record is not an indefinite backup guarantee.

## Agent actions

| Action              | Parameters                                                               |
| ------------------- | ------------------------------------------------------------------------ |
| `list`              | `purpose`; returns providers, capabilities, resources and default        |
| `create`            | `backend`, optional `name`, `image`, `purpose`; creates a blank resource |
| `set_default`       | `sandbox_id` or null, `purpose`; changes routing                         |
| `status`, `restart` | optional `sandbox_id`, `purpose`                                         |
| `retire`            | `sandbox_id`, `purpose`                                                  |

`SANDBOX_IMAGES` names machine images an agent may choose at `create`, as JSON mapping each name to one reference per provider, written in that provider's own image setting format: `{"dev":{"e2b":"<E2B template>","modal":"im-...","porter":"<registry ref>"}}`. Every provider except Sprites can take one; Render references must be digest-pinned like `RENDER_SANDBOX_IMAGE`, and each gets its own base snapshot. `list` shows which names each provider offers, and the tool offers `image` only when some are configured. The computer's record keeps the name, and every fresh machine for it, including a replacement after loss or a restart, boots that name's current reference; a restore from the computer's own snapshot keeps the snapshot. Creating with a name the provider lacks fails and says where the name is available. Without `image`, a computer boots the provider's default. Private registry images need the pull access each provider already supports for its default image; for Modal, an `im-` ID built with `npm run build:modal-image` avoids registry credentials at boot.

A turn that runs as a Slack bot's work can list, use, watch or retire a computer outside a swarm only when that bot created it and no person's turn has used it. The first time a person's turn uses a computer, or a person's swarm takes it as its forum, its record is marked for good, so the bot loses it from then on. A computer a person's turn creates, including a subagent's own computer and a background job's computer, is marked when it is made, even if its first open fails. The process reaper then stops the background jobs the bot already started there and marks them reaped, on its next sweep (`PROCESS_REAPER_INTERVAL_MS`, 30 seconds by default). A stop that fails, or that a restart interrupts, is retried on the sweep after. The same rule stops a bot's jobs on a swarm's computers once the bot loses the swarm. Computers from earlier releases carry no mark until a person's turn uses them again, except computers the admin API created, which are marked on upgrade, and the forums of people's swarms, which a migration marks once at startup, as [Swarms](swarms.md) describes. Some bot work runs as a shared system actor rather than as the bot: a proactive channel wake that a bot's message prompted runs as the organization's ambient actor, and a bot-marked cron that runs as its channel runs as that channel's actor. Such work uses none of that actor's computers outside a swarm and changes none of its crons, loops, webhooks, monitor watches, deployments or shared artifacts. A swarm's board and worker computers follow the swarm's own rule in [Swarms](swarms.md). [Persistent subagent sessions](persistent-subagent-sessions.md) lists the turns that run as bot work.

Commands use `execute(command, sandbox_id?, credentials?, background?)`. Commands and background jobs run under bash when the computer has it, else sh. The command is written to a private temp file that the shell runs and then removes, so the shell adds no per-argument size limit and stdin stays /dev/null; each provider's own transport still limits the whole script's size. Some guests (DigitalOcean managed agents, Superserve) boot without /dev/fd, which bash needs for process substitution; those two providers link it to /proc/self/fd when they prepare a computer, and leave it alone where it exists. Set
`background:true` for a detached job and a process ID. The short `purpose` is saved
with the job and displayed instead of the command; the raw command remains available
in expanded output. `timeout_seconds` is the foreground wall-clock timeout or the
background job lifetime. The first `execute` or `code` call of a turn also returns the seeded `coding` skill unless it is still in context, recorded the same way as the repository guides the `code` tool attaches, so it is shown again only after a compaction drops it. Background jobs require scoped, durable execution; disposable
scratch routing remains foreground-only.

In a shared conversation (anything other than the acting person's personal scope, or a
personal scope whose environment another conversation is attached to), a
command that names a personal, granted, connector, role-broker or org environment
credential runs on the turn's scratch computer instead of the conversation's computer,
including when it asked for the scoped computer or a `sandbox_id`. The scratch computer
is the ordinary per-turn one: same image, the turn's environment and capability tokens,
Files and skills, but none of the shared workspace's files. Only that
turn's commands run there. The result tells the model the command moved. Brokered org
service handles (`AGENT_CREDENTIAL_TOKEN`) carry no raw secret and stay on the requested
computer. In the acting person's own personal conversation, only a command that names a
saved file login moves to the turn's scratch computer, because a file login is the one kind
of credential that saves back. Token and environment credentials stay on the person's own
computer with its workspace. The owner's other runs, scheduled ones included,
use that same computer, so any of them can change the programs such a command runs.

A background job in a shared conversation that names such a credential, or in any
conversation one that names a saved file login, starts on its own job computer: a sandbox
record marked job-only, created on the conversation's provider. It
is not listed in the sandbox inventory, cannot be targeted with `sandbox_id` by execute,
files, apps or skills, cannot be made a default, and refuses `send_input`. Only the job's
own controls reach it: poll, stop, watch, the reaper and the web output pane, including
from a later deploy. The process reaper's sweep settles the job's exit and credential
write-back, then destroys the computer and deletes its record. A failed destroy, and a
computer left provisioning for over fifteen minutes, are retried every five minutes; a retire
is skipped if the computer's state changed after the sweep looked. A job computer's backing scope
is named `job-<id>`, and home snapshots and provider checkpoints skip those scopes, so nothing a
job writes to its home outlives the computer. A provider that cannot retire computers (Porter today) refuses such
jobs; the command must run in the foreground.

A subagent opened with `isolation: "sandbox"` gets a computer of its own, whose ID is the
subagent's session ID. Once neither has been used for `SUBAGENT_COMPUTER_IDLE_MS` (12 hours by
default; `0` turns it off), a sweep every five minutes destroys the computer and deletes its
record. Used means a turn that held the computer (any session's, including children that share
it), or the subagent's own last activity. The sweep skips the computer while a run that holds it,
or a run of the subagent, is pending or running, or a background job is live on it. It never
touches persistent subagents, swarm computers, job computers, a scope's default, or a provider
that cannot retire computers. It decides under the computer's exclusive lock, and a subagent turn
holds its computer under the shared lock before it starts it, so the subagent's turn either keeps
the computer or finds it gone. A subagent that runs again after that gets a new, empty computer
under the same ID. A destroy that fails keeps the record retired, and the next sweep retries it.

The `background` tool controls existing jobs with `poll`, `send_input`, `stop`, `list`,
`watch`, and `unwatch`. A job that names a saved file login runs on a job computer, so it
takes no `send_input`. When it saves that login's changes on exit, a bot's turn cannot stop
it.
Process IDs retain their durable saved target even after the scope default changes. Watches retain their durable monitor registration and wake this
conversation with output or exit. Provider loss or expiry can still interrupt a process.

Execution and process handlers retain existing command-policy, credential authorization,
and output-screening checks. Strict approvals use the called tool identity (`execute`,
a process action such as `background:poll`, or a lifecycle action such as `sandbox:retire`); a sandbox grant cannot
authorize commands. Transcript entries identify the called tool. Removed sandbox command
and process actions and `background start` are not aliases. No database migration or
backfill is needed; existing jobs remain controllable by process ID. Interrupted old tool calls may return an unsupported-action error and require agent recovery with the new tools.

## Upgrade and rollback

Resources and explicit defaults are always enabled. At startup, a one-time, locked import adopts old routing entries, known session scopes, and provider records. It preserves existing defaults (including an explicit null), resource IDs, and original backing identities. It makes no provider calls or disk copies. Inferred resources start unverified; the completion marker is written last, so an interrupted import can be retried. Before writing adoption state, the import refuses any newly selected default whose provider is not configured, naming the affected scope and provider. Installations with the existing `explicit-defaults` marker have already completed this import.

The old routing table is retained only as upgrade input. It is never read when selecting a computer, and there are no routing-table write or migration endpoints. `SANDBOX_SCOPE_BACKENDS` is accepted only to interpret old bindings during the import; remove it afterwards. `SANDBOX_RESOURCES_ENABLED` no longer changes behavior.

Before upgrading from a release without resource-aware readers, drain its cores and workers. Rollback must use a resource-aware release that honors the permanent completion marker. A missing default after import means no default, not permission to recreate an old scoped computer.

Scoped commands use an explicit target or the selected default; with neither, a person's turn creates the scope's default as described above and a bot's turn fails. Disposable scratch computers use the selected computer's provider without reusing its disk or resource identity; with no selection they use the installation provider, without creating a default. An unavailable selected provider fails explicitly rather than substituting another provider.

To move work between providers, create a computer, restore the required work from git or Files, verify it, and select it as the new default. Selection does not copy files or migrate running jobs.
