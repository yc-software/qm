# src/ratelimit: two model-spend gates, a rolling-window budget and per-scope daily/monthly caps

Covers: `src/ratelimit/`

Two independent ways to stop model spend. The budget tracker (`BudgetTracker`) sums estimated dollars per principal (the acting user id) and per tenant (under the key `@org`) over a rolling window; its limits are process settings. The spend limits (`createSpendLimits`) compare a scope's recorded spend for the current UTC day and month with caps an admin stores per scope (a `ScopeId` such as `personal:…`, `channel:…`, `org:…`). Example: an admin stores `{ dailyUsd: 20 }` on the org scope; a person whose personal scope stores nothing gets that as their cap, and once that personal scope's spend today reaches $20 the orchestrator refuses new turns there with `spendLimitRefusal` until the UTC day turns.

## Entry points

- `src/ratelimit/postgres-budget.ts#createPostgresBudgetTracker`: built once in `src/wiring.ts#createPostgresBudgetTracker(databaseUrl`, only when `BUDGET_USD_PER_WINDOW` or `ORG_BUDGET_USD_PER_WINDOW` is set (`src/config.ts#ORG_BUDGET_USD_PER_WINDOW`). With neither set there is no tracker: nothing is checked or recorded.
- `check` callers: turn admission (`src/core/orchestrator/admit.ts#admitAudienceAndBudget`, refusal "budget exceeded"); a steer under enforced security screening (`src/core/orchestrator.ts#over-budget`); every sandbox model route, which answers 429 (`src/api/routes/sandbox-model.ts#your model budget for this window is spent`).
- `record` callers, each with `src/ratelimit/budget.ts#estimateCostUsd`: the agent turn and the ambient should-respond check (`src/core/orchestrator.ts#deps.budget?.record`), compaction (`src/core/orchestrator/compaction.ts#deps.budget?.record`), the model security screen in enforce mode (`src/core/orchestrator/security-screen.ts#deps.budget?.record`), and sandbox chat completions billed to an org key (`src/api/routes/sandbox-model.ts#route.billing === "org_key"`). There is no other call site (grep of `src`, `plugins`, `cli`, `scripts`).
- `src/ratelimit/spend-limits.ts#createSpendLimits`: built in `src/core/orchestrator.ts#createSpendLimits({ orgId` when the session store has `spendReport`. Its `status(scope)` has one caller, `src/core/orchestrator/admit.ts#checkSpendLimit`, run in `handleTurn` with the turn's scope.
- `src/ratelimit/spend-limits.ts#spendLimitRefusal`: refusal text. `src/ratelimit/spend-limits.ts#spendLimitNote`: a line added to the turn's context whenever a cap applies, over or not (`src/core/orchestrator.ts#spendLimitNote(spendLimit)`).
- `src/ratelimit/spend-limits.ts#parseSpendLimit`: validates the body of the admin `spend-limit` resource (`src/api/routes/admin-resources.ts#id: "spend-limit"`).

## Can and can't

- Budget `check` order (`src/ratelimit/postgres-budget.ts#async check`): the principal's sum in the window against `limitUsd`; only if under, the `@org` sum against `orgLimitUsd`. An unset limit is `Infinity`. Both comparisons refuse at equality, so a limit of 0 refuses everything (`src/ratelimit/postgres-budget.ts#spentUsd >= limitUsd`).
- Budget limits and window come only from env at boot (`src/config.ts#BUDGET_WINDOW_MS`, default 86,400,000 ms). No admin setting or per-tenant value exists (grep of the checkout: only `src/config.ts` and `src/wiring.ts` read them). Sums are per tenant; every tenant gets the same limits.
- Budget cost is an estimate from input tokens only: `inputTokens / 1,000,000 × 5` (`src/model/pi-models.ts#DEFAULT_AGENT_INPUT_USD_PER_MTOK`). Output tokens, cache use and the model's price do not enter it. `estimateCostUsd` takes a rate argument; no caller passes one (grep of `src`, `plugins`, `cli`, `scripts`, `test`).
- `record` never throws: a failed write is reported with `reportFailure` and dropped (`src/ratelimit/postgres-budget.ts#budget: persist spend`). `check` does not catch; a query error rejects.
- Sandbox model requests relayed to the model gateway are checked against the budget but not recorded; only the org-key chat completion path records. Sandbox model routes do not consult spend limits (`src/api/routes/sandbox-model.ts#denied`).
- Spend limit lookup (`src/ratelimit/spend-limits.ts#effectiveLimit`): the scope's own stored limit, taken whole (no per-field merge with the org's); if none and the scope is personal, the org scope's limit as a per-person default (`orgDefault: true`). A non-personal scope with nothing stored has no cap. The org scope's limit is never compared with the sum over scopes.
- `status` returns `null` when no limit applies or the limit has neither field. `over` is `daily` when today's spend is at or above `dailyUsd`, else `monthly` when month-to-date spend is at or above `monthlyUsd`. Day and month are UTC (`src/ratelimit/spend-limits.ts#Date.UTC`).
- A stored `{}` means no cap there: a personal scope storing `{}` is not given the org default. `{ inherit: true }` parses to `null`, which deletes the stored row (`src/resolution/config-store.ts#setSpendLimit`).
- `parseSpendLimit` accepts numbers or numeric strings, finite and not negative; `undefined`, `null` and `""` leave a field unset; other keys are ignored.
- A failed `status` lookup is logged as `spend_limit_check` and the turn proceeds (`src/core/orchestrator/admit.ts#spend_limit_check`). A spend-limit refusal is audited as `spend_limit.refused` and carries `refusalKind: "model_budget"`; the budget tracker's refusal carries no `refusalKind`.

