# src/decisions: classifier rules that route, check and steer a turn

Covers: `src/decisions/`

A decision rule asks a classifier model one multiple-choice question about a turn at a fixed point (a hook) and applies the action of the option the classifier rates most probable. A decision provider says where the classifier is reached and which wire protocol it speaks. Both are saved org-wide through the `decisions` admin resource (`src/api/routes/decisions-resource.ts#decisionsResource`), the only caller of the store's write methods (grep of `src`, `plugins`, `cli`, `scripts`). Three hooks are live: `turn_start` (keep, switch the model, or switch the persona), `turn_end` (keep the draft reply, or send the agent back with a message) and `steer` (decide mid-turn whether to choose guardrails, which are short rules appended to tool results). Example: at `turn_start`, `src/decisions/hooks.ts#createDecisionHooks` loads the tenant's active rules for the hook, sends their questions and a text description of the turn to the provider, settles each rule on an option, writes one `decision.classify` audit event per rule and returns the results of enforcing rules, most confident first.

## Entry points

- `src/decisions/hooks.ts#createDecisionHooks`: built once in `src/wiring.ts#createDecisionHooks(decisions`; returns `decide(hook, describe, turn)`.
- `src/decisions/hooks.ts#turnStartOnce`: wraps `decide` per turn (`src/core/orchestrator.ts#turnStartOnce(`); runs `turn_start` at most once and yields `[]` on error. The first result with a `persona` goes to `src/personas/persona-service.ts#routedPersonaTurn`, the first with a `runtime` to `routeTurnRuntime`.
- `src/decisions/hooks.ts#routeTurnRuntime`: called from `src/wiring.ts#routeTurnRuntime(`; resolves the rule's runtime and reports `routedBy` only when the model differs from the one the turn would have used.
- `src/decisions/hooks.ts#createReplyCheck`: wired at `src/wiring.ts#createReplyCheck(decisions, decide)`. Returns nothing when no `turn_end` rule is active, otherwise `{ enforce, check }`. The agent acts on a verdict at `src/agent/agent-run.ts#turn.checkReply`.
- `src/decisions/steer.ts#createSteering`: wired at `src/wiring.ts#createSteering(decisions, decisionBackend`; called per turn at `src/core/orchestrator.ts#reviewGate ? deps.steer : undefined` with candidates from `src/decisions/steer.ts#skillGuardrails`.
- `src/decisions/steer.ts#steeringCheckpoints`: one per agent run (`src/agent/agent-run.ts#steeringCheckpoints(turn.steer`). `start` runs when a user or steered message lands (`src/agent/agent-run.ts#entry.ref.steering?.start()`) and before each wrapped tool call; `take` runs after it (`src/agent/agent-tools/wrappers.ts#withSteering`), and the wrapper appends the note to the tool result and its guide ids to `details.guides`.
- `src/decisions/providers.ts#createDecisionBackend`: the HTTP client for all hooks (`src/wiring.ts#createDecisionBackend({`). `scripts/steering-bench.ts#createDecisionBackend({` builds its own.
- `src/decisions/store.ts#createPostgresDecisionStore`: `src/wiring.ts#createPostgresDecisionStore(databaseUrl)`.
- `src/decisions/decisions.ts#parseDecisionProvider`, `src/decisions/decisions.ts#parseDecisionRule`, `src/decisions/decisions.ts#decisionCatalog`: validation and the catalog for the admin resource.

## Can and can't

