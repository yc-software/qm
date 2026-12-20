# apps-seed: source of the two seeded apps, Calendar and To-dos

Covers: `apps-seed/`

Each subdirectory is the complete source of a seeded app: a published app whose files come from this repository instead of from a person or an agent. A seed is a Node HTTP server (`server.mjs`, Node built-ins only, no `package.json`) plus static files in `public/`. When a person opens the app's page in the web UI, `src/deploy/seeded-apps.ts#ensureSeededApp` deploys every file under `apps-seed/<seed>/` as an app in that person's personal scope, with entrypoint `node server.mjs` and the env `QM_APP_OWNER` set to that person. The web UI shows the app in an iframe and exchanges `postMessage` messages with it. Two seeds exist: `calendar`, a Google Calendar week view with RSVP, and `todos`, a list whose data the web UI supplies.

Example: the Calendar page requests `api/events`. `apps-seed/calendar/server.mjs#async function api` checks that the viewer is the app's owner, then `apps-seed/calendar/google.mjs#listEvents` calls Google through QM's credential broker and returns `{calendars, events}`.

## Entry points

- `apps-seed/calendar/server.mjs#createServer`: the process entry. Serves `/` and the top-level files of `public/`; `GET /api/events?timeMin=&timeMax=` (`apps-seed/calendar/google.mjs#listEvents`); `PATCH /api/events/<calendarId>/<eventId>` with body `{responseStatus}` (`apps-seed/calendar/google.mjs#respond`).
- `apps-seed/todos/server.mjs#createServer`: the process entry; static files only.
- Browser entries: `apps-seed/calendar/public/app.js#void load()` and `apps-seed/todos/public/app.js#if (framed) ask`.
- Messages to the embedding page. The only host that handles them is the web UI's pinned-app page (`plugins/web-ui/src/pinned-app.ts#event.source !== frame.contentWindow`).
  - Calendar sends `{type: "qm:connect", connector: "google"}` (`apps-seed/calendar/public/app.js#qm:connect`).
  - To-dos sends `{type: "qm:todos"}`, `{type: "qm:todo-open", id}` and `{type: "qm:todo-close", id, status: "dismissed"}`, and receives `{type: "qm:todos", todos, pending}`. Each todo it draws has `id`, `icon`, `title`, `source`. The host side is `plugins/web-ui/src/todos-app.ts#handleTodosMessage`, which reads the data from `plugins/web-ui/src/todos-app.ts#/api/todos`.
- Install path, outside this directory: the web UI posts to `POST /v1/seeded-apps/:seed` (`src/api/routes/seeded-apps.ts#/v1/seeded-apps/:seed`), which reaches `src/deploy/seeded-apps.ts#ensureSeededApp`. The list of seeds, with display name, entrypoint and connectors, is `src/deploy/seeded-apps.ts#SEEDS`.

## Can and can't

