# Web UI plugin

An end-user web surface with a custom chat shell, connected to the
platform core. It still uses Pi's `Agent` state machine and selected Pi web utilities
for markdown, attachment loading, and model metadata, but the visible conversation UI is
owned by this plugin. It is a **Vite-bundled front-end** (`src/`): a custom Lit shell + transcript +
composer. The built bundle (`dist-web/`) is not read from disk at runtime: core publishes it as a
content-hashed release to its object store and core's web shell (`src/web/shell.ts`) serves the live
release, so `qm ui publish` can replace it without a restart (see
[docs/combined-services.md](../../docs/combined-services.md)). Its `/api/*` calls are aliases of core's
browser-enabled `/v1` routes; core binds them to the signed-in person.
Pi's `Agent` LLM-call boundary (`streamFn`) is swapped for a bridge to the core.
It `POST`s the turn (`POST /v1/turns?async=1`), then watches the in-flight reply over
**SSE** (`GET /api/runs/:id/events`, relayed from the core's `partial`) so tokens are
pushed as they arrive instead of discovered on the next poll tick. It falls back to
polling `GET /api/runs/:id` where SSE can't be established (old/proxy-hostile
environments). The real agent loop (model + the three primitives + memory + audit) runs
server-side in the core's sandbox; the browser is a thin chat client.

**Behind the portal.** When fronted by `plugins/portal` (the public SSO front door), this SPA
is served at the portal root — the default `WEB_UI_BASE=/` build is the one the portal fronts
(the old `/web-ui/` prefix is gone; the portal 308-redirects `/web-ui/*` to root for stale
links). The front-end joins its base via `import.meta.env.BASE_URL` (the `withBase()` helper in
`core-bridge.ts`), so every base path behaves identically.
Core binds run reads and signals to the portal-verified actor;
no run bearer is exposed to browser code or placed in a URL. The active-run resume index
(`/api/runs/active`) is per-process best-effort with a durable core fallback for personal threads.

Build the bundle with `npm install && npm run build`; see
[docs/combined-services.md](../../docs/combined-services.md) for publishing it.

## Suggested activities

Suggested activity generation is **on by default** when the configured model supports
it. Set `SUGGESTED_ACTIVITIES_ENABLED=false` on core to disable generation. Optionally
set `WEB_UI_SUGGESTED_ACTIVITIES` on web to a JSON array for fixed fallback starters;
unset it as well to hide suggestions entirely. No deployment-specific activity content
is bundled into the public application.

```json
[
  {
    "id": "weekly-brief",
    "title": "Wake up to a fresh briefing",
    "prompt": "Let's set up a recurring briefing on the topics I follow.",
    "icon": "schedule"
  },
  {
    "id": "project-app",
    "title": "Build a home for my projects",
    "prompt": "Let's build a private app to keep track of my projects.",
    "icon": "app"
  }
]
```

The first three entries appear above the empty personal-chat composer with colored
icons, without a heading or expansion link. Selecting an entry fills and focuses
an editable draft; it never submits a turn. Suggestions fade and collapse while a draft
or attachment is present and do not appear in existing chats, shared contexts,
or compact pane views. Collapsed suggestions are inert and hidden from assistive
technology; reduced-motion preferences disable the transition. Dark mode uses
subdued blue-gray suggestion text. Drafts use the normal persistence path.

Each entry requires a unique lowercase alphanumeric/hyphen `id` (up to 64
characters), `title` (up to 65 characters), `prompt` (up to 1,200 characters), and
`icon` (one emoji or `yc` for the orange YC mark; legacy `schedule`, `app`, `deck`,
`people`, `calendar`, and `book` values also render as emoji). Configuration
accepts up to 12 entries and 20,000 characters. Invalid configuration fails startup
without printing its contents. Restart the web service after changing it.

