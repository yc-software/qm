# src/suggestions: per-person suggested activities and to-dos, read from a nightly cron's replies, plus the org's starter seeds

Covers: `src/suggestions/`

Two services build short per-person lists for the web UI: suggested activities (starter prompts on the new-chat screen) and to-dos (work the person owes other people). Neither stores a list. Each creates one ordinary cron per person, owned by that person in their personal scope and with no destination, whose prompt asks the agent to reply with a JSON array (a "managed cron"). On each request the service takes the newest successful fire of that cron, parses the last agent reply in the fire's session, and drops what the person dismissed or closed. A per-person profile row holds the cron id, when the person last looked, and the dismissals. A third file validates and serves the organization's seeds: hand-written starter activities, shown while no generated list exists. Example: `POST /v1/suggested-activities` calls `get`; the first call for a person who has authored a turn creates the cron "Refresh my suggested activities", starts its first fire and returns the seeds with `pending: true`; a call after that fire ends returns the parsed list.

## Entry points

- `src/suggestions/activities.ts#createSuggestedActivityService`, built once in `src/wiring.ts#createSuggestedActivityService`. `get` serves `POST /v1/suggested-activities` (`src/api/routes/suggested-activities.ts#/v1/suggested-activities`); `dismiss` serves `src/api/routes/suggested-activities.ts#/v1/suggested-activities/dismiss`.
- `src/suggestions/todos.ts#createTodoService`, built in `src/wiring.ts#createTodoService`. `get` serves `GET /v1/todos`; `close` serves `POST /v1/todos/:id` (`src/api/routes/todos.ts#/v1/todos/:id`).
- `manages` and `skipFire` of both services are called by the scheduler through `src/wiring.ts#managedCronServices`. `skipFire` is asked before a scheduled fire (`src/cron/scheduler.ts#deps.skipFire`). A cron that `manages` claims fires with `modelAccount: "company"` (`src/cron/scheduler.ts#deps.managedByQm`); nothing else reads `manages` (grep of `src`, `plugins`, `cli`), and no code hides the cron from its owner.
- `src/suggestions/company-seeds.ts#parseActivitySeeds`: validator of the org-only admin resource `activity-seeds` (`src/api/routes/admin-resources.ts#activity-seeds`).
- `src/suggestions/company-seeds.ts#starterActivities`: called by the activities POST route and by `GET /v1/web/me` (`src/api/routes/web-me.ts#starterActivities`). Returns the org seeds when set, else the caller's `fallback` (the parsed `WEB_UI_SUGGESTED_ACTIVITIES`, `src/api/routes/web-me.ts#WEB_UI_SUGGESTED_ACTIVITIES`).

## Can and can't