- Can't: save a rule on `user_input`, `tool_response` or `goal_check`. `src/decisions/decisions.ts#DECISION_HOOK_POINTS` declares them, the parser rejects them (`src/decisions/decisions.ts#is not available yet`), and no production code runs them (the only `runHook` callers pass `turn_start`, `turn_end` or `steer`; grep of `src`, `plugins`, `cli`, `scripts`).
- Modes are `off`, `observe`, `enforce`; a `steer` rule can only be `enforce` (`src/decisions/decisions.ts#modes: ["enforce"]`). Callers get results of `enforce` rules only; `observe` rules still run and are audited (`src/decisions/hooks.ts#decisions: observe-only rules`).
- Actions per hook are fixed: `turn_start` keep, use_runtime, use_persona; `turn_end` keep, retry, prod; `steer` keep, select. `use_runtime` needs a `runtime` whose `modelId` is in the set the caller passes (the admin resource passes `src/api/routes/decisions-resource.ts#selectableBaseModels`); `use_persona` needs a persona id or `*`; `retry` and `prod` need a message (`src/decisions/decisions.ts#parseDecisionRule`). The classifier model name (`model.model`) is only checked for being non-empty.
- Limits: 2 to 8 options per rule (`src/decisions/decisions.ts#MAX_OPTIONS`); option description and message at most 500 characters each (`src/decisions/decisions.ts#MAX_TEXT_CHARS`); at most 32 rules that are not `off` (`src/decisions/decisions.ts#MAX_RULES`) with 16,000 characters of questions and option descriptions between them (`src/decisions/decisions.ts#MAX_RULE_TEXT_CHARS`); at most 100 stored rules and 20 providers per tenant (`src/decisions/store.ts#MAX_STORED_RULES`, `src/decisions/store.ts#MAX_PROVIDERS`); state text is cut at 8,000 characters (`src/decisions/decisions.ts#MAX_STATE_CHARS`); a classifier response over 1,000,000 bytes is an error (`src/decisions/providers.ts#MAX_RESPONSE_BYTES`).
- Can't: have two enforcing rules on one hook that can both produce the same non-keep action (`src/decisions/decisions.ts#checkRuleSet`, run inside the save transaction).
- `onError` must name one of the rule's options, not the wildcard persona option, and for `turn_end` and `steer` a `keep` option (`src/decisions/decisions.ts#a classifier failure must not change the turn`). On any classifier failure the rule settles on `onError` with `error` set (`src/decisions/decisions.ts#export function settle`).
- Time limits: a hook call aborts after 5 s or when the turn is cancelled (`src/decisions/hooks.ts#HOOK_TIMEOUT_MS`); guardrail selection after 30 s (`src/decisions/steer.ts#SELECT_TIMEOUT_MS`); a tool call waits at most 15 s, and only for a selection that has started (`src/decisions/steer.ts#WAIT_MS`).
- Provider: either no `baseUrl` and no `credential`, or both. With neither, requests go to the model gateway and fail when none is configured (`src/decisions/providers.ts#no model gateway is configured`). With both, the credential must exist, be enabled and be for the same host as `baseUrl` (`src/decisions/providers.ts#is missing or disabled`). Redirects are errors (`src/decisions/providers.ts#redirect: "error"`).
- Can't: use a credential supplied by the deployment. The admin resource refuses it at save (`src/api/routes/decisions-resource.ts#is supplied by this deployment for the broker only`) and the wired resolver returns nothing for it, or for any credential when there is no keychain (`src/wiring.ts#nonDeploymentCredential(await serviceCreds`).
- Can't: reach a `baseUrl` on a private network address, unless its origin is listed in `PRIVATE_NETWORK_ALLOWED_ORIGINS`; loopback, link-local and metadata addresses are never allowed (`src/decisions/providers.ts#publicFetch`, enforced in `src/util/network.ts#createPublicFetch`, configured at `src/wiring.ts#configurePublicFetch(config.privateNetworkAllowedOrigins)`). Gateway requests are not checked this way.
- Can't: save a rule that names a provider that is not stored (`src/api/routes/decisions-resource.ts#store.providers(tenant, [named])`, `db/schema.sql#decision_rules_provider_id_fkey`), or remove a provider a rule still names (`src/decisions/store.ts#is still used by a rule`).
- Persona routing at `turn_start` is skipped for external and ambient turns and when the request already names a persona (`src/core/orchestrator.ts#external || ambientTurn || input.personaId || !deps.personas || !turnDecisions`).
- The reply check is not built for automated or session turns (`src/core/orchestrator.ts#automatedTurn || sessionTurn ? undefined : deps.replyCheck`). A verdict changes the reply only when some `turn_end` rule is `enforce`; otherwise the check runs after the reply, for the audit only (`src/core/orchestrator/reply-check.ts#replyCheck.check`).
- Steering runs only when the orchestrator's review gate is on: auto-pilot, a signing secret, an API base URL and feature flags are configured, and the `auto_pilot` flag is on for the actor (`src/core/orchestrator.ts#deps.autoPilot && deps.signingSecret && deps.apiBaseUrl && deps.featureFlags`). With no saved `steer` rule it uses the built-in rule, and only when the model gateway maps the utility model (`src/wiring.ts#builtInSteerRule(model)`); otherwise `createSteering` returns nothing. A guardrail is picked when the classifier gives `yes` at least 0.9 (`src/decisions/steer.ts#PICK_AT`).