- A directory here is installable only when `src/deploy/seeded-apps.ts#SEEDS` has an entry for it; otherwise the install throws `not_found` (`src/deploy/seeded-apps.ts#no seeded app named`). The install route also answers 403 `feature_disabled` unless the signed-in person has the `inbox_loops` feature flag (`src/api/routes/loops.ts#forInboxLoopsPeople`); the same flag makes the two seeds default pins (`src/api/routes/app-pins.ts#defaultSeeds`).
- The calendar API answers only the app's owner. `apps-seed/calendar/server.mjs#viewerOf` verifies the `x-portal-identity` header (three dot-separated parts, an HMAC-SHA256 of the first two keyed with `VIEWER_IDENTITY_KEY`, and an unexpired `exp` claim in milliseconds), and the result must equal `QM_APP_OWNER`, compared in lower case. Otherwise every path under `/api/` answers 403 (`apps-seed/calendar/server.mjs#This calendar belongs to the person who owns the app.`), which is also the answer when either env var is unset. This server applies no check to static files.
- Calendar can list events and change the viewer's own RSVP. It has no route to create, edit or delete an event: for the owner, any other resource under `/api/` gets 404 and any other method or path shape under `/api/events` gets 405 (`apps-seed/calendar/server.mjs#method_not_allowed`). `timeMin` and `timeMax` must parse as dates, else 400; the range is not capped.
- The app holds no Google token. `apps-seed/calendar/google.mjs#brokerClient` posts `{connector: "www.googleapis.com", method, url, headers, body}` to `/v1/credentials/broker` with `AGENT_CREDENTIAL_TOKEN` in the `x-agent-capability` header. The core side is `src/api/connector-broker.ts#brokerConnectorCall`; it uses the publisher's Google connection when the app was lent it (`src/api/connector-broker.ts#publishedApp.createdBy`), and otherwise, for an app that is not public, a standing grant of that connector to the app's home scope (`src/api/connector-broker.ts#turnScopeGrants`). Either way the token does not depend on who is viewing, which is why the owner check above matters.
- Error mapping in `apps-seed/calendar/google.mjs#brokerClient`: broker errors `connector_unavailable` (the publisher's Google connection, or the granted credential, is missing or needs reconnecting) and `connector_not_lent` (the app was not lent the connector, and it is public or its home scope has no standing grant for it) both become 409 `not_connected`; Google 401 or 403 becomes 409 with `reconnect: true`; Google 404 stays 404; any other broker answer or Google non-2xx becomes 502. A fetch to the broker that throws is not mapped and surfaces as 500 (`apps-seed/calendar/server.mjs#Something went wrong loading your calendar.`). The page shows the connect card for the two 409 cases and a notice with Retry for the rest (`apps-seed/calendar/public/app.js#problemOf`).
- Only calendars marked `selected` in the person's Google calendar list are shown (`apps-seed/calendar/google.mjs#entry.selected`). Events are read with `singleEvents` on, 2500 per page, following `nextPageToken` until it ends.
- RSVP values are `accepted`, `declined` and `tentative` only (`apps-seed/calendar/google.mjs#REPLIES`), and the change is sent with `sendUpdates=all`. The page offers RSVP only on events where the viewer is an attendee (`apps-seed/calendar/public/app.js#event.selfResponse &&`); the server route does not check that.
- The view is one week, Sunday first (`apps-seed/calendar/public/layout.js#weekDays`, `apps-seed/calendar/public/app.js#--days:7`). There is no day or month view.
- The Connect button appears only when the page is framed; unframed it shows a hint instead (`apps-seed/calendar/public/app.js#Open the Calendar tab in QM to connect Google.`). The web UI acts on a message only when it comes from the app's frame and `owns(page.app)` is true, on `qm:connect` only for connector `google`, and on to-do messages only when the page's seed is `todos` (`plugins/web-ui/src/pinned-app.ts#owns(page.app)`).
- To-dos has no data and no API of its own. Opened outside the QM frame it shows a fixed hint (`apps-seed/todos/public/app.js#Open To-dos from QM's sidebar`). It ignores messages that do not come from `window.parent` (`apps-seed/todos/public/app.js#event.source !== window.parent`).
- Both servers serve only the top-level files of `public/`, read once at startup from a non-recursive listing (`apps-seed/calendar/server.mjs#readdirSync(PUBLIC_DIR)`). `index.html` is served at `/` only. Content types are known for `.html`, `.js`, `.css`, and `.svg` in the calendar server only (`apps-seed/calendar/server.mjs#TYPES`); any other file is served as `text/plain`.
- Both pages take their theme from the `theme` query parameter, and from the OS preference when it is absent (`apps-seed/todos/public/app.js#applyTheme`). The web UI sets the parameter in `plugins/web-ui/src/pinned-app.ts#frameSrc`.
- The install sets the app's embed ancestors to the web UI's origin, and only when `publicWebUrl` is an `https` URL (`src/deploy/seeded-apps.ts#webUiOrigins`).

## State

- Nothing durable is written by either app. Calendar data stays in Google; to-do data comes from the web UI on each message.
- In memory, per process: the static asset map (`apps-seed/calendar/server.mjs#const assets`). In memory, per page: `apps-seed/calendar/public/app.js#const state` (anchor day, loaded data, loading flag, problem, open popover) and a `generation` counter that drops stale responses.
- Env read by the calendar server: `PORT`, `QM_APP_OWNER`, `AGENT_API_URL`, `AGENT_CREDENTIAL_TOKEN`, `VIEWER_IDENTITY_KEY`. `QM_APP_OWNER` is stamped at install (`src/deploy/seeded-apps.ts#QM_APP_OWNER`). Core adds the last three to a published app's env in `src/wiring.ts#appEnv`, only when it has both a signing secret and an API base URL (`src/wiring.ts#deployGitSecret && deployGitBase`). The to-dos server reads only `PORT`.
- Timers: the calendar page redraws every 60 seconds and reloads when the tab becomes visible (`apps-seed/calendar/public/app.js#setInterval(draw, 60_000)`); the to-dos page asks again after 5 seconds while the host reports `pending` (`apps-seed/todos/public/app.js#5000`).

## Already here, don't rebuild

- Calling a person's Google account from an app without holding a token: `apps-seed/calendar/google.mjs#brokerClient`. It takes a `fetchImpl` argument, and `CalendarError` carries the HTTP status, an error code and extra fields for the response.
- Checking who is viewing a published app, from inside the app: `apps-seed/calendar/server.mjs#viewerOf`. Core signs the header in `src/api/routes/apps.ts#proxyReach` with the per-app key `src/deploy/access-token.ts#viewerIdentityKey`; core's own verifier is `src/auth/portal-identity.ts#verifyPortalIdentity`, which a deployed seed cannot import because only files under its own directory are deployed.
- Laying out overlapping timed events in columns: `apps-seed/calendar/public/layout.js#dayBlocks`. Packing all-day and multi-day events into lanes: `apps-seed/calendar/public/layout.js#laneBars`. Date and time labels: `apps-seed/calendar/public/layout.js#whenLabel`, `apps-seed/calendar/public/layout.js#timeRange`.
- The two `server.mjs` files repeat the same static-file code; the to-dos one is the calendar one without the API, the viewer check and the `.svg` type.
- Lookalike name: the calendar's `qm:connect` is a `postMessage` type. `desktop/main.mjs#qm:connect` is an unrelated Electron IPC channel that takes a workspace URL.

## Files

| File                                   | What it is                                                                                                                                      |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps-seed/calendar/google.mjs`        | Google Calendar client over the credential broker. Exports `CalendarError`, `brokerClient`, `listEvents`, `respond`.                            |
| `apps-seed/calendar/public/app.css`    | Calendar page styles: light and dark tokens, toolbar, week grid, event blocks, connect card, popover.                                           |
| `apps-seed/calendar/public/app.js`     | Calendar page: loads a week, draws the grid and the event popover, sends RSVPs with an optimistic update, asks the host to connect Google.      |
| `apps-seed/calendar/public/index.html` | Empty shell that loads `app.css` and `app.js`.                                                                                                  |
| `apps-seed/calendar/public/layout.js`  | Pure date and layout helpers. Exports `weekDays`, `eventSpan`, `spansDays`, `laneBars`, `dayBlocks`, the `Intl` formatters and label functions. |
| `apps-seed/calendar/server.mjs`        | Calendar HTTP server: static files, owner check, the two `/api/events` routes. Exports `viewerOf`.                                              |
| `apps-seed/todos/public/app.css`       | To-dos page styles, light and dark.                                                                                                             |
| `apps-seed/todos/public/app.js`        | To-dos page: renders the list the host posts, forwards open and dismiss clicks to the host.                                                     |
| `apps-seed/todos/public/index.html`    | To-dos page shell with the heading, status line and list container.                                                                             |
| `apps-seed/todos/server.mjs`           | To-dos HTTP server: static files only.                                                                                                          |

## Tests

- `test/calendar-app.test.ts` is a pure unit test: it imports `layout.js`, `google.mjs` and `server.mjs` directly and passes a fake `fetchImpl`. It runs alone with `node --test test/calendar-app.test.ts`. Runner and Postgres needs: root `INDEX.md` (Tests).
- It pins: overlapping events sit in side-by-side columns and multi-day bars clip to the week; events and RSVPs go through the broker, with the exact PATCH path and attendee body; a Google 401 asks to reconnect and `connector_unavailable` asks to connect; `viewerOf` needs a valid HMAC and an unexpired `exp`.
- `test/seeded-apps.test.ts` installs the real `calendar` seed and asserts that `server.mjs` and `public/app.js` are among its files; renaming either fails it. It needs Postgres.
- No test imports the to-dos seed or either page script, and no test calls the `/api/events` route handler itself.

## Traps

- Any edit under `apps-seed/<seed>/` changes the seed fingerprint (`src/deploy/seeded-apps.ts#seedFingerprint`). The next time a person opens the app, an unmodified copy is redeployed; a customized copy is left as it is and reported with `updateAvailable`, unless the call carries `reset` (`src/deploy/seeded-apps.ts#opts.reset`), which the web UI sends from its Reset and Update buttons (`plugins/web-ui/src/pinned-app.ts#reset: true`).
- Every file in a seed directory is deployed, whatever it is, including notes and tests (`src/deploy/seeded-apps.ts#seedFiles`).
- A subdirectory under `public/` makes the server throw `EISDIR` at startup: the asset map reads every listed name as a file (`apps-seed/calendar/server.mjs#readFileSync(join(PUBLIC_DIR, name))`).
- The seeds are read from core's own filesystem: `src/deploy/seeded-apps.ts#SEEDS_DIR` is relative to that source file, and the core image copies this directory in (`deploy/core/Dockerfile#COPY apps-seed`).
- Each server is built at import and listens only when `PORT` is set (`apps-seed/calendar/server.mjs#if (process.env.PORT)`), so importing `server.mjs` for `viewerOf` starts nothing.
- The pages use relative URLs (`apps-seed/calendar/public/app.js#api/events`, `apps-seed/calendar/public/index.html#app.css`) because the app can be served under a path prefix (`src/api/routes/seeded-apps.ts#/d/`). A leading slash breaks them there.
- `respond` reads the event, then PATCHes the whole attendee list with the viewer's status changed (`apps-seed/calendar/google.mjs#sendUpdates=all`).
- Both pages post to the parent with target origin `*` (`apps-seed/todos/public/app.js#window.parent.postMessage(message, "*")`).
- The calendar page loads only its own stylesheet (`apps-seed/calendar/public/index.html#app.css`). Class names such as `inbox-notice`, `cron-segments`, `pane` and `btn` are defined again in `apps-seed/calendar/public/app.css#.inbox-notice`; they are not shared with the web UI.
- Event descriptions are shown as text: `apps-seed/calendar/public/app.js#descriptionText` parses the HTML and keeps only its text content.
- Lint and dead-code tooling know these paths by glob: browser globals for `apps-seed/*/public/**/*.js` (`eslint.config.mjs#apps-seed/*/public/**/*.js`) and knip entries `apps-seed/*/server.mjs` and `apps-seed/*/public/app.js` (`knip.json#apps-seed/*/server.mjs`). A seed laid out differently needs both updated.