An organization can instead have its own starters, set with the org-scoped
`activity-seeds` admin resource (`PUT /v1/admin/scopes/<org scope>/activity-seeds` with
`{ "seeds": { "activities": [...], "apps": {...} } }`, or `{ "seeds": null }` to clear).
When seeds are set, the organization's `activities` take the place of
`WEB_UI_SUGGESTED_ACTIVITIES` for everyone in it, as the fallback and as the seeds the
generator starts from. Each entry needs an `id` (up to 64 characters, the longest id a
dismissal accepts), a `title`, a `prompt` and an `icon`; an organization activity may
carry a `source` shown beside its title. The `apps` lists add activities once the
signed-in person has connected that app themselves (a Composio toolkit id, or `slack`
for their own linked Slack account); an app's activity may name the organization
activity it `replaces`. Ids are unique across the whole document, and any other field
is refused. A rejected write names the path and the rule it broke.

The authenticated `/me` response supplies the configured fallback and whether generation is enabled.
Fixed starters are organization-wide; keep them free of personal activity or credentials.

When enabled, opening a new personal chat enrolls the user in an ordinary personal
cron named **Refresh my suggested activities**, once they have sent QM a message under
any of their linked ids, in any conversation. Being added to a channel or receiving a
delivery does not count. Before that they see the fallback starters and nothing is
generated. The cron receives
each seed's id and title, not its prompt. Its first run starts immediately;
subsequent runs happen around 2am in the browser's timezone, with the minute
staggered by user. The cron runner uses the normal owner-scoped session, runtime
selection, memory, history, tools, and authorized data access. It has no delivery
destination. The standing task in `src/suggestions/activities.ts` asks it to research
relevant context, avoid mutations or notifications, and return five validated
activity objects: three are shown and two wait in reserve. Draft prompts use a natural, collaborative voice, such as "Let's...",
with relevant facts and uncertainties as neutral context, without attributing knowledge,
feelings, or beliefs to the user. They preserve explicit user
preferences and scope while leaving the approach to the responding agent. It does not
create a separate reduced-context model call.

The UI reads the latest valid result from the cron's completed personal session,
including responses larger than the truncated fire-log preview. It displays the
previous result while a refresh runs and briefly polls for the first/new result;
opening another chat does not normally invoke a model. Failed initial generations
can retry after five minutes. Existing cron queueing, run persistence, authorization,
fire history, and failure handling apply.

When generation is enabled, each suggestion has a low-contrast dismiss button that
strengthens on row hover or keyboard focus. Dismissing collapses that row while the next
reserve suggestion expands into the list with the same height-and-fade motion the list
uses when it collapses and reappears around a draft. The core stores dismissals on the
user's suggestion profile (the 30 most recent IDs and titles), filters them out of every
later response on every device, and adds their titles to the managed cron task so the
next run avoids them; user-edited cron tasks are left alone. Three seconds after the last
dismissal in a burst, the browser asks for a refresh; opening a new chat does the same if that
request never arrived. The core starts one immediate run
of the user's suggestions cron only when a dismissal is newer than the latest run and no
run is in flight. Until it lands, fewer rows show; new rows then expand in.

Cadence is reevaluated hourly. Ten or more user messages in sampled recent private
conversations within 24 hours increases refreshes to every four hours; otherwise it
returns to nightly. Accounts with no observed conversation activity or suggestion
visits for 30 days are paused until activity returns. The owner can pause, delete,
or edit the cron; custom task text and schedules are preserved. The global disable
flag pauses managed jobs. Background work must also be enabled.

Set `SUGGESTED_ACTIVITIES_CONTEXT` on core for rollout guidance (up to 8,000
characters). Describe the organization’s workflows and available tools there;
optionally provide fallback starters on web. Guidance updates propagate to
unmodified managed tasks. Public QM has no organization-specific suggestion context
by default. Suggestions are private to their owner; generated sessions use the
same scoped access controls as other personal work.

## On a phone

Below 860px the same build behaves like an app rather than a shrunken desktop:

- **Drawer, not rail.** The sidebar slides over the content from a floating menu button (or an
  edge swipe); a leftward swipe or a tap on the scrim closes it. Every top bar reserves the
  button's column so nothing renders under it.