## State

- Table `decision_providers` (`db/schema.sql#CREATE TABLE public.decision_providers`): id, protocol, optional base URL and credential slug, per tenant. Written by `saveProvider`, `removeProvider`.
- Table `decision_rules` (`db/schema.sql#CREATE TABLE public.decision_rules`): one row per rule, options as JSON. Every write takes `src/decisions/store.ts#LOCK TABLE decision_rules`, so the rule-set check and the write are one step.
- In memory only: a 10 s per-tenant cache of providers and of active rules per hook (`src/decisions/store.ts#CACHE_MS`, keyed by `src/tenants/cache.ts#tenantKeyed`). A write clears the cache of the process that made it; other processes see the change when their entry expires. `rules(tenant)` without a hook is not cached and includes `off` rules.
- Audit events: `decision.classify` per rule result (`src/decisions/hooks.ts#auditDecision`) and `steering.select` per guardrail selection (`src/decisions/steer.ts#steering.select`).
- Steering keeps no record of its own. What was already shown is read back from `details.guides` on the agent session's messages (`src/agent/pi-messages.ts#guidesOf`): the marker `guardrails chosen` (`src/decisions/steer.ts#const CHOSEN`) and one `guardrail <id>` per pick.
- Guardrail source: file `generic-guardrails.md` of the skill named `auto-pilot`, as resolved for the turn (`src/decisions/steer.ts#const PACK`).

## Already here, don't rebuild

- Running a set of rules: `src/decisions/decisions.ts#export async function runHook` groups rules by provider and model (`src/decisions/decisions.ts#classifierKey`) into one request each and settles every rule.
- Four wire protocols in `src/decisions/providers.ts#const PROTOCOLS`: `decisions`, `systemone`, `chat-json` (any chat model in JSON mode) and `chat-completions`. Probabilities are validated and normalized to sum to 1 in `src/decisions/providers.ts#function normalize`.
- State text per hook: `src/decisions/hooks.ts#turnStartState`, `src/decisions/hooks.ts#turnEndState` (with counts from `src/decisions/hooks.ts#replyFacts`).
- A wildcard persona option becomes one option per persona the `personas` callback returns: `src/decisions/decisions.ts#expandPersonaRule`.
- Guardrail markdown (a level-3 heading `id title (severity)`, then a paragraph with `Applies to:`, `Do:`, `Never:` lines): `src/decisions/steer.ts#parseGuardrails`. Entries that break the shape are dropped without an error.
- Scoring steering against a real classifier on the cases in `scripts/steering-bench/cases.json`: `npm run bench:steering` (`package.json#bench:steering`, `scripts/steering-bench.ts#createSteering(`).
- Lookalike: `src/security/security-screener.ts#SecurityScreenHook` also uses the names `user_input` and `tool_response`. That screener, not a decision rule, classifies inbound text and tool output.
- Lookalike: `src/decisions/decisions.ts#asError` and `src/decisions/decisions.ts#errorChain` are local to this directory (no importer outside it; grep of `src`, `plugins`, `cli`, `scripts`, `test`). The rest of the repo uses `src/util/errors.ts#export function asError`.
- Lookalike: the guardrail pack has two readers. Steering reads the copy in the turn's resolved `auto-pilot` skill; the auto-pilot reviewer reads the seed file by path (`src/auto-pilot/review.ts#const GENERIC_GUARDRAILS`).

## Files