- The activities routes get the service only when `SUGGESTED_ACTIVITIES_ENABLED` and `BACKGROUND_WORK_ENABLED` are both on (both default true; `src/wiring.ts#config.suggestedActivitiesEnabled && config.backgroundWorkEnabled`); otherwise both POST routes answer 404. The routes are the only callers of `get` and `dismiss` (grep of `src`, `plugins`, `cli`, `scripts`), so nothing outside tests reaches their `!deps.enabled` branches. With the switch off, the part that still runs is `skipFire`, which skips the scheduled fires of crons created earlier (`src/suggestions/activities.ts#suggested activities are turned off`).
- To-dos has no switch of its own. Its routes answer 403 `feature_disabled` to a signed-in person without the `inbox_loops` flag (`src/api/routes/loops.ts#forInboxLoopsPeople`) and 404 when `BACKGROUND_WORK_ENABLED` is off (`src/wiring.ts#config.backgroundWorkEnabled ? { todos }`).
- Activities creates no profile and no cron for a person who has authored no user turn; `get` returns the first five seeds (`src/suggestions/activities.ts#personHasAuthoredTurns`). To-dos creates both on the first `get` (`src/suggestions/todos.ts#putIfAbsent`).
- An activity result is accepted only from a fire with status `ok` whose session is in the owner's personal scope and has the fire's `threadRef`, and whose last agent reply parses to 3 to 5 activities (`src/suggestions/activities.ts#latestResult`). The newest such fire among the last 10 wins; only the last 20 items of its session are searched. The reply must be the bare JSON array. Parse rules (lowercase slug id of at most 64 characters, title at most 65, prompt at most 1200, valid icon, unique ids): `plugins/chassis/src/suggested-activities.ts#parseSuggestedActivities`.
- A to-do result is accepted under the same fire and session rules when the reply is a JSON array (empty allowed) whose entries have non-empty `id`, `title`, `prompt`, `source`, a valid `icon` and unique ids (`src/suggestions/todos.ts#todoList`). The 30-item cap and the length limits exist only as prompt text (`src/suggestions/todos.ts#MAX_TODOS`).
- `get` starts a fire with `scheduler.runNow` only when no fire among the last 10 is running, the cron is enabled, the accepted result is absent or older than 4 hours, and no such refresh was claimed in the last 4 hours (`src/suggestions/activities.ts#lastBootstrapAt`, `src/suggestions/todos.ts#lastRefreshAt`). The call that creates the cron meets these conditions, so it starts the first fire.
- Activities also starts one fire per batch of dismissals: when no fire is running, the cron is enabled and the newest dismissal is later than the newest fire, on a call that is not a `poll` or that carries `refresh` (`src/suggestions/activities.ts#dismissalRefreshAt`).
- `skipFire` skips a scheduled fire while the person has not looked since the newest fire (`src/suggestions/activities.ts#no new sessions opened since the last refresh`, `src/suggestions/todos.ts#to-dos not opened since the last refresh`). It is not asked for `runNow` fires.
- The cron fires nightly at hour 2 (activities) or 3 (to-dos), at a minute hashed from the principal id (`src/cron/managed.ts#nightlyAt`), in the profile's timezone. The timezone is written only when the profile is created; a later call with another timezone changes neither the profile nor the cron.
- The cron prompt is rewritten on `get`, `dismiss` and `close` when the seeds, the deployment guidance, the dismissals or the closed items changed, but only while the cron still carries a managed prompt: activities accepts the stored `managedAction` or any text starting with `managedPrefix` (`src/suggestions/activities.ts#managedPrefix`); to-dos requires equality with `managedAction` (`src/suggestions/todos.ts#syncAction`). A prompt edited by hand is left alone.
- `dismiss` needs an existing profile and an id found in the latest accepted list or in the seeds stored by the last `get`; it keeps the last 30 dismissals (`src/suggestions/activities.ts#MAX_DISMISSED`). `close` needs an id in the latest accepted to-do list; the route limits the status to `done` or `dismissed`.
- Org seeds: strict objects; `activities` plus per-app lists under `apps`; ids of 1 to 64 characters, unique across both; non-empty title and prompt; valid icon; `source` only on `activities` entries; `replaces` only on `apps` entries and naming an id in `activities` (`src/suggestions/company-seeds.ts#seedsSchema`).

## State

- `suggested_activity_profiles` (`src/wiring.ts#suggested_activity_profiles`, table `db/schema.sql#CREATE TABLE public.suggested_activity_profiles`): one `SuggestedActivityProfile` per principal id: `cronId`, `arming`, `timezone`, `lastSeenAt`, `lastBootstrapAt`, `dismissalRefreshAt`, `managedAction`, `seeds`, `dismissed`. Written only by the activities service. Memory tidy reads its `timezone` (`src/wiring.ts#suggestedActivityProfiles.get(principalId)`).
- `todo_profiles` (`src/wiring.ts#todo_profiles`, table from `db/migrations/0026-todo-profiles.sql#todo_profiles`): one `TodoProfile` per principal id: `cronId`, `arming`, `timezone`, `lastSeenAt`, `lastRefreshAt`, `managedAction`, `closed`. `closed` is never trimmed; the last 50 entries go into the prompt (`src/suggestions/todos.ts#CLOSED_IN_TASK`).
- One cron per person per service, titled "Refresh my suggested activities" or "Refresh my to-dos". The lists exist only as agent replies in the fire sessions' transcripts.
- Settings: `SUGGESTED_ACTIVITIES_ENABLED` (`src/config.ts#SUGGESTED_ACTIVITIES_ENABLED`), `SUGGESTED_ACTIVITIES_CONTEXT` (deployment guidance placed in the activities prompt, `src/config.ts#SUGGESTED_ACTIVITIES_CONTEXT`), and the org's seeds, read through `src/resolution/config-store.ts#getActivitySeeds`.
- No in-process cache or timer.

## Already here, don't rebuild

- One cron per key, created once even under concurrent first calls: `src/cron/managed.ts#claimManagedCron`; `src/cron/managed.ts#personalManagedProfile` recognizes that cron later. Memory tidy is the third user (`src/memory/tidy.ts#claimManagedCron`). Another list of this kind needs `manages` and `skipFire` and a place in `src/wiring.ts#managedCronServices`.
- Icon check (one emoji or a built-in icon name): `plugins/chassis/src/suggested-activities.ts#validIcon`.
- Two parsers of activity lists. `plugins/chassis/src/suggested-activities.ts#parseSuggestedActivities` has the slug and length rules and is used for the `WEB_UI_SUGGESTED_ACTIVITIES` value, for agent replies, and by the web client on the route's response. `src/suggestions/company-seeds.ts#parseActivitySeeds` (zod) is for admin-set seeds: it also allows `source`, `apps` and `replaces`, and has no slug rule and no title or prompt length cap.