## State

- Table `budget_spend` (`db/schema.sql#CREATE TABLE public.budget_spend`): `tenant_id`, `principal_id`, `at` (epoch ms), `usd`. Durable. Each `record` inserts one row for the principal and one for `@org`, and deletes that key's rows older than the window (`src/ratelimit/postgres-budget.ts#DELETE FROM budget_spend`). Nothing else prunes it (grep of `src`, `plugins`, `cli`, `scripts`), so rows of a principal who stops spending stay.
- Spend limits own no table. Limits come from `getSpendLimit`, wired to `src/resolution/config-store.ts#getSpendLimitDurable` (table `spend_limit_configs`); spend comes from `src/sessions/session-spend.ts#async spendReport` rows of `{ scopeId, day, costUsd }`.
- In memory, per tenant, lost on restart: the month-to-date totals in `createSpendLimits`, reused for 60 s within the same UTC day and month (`src/ratelimit/spend-limits.ts#CACHE_MS`); concurrent callers share one in-flight report (`src/ratelimit/spend-limits.ts#state.inflight ??=`).

## Already here, don't rebuild

- Two mechanisms with similar names; `handleTurn` runs both. `BudgetTracker` (`deps.budget`): rolling window, per principal plus tenant total, estimated cost, limits from env, own table. `createSpendLimits`: UTC calendar day and month, per scope, recorded cost from the session store, limits set by an admin.
- A third "budget" that uses neither: `src/core/orchestrator/model-budget.ts#handleModelBudgetCap` answers the model provider's own budget error (`src/core/turn-error.ts#isModelBudget`).
- Human-readable cap text: `spendLimitRefusal` and `spendLimitNote`.
- The window default exists twice. `src/ratelimit/budget.ts#DEFAULT_BUDGET_WINDOW_MS` applies only when `windowMs` is omitted; the wired app always passes `config.budgetWindowMs` (`src/config.ts#budgetWindowMs: 86_400_000`).

## Files

| File                               | What it is                                                                                                                        |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `src/ratelimit/budget.ts`          | `BudgetTracker` interface (`check`, `record`), `DEFAULT_BUDGET_WINDOW_MS`, `estimateCostUsd`.                                     |
| `src/ratelimit/postgres-budget.ts` | `createPostgresBudgetTracker`: `check` and `record` over table `budget_spend`.                                                    |
| `src/ratelimit/spend-limits.ts`    | `createSpendLimits` (`status`), `parseSpendLimit`, `spendLimitRefusal`, `spendLimitNote`; types `SpendLimit`, `SpendLimitStatus`. |

## Tests

- `npm test` runs `scripts/run-pg-tests.mjs` (`package.json#run-pg-tests.mjs`). It needs a Postgres 16+ server it may create databases on (`DATABASE_URL`, default local) and gives each test file its own database (`scripts/run-pg-tests.mjs#QM_TEST_TEMPLATE_DATABASE`).
- `test/postgres-budget.test.ts`: spend is shared across tracker instances, trips at `limitUsd`, ages out of the window; no limit allows everything. Skips itself when `DATABASE_URL` is unset.
- `test/budget.test.ts`: the same tracker behaviours, the `@org` limit across principals, and a `buildApp` turn refused with "budget exceeded".
- `test/spend-limits.test.ts`: org default, own override, `{}` lifts it, totals re-read after 60 s and when the day turns, `parseSpendLimit`; one `buildApp` turn refused as `model_budget` before the model runs. It matches the wording of `spendLimitRefusal` and `spendLimitNote`; rewording them fails it.
- `test/tenant-caches.test.ts`: spend totals are cached per tenant.
- `test/sandbox-model.test.ts` passes hand-written objects as the `BudgetTracker`; a change to the interface must update them.

## Traps

- A cap of `0` is always over: the comparison is `spent >= limit` (`src/ratelimit/spend-limits.ts#spent.today >= limit.dailyUsd`). `parseSpendLimit` turns a whitespace-only string into `0`, because the blank check runs before the trim (`src/ratelimit/spend-limits.ts#raw === ""`).
- A body with a misspelled key parses to `{}`. Stored on a personal scope, that lifts the org default.
- Spend limits can lag by more than the 60 s cache. `spendReport` answers day-aligned ranges from the `session_spend_days` rollup (`src/sessions/session-spend.ts#session_spend_days`), refreshed by a 5-minute sweeper (`src/wiring.ts#spend:refresh`), and `createSpendLimits` does not read the report's `asOf`.
- `status` takes no tenant: its totals are keyed by the ambient tenant binding (`src/tenants/cache.ts#perTenant`). When a cap applies and no tenant is bound it throws `No tenant is bound to this work`; `checkSpendLimit` catches that and lets the turn through. `BudgetTracker` methods take the `Tenant` explicitly.
- When both caps are exceeded `over` is `daily`, so the refusal says it resets at midnight UTC although the monthly cap still blocks.
- A principal at their own budget limit is refused before the `@org` sum is read. When `check` allows, its `spentUsd` and `limitUsd` are the `@org` values, not the principal's.
- The `@org` row shares the `principal_id` column with real principals (`src/ratelimit/postgres-budget.ts#@org`).
- The orchestrator call sites fire `record` without awaiting it; only the sandbox route awaits. `record` writes the principal row and the `@org` row as two separate statements, not one transaction.