| File                         | What it is                                                                                                                               |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `src/decisions/decisions.ts` | Types, hook table, rule and provider validation, `checkRuleSet`, `settle`, `runHook`, persona wildcard expansion.                        |
| `src/decisions/hooks.ts`     | `createDecisionHooks`, `createReplyCheck`, `turnStartOnce`, `routeTurnRuntime`, state text builders, `auditDecision`.                    |
| `src/decisions/providers.ts` | `createDecisionBackend`: endpoint and auth resolution, the four protocols, response parsing.                                             |
| `src/decisions/steer.ts`     | Guardrail steering: `createSteering`, `steeringCheckpoints`, `parseGuardrails`, `skillGuardrails`, the built-in steer rule and provider. |
| `src/decisions/store.ts`     | `createPostgresDecisionStore`: providers and rules in Postgres with a short cache.                                                       |

## Tests

- `npm test` runs `node scripts/run-pg-tests.mjs test/*.test.ts` and needs a Postgres it may create databases on (`scripts/run-pg-tests.mjs#set DATABASE_URL to a Postgres 16+ server`).
- `test/decision-rules.test.ts`: stub backends, a recording `fetch` and one loopback HTTP server, no database. Pins parsing per hook, one enforcing rule per action, URL, headers and body of each wire protocol, the private-address refusal, observe rules audited without blocking, the reply check, wildcard expansion. It asserts on lines of the `turnStartState` and `turnEndState` text and on `replyFacts` output; rewording them fails it.
- `test/postgres-decisions.test.ts`: the store against real Postgres; skipped when `DATABASE_URL` is unset (`test/postgres-decisions.test.ts#set DATABASE_URL`).
- `test/steering.test.ts`: pure unit. Asserts that the seed pack parses to exactly 43 guardrails (`test/steering.test.ts#assert.equal(pack.length, 43)`), so adding or removing one in `skills-seed/auto-pilot/generic-guardrails.md` fails it. Also asserts the note's opening words and matches on the question wording `guardrail <id>,`.
- `test/steering-bench.test.ts`: bench cases name only guardrails in the pack; scoring of wrong and missed picks.
- `test/decision-rules.test.ts` exercises `runHook` with hand-built `tool_response` and `goal_check` rules that the parser refuses (`test/decision-rules.test.ts#hook: "goal_check"`); no other code runs decision rules on those hooks.

## Traps

- `runHook` returns a `decisive` result that only `test/decision-rules.test.ts` reads (grep of the whole checkout). `createDecisionHooks` returns all enforcing results sorted by confidence, and callers take the first one carrying a `runtime`, a `persona`, or a `retry` or `prod` action.
- `turnStartOnce` keeps its results for the whole turn, and the orchestrator hands the same function to every agent segment (`src/core/orchestrator.ts#turnStart: turnDecisions`), so a `use_runtime` result is applied again on each segment.
- `use_runtime` models are checked at save only. `routeTurnRuntime` swallows a failure of `requested` but not of `route`; the wired `route` throws for a model that is no longer approved (`src/agent/runtime-choice.ts#is not approved`).
- An `observe` rule that shares provider and model with an enforcing rule of the same hook runs in the awaited request (`src/decisions/hooks.ts#const awaited`). The other `observe` rules run in the background, are not cancelled with the turn, and still time out after 5 s.
- The built-in provider `steer-gateway` (`src/decisions/steer.ts#STEER_GATEWAY_PROVIDER`) is looked up after the tenant's stored providers, so a stored provider with that id replaces it (`src/decisions/providers.ts#opts.builtIn`).
- Guardrail selection always uses the model of the first steer rule (`src/decisions/steer.ts#rules[0]!.model`). When the messages hold no `guardrails chosen` marker yet, selection runs without asking the steer rule.
- A failed or empty selection still returns the `guardrails chosen` marker, so it is not retried until the steer rule answers `select`.
- The `chat-completions` protocol posts to `/chat/completions` with an empty `messages` array and the questions in a `typesafe` field. `chat-json` is the one that sends ordinary system and user messages.
- A rule whose wildcard expansion leaves fewer than two options is dropped for that call with no audit event (`src/decisions/decisions.ts#Object.keys(options).length >= 2`). Expansion is not capped at 8 options.
- An option description over 500 characters is rejected with the message `description is required` (`src/decisions/decisions.ts#description is required`).