- **Bottom sheets.** Popover menus — composer settings, a session's ⋯, the user menu, the
  per-session tools — render as sheets with a backdrop; tap outside or swipe down to dismiss.
- **Compact composer.** Attach · input · settings · send on one row; model, effort, and
  Fast live in the settings sheet. Inputs are 16px so iOS never zooms on focus, and the layout
  tracks the visual viewport so the composer stays above the on-screen keyboard.
- **Touch targets.** Message actions, file chips, selects, drawer rows, approvals, and back
  links are ≥44px; hover tooltips are suppressed on hoverless devices.
- **Split canvas stays on the desk.** A phone never mounts the split layout and leaves the
  persisted desktop layout untouched.
- **Installable.** `manifest.webmanifest` (named after the org's brand label), home-screen
  icons, Apple meta, and theme colors — "Add to Home Screen" opens standalone at `/`.

The phone-class breakpoint is one constant (`src/viewport.ts`, `PHONE_MAX_WIDTH`), shared by
the CSS media queries, the composer, and the split canvas.

## What you get

- **Custom chat UI** — a first-party conversation surface with a left history rail, centered
  transcript, bottom composer, inline **model selector** (the models core reports as
  serviceable),
  explicit **effort selector** (`low|medium|high|xhigh|max|ultracode|auto`), **Fast mode**
  toggle, attachments, streaming partials, and a theme picker. Settings → Theme takes
  light, dark, or system, or an imported palette: drop in an iTerm2 `.itermcolors` preset or
  a VS Code color theme `.json` and the app repaints from it (background, text, sidebar,
  buttons, links, text selection, status badges, and code highlighting, mapped from the
  terminal's ANSI colours or the theme's token scopes). The palette is kept per browser
  alongside the light/dark choice.
  The UI drives Pi's `Agent` with a custom `streamFn` (`src/core-bridge.ts`) instead of
  mounting Pi's stock `AgentInterface`.
- **Slash-command skill picker** — type `/` at the start of the composer to browse the
  **skills** available to you (B6): icon · name · description · scope, with the
  typed letters emboldened. Arrow/Tab/Enter to choose (it inserts `/<name> `), Esc/click-out to
  dismiss. The list is the signed-in principal's _visible_ skills — the same set the agent gets
  materialized into a DM turn — fetched once per session via the server's `/api/skills` proxy
  (→ core `GET /v1/skills?principalId=`, resolved by `app.listVisibleSkills`). The skill _body_
  never reaches the browser; only name/description/scope do.
- **Functional selectors** — the chosen model + effort + Fast mode ride along on each turn
  (`POST /v1/turns` `model`/`thinkingLevel`/`fastMode`); the agent applies them
  server-side, bypassing pi-ai's stale thinking-level clamp for newer effort values and falling
  back to its default on any unknown value. Attachments are forwarded as `IncomingAttachment`s
  and saved to the conversation's Files (same path as Slack file shares).
- **Unified history** — every session you participated in (DMs, channels, web), via
  `GET /v1/sessions?principalId=`. The same person sees the same history here and in Slack
  (surface-independence, spec B6).
- **Continue web DMs** — threads originated here (`threadRef` = `web:…`) are continuable.
- **Contexts** (the **Contexts** sidebar view) — one card per scope the signed-in person can
  talk to the agent in: their `personal:` scope plus every channel/group context (each context
  is a separate workspace — own files, own memory). `GET /api/contexts` → core
  `GET /v1/contexts?principalId=` (personal + channels the pre-pushed directory membership
  places the principal in + any shared scope their own sessions place them in — assembled
  entirely from core-local data, never a live Slack call). Opening a context shows its conversations and
  a **New chat** that starts a _web_ conversation inside that shared workspace: the turn carries
  `scopeId` (+ `channelName` for the session label), the server maps it onto
  `conversation {kind: channel|group, channelRef}`, and **core re-authorizes membership**
  (pre-pushed channel membership, or prior participation in the scope's sessions — deliberately
  stricter than the cron-create "any internal may post to a public channel" rule: a post is
  visible to the channel, mounting its workspace from the web is not). The web-ui never vouches for
  membership — it only shapes the claim. Such chats are continuable like any web thread and show
  a floating pill naming the shared context; replies stay on the web (nothing is posted to
  Slack).
- **Deep links** — the address bar always identifies the open conversation (`?session=<id>`)
  or view (`?view=…`), kept in sync via `replaceState`; each conversation's ⋯ menu has a
  **Copy link**. Opening a link while signed out keeps the query string through sign-in, so
  shared links land in the right conversation (subject to the recipient's own access).
- **Read Slack & group/channel sessions** — they render **read-only** (transcript only, no
  composer). One-way projection: a web reply would be invisible to Slack participants, so
  contributing to those Slack threads from the web isn't allowed yet (spec B6) — start a fresh
  web chat in the same context from the **Contexts** page instead. In the sidebar these read-only rows sit
  visibly recessed (a shade darker/dimmer) and carry the Slack mark plus the channel they live in
  (for example, `#engineering`) — the channel name is captured from the surface onto the session record
  (`Session.channelName`, plumbed `conversation.channelName` → `getOrCreateByThread`) and surfaced
  via `GET /v1/sessions`, so you recognize _where_ a conversation happened at a glance.
- **Webhook management** (the **Webhooks** sidebar view) — register, list, and disable your
  own incoming webhooks (spec §7). Each registration is created with `owner = createdBy = you`
  in your `personal:<you>` scope (identity comes from the cookie, **never** the request body —
  the same trust model as `/api/turn`). The server proxies three routes:
  - `POST /api/webhooks` → core `POST /v1/webhooks`; relays core's response — the webhook, the
    **absolute** public ingress URL (core builds it from its public base — the portal in prod),
    and the signing secret **once** (auto-generated if you leave it blank; never shown again).
  - `GET /api/webhooks` → core `GET /v1/webhooks`, then **filtered to `owner === you`** (core's
    source-auth list is operator-wide; secrets are already elided by the core).
  - `POST /api/webhooks/:id/disable` → ownership is **verified here first** (core's operator
    disable has no ownership check), mirroring the run-ownership gate, then proxied.
    The inbound ingress (`POST /v1/webhooks/incoming/:id`) is served by the **core** receiver,
    reached in prod through the **portal**'s one unauthenticated passthrough (the core is not
    publicly exposed); senders sign with their own per-webhook secret, which is the auth on that
    path. Dev single-host posts to the core directly.
- **Cron management** (the **Crons** sidebar view) — create, list, run-now, enable/disable, and
  delete your own scheduled tasks (spec §7), same trust model as webhooks: created with
  `owner = createdBy = you` in your `personal:<you>` scope (identity from the cookie, never the
  body), list filtered to `owner === you`, and every per-cron route ownership-gated here first
  (core's source-auth routes are operator-wide). A cron is either a **task** (a prompt the agent
  re-runs at each fire) or a **message** (literal text relayed as-is — requires a destination,
  since a relay with nowhere to deliver is a no-op), on an `everyMs` interval and/or a one-time
  `firstFireAt` (which may not be in the past). The server enforces a 1-minute interval floor; the
  scheduler itself runs in the core.
- **Files / Connectors / Apps** (sidebar views — management lives here in one place):
  - **Files** — the doc store (spec §19 `artifacts(kind=file)`; §3 "files & sharing =
    Google Docs"): one `GET /api/files` call (→ core `GET /v1/files?viewer=`) lists files you
    **created/uploaded** (owned) + files **shared with you**, recency-sorted, with Open/Download
    (`GET /api/files/:id/content`, streamed binary). Image files (`image/*`) show an inline
    thumbnail rendered straight from that same `/content` stream. Text files whose home you manage
    open with Edit: `PUT /api/files/:id/content` saves in place, sending the opened content's `ETag`
    in `If-Match` (412 when the file changed since it was opened). Backed by a durable, owner-scoped registry —
    NOT a transcript scan. Delivered/uploaded files are owned at the initiator's personal scope so
    they surface here, and auto-shared with the conversation (ADR-0003 D2/D4): a public-channel file
    gets an `org:` read grant so every member sees it under "Shared with you"; private-channel
    per-member grants are sequencing-gated (off until enabled), so those stay owner-only until then.
  - **Connectors** — per-provider OAuth status with Connect / Reconnect / Disconnect. The server
    proxies `GET /api/connectors` → core `/v1/connectors/oauth/status`, `POST /api/connectors/:p/start`
    → core `/v1/connectors/oauth/:p/start` (redirect URI = the portal's
    `/v1/connectors/oauth/:p/callback`, forwarded to core only for the signed-in person who started the
    flow), and `POST /api/connectors/revoke` → core
    `/v1/connectors/oauth/revoke`. The callback exchanges the code server-side (tokens never reach
    the browser) and bounces back into the SPA via a base-relative redirect.
  - **Apps** — `GET /api/apps` → core `/v1/apps`, grouped into manageable,
    shared, and archived views. Detail and restore routes expose authorized metadata and bring an
    archived version back online; running apps open through the portal's `/d/<app>/` proxy to core.

## Meeting recording

On the **Meetings** page, choose a **Transcription model** next to **Record**. In the Mac app, the picker and File menu use the same saved choice; on-device Whisper is the default. In a supported browser, choose OpenAI explicitly before recording. The instance must have OpenAI transcription configured. Browser recording captures only your microphone, sends clips through the instance to the provider you chose, and does not switch providers mid-recording. The browser retries confirmed provider throttling or temporary unavailability in order. Uploads with unknown outcomes are not replayed. Each upload attempt uses core’s transcription deadline (`TRANSCRIBE_TIMEOUT_MS`, ten minutes). Queued clips don't expire while waiting their turn or waiting for the provider’s retry time. The tab shows the pending count. At 234,180 bytes per 15-second WebM clip in Chromium 159, the two-hour throttle in the regression test would retain about 107 MiB and a sustained outage would grow without bound. `ONE_TRANSCRIPTION_WINDOW_OF_CLIPS` lets the browser buffer a full core request while continuing to record (40 clips, about 9 MiB at that bitrate). When that backlog fills, QM stops the microphone with a warning and finishes the captured audio in order. It does not expire clips or shorten the provider's cooldown. With no Retry-After it retries at the capture cadence. Start has no heartbeat until the meeting exists; Stop ends heartbeats before finalization. Both abort at `INTERRUPTED_AFTER_THREE_MISSED_HEARTBEATS_MS`, when the note would otherwise show Interrupted while the browser kept waiting. If Stop or Discard fails, retry the original action from the note. A local silence check skips quiet clips; if decoding isn't supported, the chosen service still receives the clip. Stop releases the microphone immediately and waits for pending transcription. Choose **Finish without remaining audio…** to cancel pending uploads and write notes from the transcript so far. Closing or reloading the tab can lose all pending audio. Use the Mac app to include system audio.

## Notes

- **No browser-side model keys.** The real agent loop (model +
  the three primitives + memory + audit) runs server-side in the core's sandbox. The model
  picker only expresses a _preference_ the core honors within its policy floor — keys, egress,
  and tools stay server-side.
- Pi's client-side artifacts / JavaScript REPL are not enabled (tools run server-side).
- The custom transcript renders from Pi `Agent` lifecycle events and `waitForIdle()`, so
  in-place streaming mutations are reflected without depending on Pi's stock chat renderer.

This is a **surface plugin**: it carries its own front-end deps (Vite, lit, pi-web-ui) and
runs as a separate process. The zero-runtime-dep core is untouched.

## Chat connection chips

Chat authorization links share the connector service logos. Composio links use recognized
service names in their Markdown labels; unknown or ambiguous names keep a generic icon.
The destination URL and authorization behavior do not depend on the inferred logo.
Gmail, Google Calendar, Google Drive, and Google Sheets artwork comes from
[Simple Icons v16.0.0](https://github.com/simple-icons/simple-icons/tree/16.0.0)
(CC0) and is bundled locally with the existing connector SVG artwork.

## Welcome and app picker

A company with activity seeds gets a welcome built from them in a new user's empty chat: a greeting, the company's starters under "Where to start" (all of them, with any from apps the person has connected first), and the app picker under "Connect your accounts". Selecting a starter fills the composer without sending. `/onboard` opens that welcome in a new chat for anyone, including people who already have conversations.

The picker reads Composio's live catalog in usage order, omits apps that need no authorization, and searches the complete paginated catalog. Known services use local logos; remaining catalog logos use Composio's logo host. Selecting an app submits to the authenticated web surface and opens the provider's authorization link directly. Consent remains on the provider page. Slack is excluded from this picker. A dedicated Connect Slack card in onboarding and Settings authorizes the signed-in person’s Slack tools through Composio and links their verified Slack workspace identity to their existing web account. Installing the company bot remains a separate administrator action.

The core bridge accepts a verified portal identity and uses either that person's own `COMPOSIO_API_KEY` keychain entry or an enabled org service credential granted to them. Secrets never enter the browser. The agent skill reads `/v1/composio/identity` to use the same organization/person identity as the picker. A company project key retains Composio's existing project-wide access boundary; the identity selects accounts and does not isolate them from other holders of that key.

### Local connection-return preview

Open `http://localhost:8138/?connectionDemo=1` on the local dev instance. This loopback-only UI mode replaces app authorization with a provider simulation offering approval, cancellation, and failure. It makes a full navigation round trip with a callback URL, attempt nonce, status, and connected-account ID. The simulated verifier checks its own record rather than trusting `status=success` in the URL.

Session storage retains the account-scoped attempt for twenty minutes, picker query, expanded state, scroll position, and simulated connections. Returning skips the welcome animation, verifies the simulated result, clears callback parameters, and restores the picker. Reset clears the preview's simulated connections. No provider authorization, tokens, or actual connected accounts are changed by this mode.

Real authorization supplies a callback URL on the configured public origin and returns to the same conversation. A twenty-minute, user-bound session-storage attempt retains the account ID, originating widget, search, expanded state, and scroll position. The server lists only the authenticated actor’s active connected accounts; the browser verifies the expected account before showing success and removes callback parameters. Connected apps are refreshed on page load and window focus. Returning skips the welcome animation. Reply widgets become available after the reply is persisted. The loopback preview remains a separate simulation and does not connect real accounts.

The welcome uses the organization's configured branding `orgName`, falling back to “your company” when it is unavailable.

### Setup widgets in agent replies

In web chat, the agent's `card` tool attaches a setup card to its reply: kind `apps` renders the reusable app picker (or, with `toolkit`, a single-app card), `add_to_slack` the Slack setup action for administrators, and `link_slack` personal Slack account linking. The server checks the real state when the tool is called (Slack installed, caller an admin, account already linked, app in the catalog) and returns a tool error instead of a card that could only show an error. The chat renders cards from successful `card` tool results in the turn's activity, after the reply text. When an install started from that card is verified, the card animates to its added state and emits a bubbling `slack-installed` event. The chat answers that event by sending “I connected QM to our Slack workspace. Please continue.”, so the agent explains personal account linking and offers the `link_slack` card without waiting for a reply. A single-app card for an app a connector serves (one with a `connectUrl`) opens that site. It omits the welcome and animation and uses the signed-in viewer’s authorization routes. The Composio skill teaches this response for requests to connect apps or reopen setup. The tool result persists in the transcript, so the card renders again when reopened. Connected-account status retains the same limitations as the onboarding picker and local return-flow preview.

## Optional product analytics

QM ships no analytics vendor. A deployment plugs its own in by setting
`WEB_UI_ANALYTICS` on the web UI to a JSON object:

- `module` (required): a same-origin path or HTTPS URL of an ES module the
  deployment serves. It must export `createAnalytics({ org, user, options })`,
  returning (or resolving to) an object with optional `page(view)`,
  `track(event, { insertId })` and `stop()` methods.
- `connect` (optional): HTTPS origins the module needs to reach; they are added to
  `connect-src`. A cross-origin `module` URL's origin is added to `script-src`.
- `options` (optional): any JSON, passed to `createAnalytics` unchanged.

The authenticated `/me` response supplies this configuration. The web UI loads the
module after sign-in and never during impersonation, stops the previous instance on
sign-out or identity change, and isolates module errors. It reports navigation views
through `page`, and accepted `message_sent` events and `session_started` for the
first user message in a chat through `track`, with stable insert IDs for
deduplication. It passes no chat content, URLs, titles or referrers; anything else a
module collects, such as session replay, and how it masks it, is the deployment's
choice.

## Optional browser error reporting

Set `SENTRY_BROWSER_DSN` on the web server to enable browser error reporting.
Use a public HTTPS DSN without a secret key, such as
`https://public@sentry.example.com/1`. Backend `SENTRY_DSN` is never exposed or
used as a browser fallback. The authenticated `/me` response supplies the public
DSN and an optional `SENTRY_RELEASE` (or `GIT_SHA`). The server adds only the DSN
origin to the web application's connection policy.

Reporting starts after authentication and stops on sign-out or an authentication
failure. It is disabled during impersonation and when the browser DSN is unset.
It collects uncaught errors, unhandled promise rejections, and errors the client
catches and handles (tagged with an `error_code` naming the catch site and grouped
by it). Events carry the full error message, cause chain, stack, release, org and
signed-in user. Delivery is best effort.

### Browser performance timing

Set `SENTRY_BROWSER_TRACES_SAMPLE_RATE` (0 to 1, default 0) alongside `SENTRY_BROWSER_DSN` to sample
browser timings; `0.1` is a reasonable start. Each timing is sampled independently at that rate
and carries its own random trace id. A page reports one `pageload` transaction (time to first
byte, DOM content loaded, load, first and largest contentful paint, and a `page` attribute for
the application view) and one `http.client` transaction per same-origin request
made through the web client's shared fetch helper, measured to response headers and named by a
fixed `/api/<resource>` allowlist (`GET /api/sessions/*`) with the HTTP status. At most 200
timings are sent per page. The full page/request URL, including query strings, is retained as a
span attribute. Transactions, child spans, descriptions, attributes, and any attached request or
user context are sent without scrubbing. Timings stop with error reporting on sign-out,
authentication failure, and impersonation.

## Personal AI accounts

Open **Settings → AI access** and choose Company access, Claude, or ChatGPT / Codex.
Choosing an account that is not connected opens its sign-in in place: sign in with your
subscription or use the secondary API-key option; connecting automatically selects that
account. **Company access** switches back without disconnecting personal credentials.
Disconnecting the account in use falls back to company access, or to the other connected
account when the organization requires a personal one. The choice is durable per person and
applies to their human chat turns on the web and in Slack; background tasks retain company
access.

When a turn that a personal account could have run fails because the workspace's included
model budget is spent, the web chat shows the Claude and ChatGPT / Codex rows in place of the
error text. Connecting or choosing an account there selects it and continues the chat.
Administrators also get a link to add an organization API key. An organization's branding
help link (`supportSlackUrl`, an https URL) adds a "Message us on Slack" link. Only the latest such failure
shows the rows; earlier ones show a one-line note. Slack and iOS show the text explanation.

A submitted turn keeps its account choice, so switching affects new turns. Personal
access failures do not retry on company credentials. Messages using a different
account queue separately instead of steering an existing run; an explicit steer
across accounts is refused. Organizations that already require individual accounts
continue to require them.

The `link_slack` card offers personal Slack account linking in a web reply. It shows the account card, requires the company bot to be installed first, and does not include the app picker. `add_to_slack` remains the company installation card.