## Files

| File                               | What it is                                                                                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/suggestions/activities.ts`    | Suggested-activity service and its cron prompt. Exports `createSuggestedActivityService`, `ACTIVITY_FIELDS`, `SuggestedActivityProfile`, `SuggestedActivityResult`. |
| `src/suggestions/company-seeds.ts` | Org seed validation and lookup. Exports `parseActivitySeeds`, `starterActivities`.                                                                                  |
| `src/suggestions/todos.ts`         | To-do service, its cron prompt and reply schema. Exports `createTodoService`, `Todo`, `TodoStatus`, `TodoProfile`.                                                  |

## Tests

- Both service tests need a real Postgres: `node scripts/run-pg-tests.mjs test/suggested-activities.test.ts test/todos.test.ts` (`scripts/run-pg-tests.mjs#QM_TEST_TEMPLATE_DATABASE`). They run the real scheduler, cron store and session store with an injected clock and a stubbed turn runner that appends a canned reply.
- `test/suggested-activities.test.ts`: one destination-less personal cron per person, also under concurrent first calls; results read only from the fire's own session and scope; the 4-hour refresh; one refresh per batch of dismissals; `skipFire`; seed fallback; a 3-item reply is served and a 2-item reply is not; prompt sync and kept hand edits.
- `test/todos.test.ts`: the first `get` creates one nightly cron and starts a fire; stale refresh; closed items stay hidden and reach the next prompt; a hand-edited prompt is left alone; another person cannot close.
- `test/suggested-activities.test.ts` asserts on prompt and reason wording: the phrase `past conversations and unfinished work`, the text `No special deployment context.`, and both `skipFire` reason strings.
- `test/web-me.test.ts` pins seed validation through the `activity-seeds` resource, including the error path format `seeds.activities.1.icon`.
- The to-do routes are tested only for the flag refusal (`test/inbox-loops-browser.test.ts`); no test in `test/` or `plugins/*/test` calls them with the flag on.

## Traps

- `get` is not a read. A call may create the profile and the cron, stores the current seeds in the profile (activities), may rewrite the cron prompt, and may start a fire.
- A deleted cron is never recreated: the profile keeps its `cronId`, so activities serves seeds and to-dos an empty list from then on. An archived cron gives the same answers. A disabled cron still serves its last result but gets no refresh. The scheduler itself deletes the cron when a fire reports that the owner left and disables it on an authorization failure (`src/cron/scheduler.ts#outcome.ownerLeft`).
- Skipped fires are stored as fire rows with status `silent` (`src/cron/scheduler.ts#status: "silent"`) and count toward the 10 fires scanned. After ten fires without an accepted result the earlier list is out of reach: `get` serves seeds (to-dos: nothing) until a new fire succeeds.
- Org seeds pass a looser check than the one the web client applies to the activities response (`plugins/web-ui/src/generated-activities.ts#parseSuggestedActivities`). A seed whose id is not a lowercase slug, or whose title or prompt is longer than 65 or 1200 characters, makes the client reject the whole response.
- Once org seeds are set, `starterActivities` ignores the env fallback, even when the org's `activities` list is empty.
- `src/suggestions/activities.ts#ACTIVITY_FIELDS` is also interpolated into the meeting write-up prompt (`src/api/routes/meetings.ts#ACTIVITY_FIELDS`); editing it changes that prompt.
- `poll: true` keeps `get` from updating `lastSeenAt` and, without `refresh`, from starting a dismissal refresh. The 4-hour refresh still runs on a poll.
- `VISIBLE_COUNT` (3) is only the smallest accepted result. `get` returns every undismissed activity of the result and does not top it up from seeds, so the list can be shorter than 3.
- A closed to-do id stays hidden for good. A dismissed activity id is hidden only while it is among the last 30 dismissals.
- The activities `get` takes a `Tenant` first and throws on an invalid timezone (`src/suggestions/activities.ts#new Intl.DateTimeFormat`); the to-do `get` does neither. Both routes validate the timezone before calling.
- `owned`, the fire scan (`latestResult` in activities, `latest` in to-dos), `REFRESH_AFTER_MS`, `manages` and `skipFire` are written once per service file. A rule changed in one file does not change the other.
- `parseSuggestedActivities` names `WEB_UI_SUGGESTED_ACTIVITIES` in its error whatever it was parsing.
