# src/tenants: binding work to a tenant, per-tenant caches and settings, tenant creation

Covers: `src/tenants/`

A tenant is one workspace's partition of the database: a row in `tenants` with a lowercase-UUID id and a `settings` JSON object. Code says which tenant a piece of work belongs to by running it inside `withTenant(id, fn)`. The binding follows the async call chain (`plugins/chassis/src/tenant.ts#AsyncLocalStorage`), the Postgres pool sends it with each query (`src/persistence/pg-pool.ts#qm.tenant_id`), and SQL reads it back with `qm_bound_tenant()` (`db/schema.sql#qm_bound_tenant`). This directory re-exports that binding and adds: the boot tenant (the only tenant, when `tenants` has exactly one row), per-tenant in-process caches and load hooks, helpers that take background work from "rows claimed across all tenants" to "work bound to each row's tenant", lookups from an external key to a tenant, the tenant settings schema and its readers, the operator CLI, and self-serve workspace creation. Example: a sweeper calls `claimThenBind(claim, work)`; `claim` returns `(tenantId, id)` pairs from a SQL function, and `work` runs once per pair inside `inTenant`, which binds the tenant and runs its load hooks first.

## Entry points

- `src/tenants/context.ts#currentTenant`: the bound tenant id; throws `No tenant is bound to this work` when there is none. The file re-exports `withTenant`, `withoutTenant`, `boundTenant`, `ambientTenant`, `explicitTenantId`, `pinTenant`, `isTenantId` and the `Tenant` token class from `plugins/chassis/src/tenant.ts#withTenant`.
- Boot: `src/tenants/boot.ts#bindBootTenant` runs once at process start with `readBootTenant` (`src/start.ts#bindBootTenant`, `src/runs/worker-main.ts#bindBootTenant`). From then on `bootTenant()` returns that id or `undefined`, and `tenancyBooted()` is true. `inBootTenant(id, fn)` runs `fn` bound to `id`, or calls `fn(undefined)` when `id` is `undefined`.
- `src/tenants/claim.ts#inTenant`: binds a tenant, awaits `loadTenant()`, then runs the callback with the `Tenant` token. HTTP requests that resolve to a tenant enter through it (`src/api/request-tenant.ts#withRequestTenant`, `src/api/inbound-tenant.ts#withInboundTenant`); so do chat surfaces and sweepers.
- `src/tenants/claim.ts#claimRows`, `src/tenants/claim.ts#claimThenBind`, `src/tenants/claim.ts#claimThenLoad`: cross-tenant background work, used by stores and sweepers across `src/`.
- `src/tenants/cache.ts#onTenantLoad` registers a loader; `src/tenants/cache.ts#loadTenant` runs every registered loader once per tenant, again after a load that failed, and again in the background for a loader registered with a refresh interval. Loaders are registered in `src/wiring.ts#stopTenantLoad` (configuration, models, identity), `src/wiring.ts#stopSettingsLoad` (`loadTenantSettings`, with a 30 s refresh) and `src/mcp/mcp-tool-service.ts#stopWarming`.
- `src/tenants/lookup.ts#tenantLookup`: built in one place, `src/sessions/postgres-session-store.ts#tenantLookup(db)`, and reached as `sessions.tenantLookup` or `app.tenantFor` (`src/api/app.ts#tenantFor`). `tenantFor(key, value)` calls the SQL function `qm_tenant_for_<key>`; the keys are `src/tenants/lookup.ts#TenantKey`. Routes name a key with `src/api/routes/route.ts#KeyedTenant`. `slack_app` takes a persona id or `base` and finds the tenant holding that installation row. `sandbox` takes a computer id and finds the tenant holding its `sandbox_resources` row.
- Settings readers: `src/tenants/settings.ts#tenantSettings` and `src/tenants/settings.ts#loadedTenantSettings` (sync, bound tenant), `src/tenants/settings.ts#tenantAllowsEmail`, `src/tenants/settings.ts#tenantAppHandle`, `src/tenants/settings.ts#assertAppLabelFits`.
- CLI: `qm tenant …` (`cli/src/cli.ts#case "tenant"`) spawns `scripts/tenant.ts`, which calls `src/tenants/operator.ts#runTenantCommand` against `DATABASE_URL`. Commands: `create [--brand-name]`, `list`, `settings set <tenant> <key> <json>`, `members add <tenant> <email> [--admin]` (`src/tenants/operator.ts#TENANT_USAGE`).
- Self-serve: `src/tenants/self-serve.ts#createSelfServe`, wired in `src/wiring.ts#createSelfServe` only when `WORKSPACE_PROVISIONER_URL` is set (`src/config.ts#WORKSPACE_PROVISIONER_URL` holds its start-up conditions). Its `workspace(issuer, subject, org)` is called by the route `src/api/routes/auth-broker.ts#/v1/auth/broker/self-serve`.
- `src/tenants/external-org.ts#externalOrgId`: the org identifier given to external services for the bound tenant; used for Composio user ids (`src/api/routes/composio.ts#composioUserIds`).

## Can and can't

- `allowGuestActions` is an optional boolean for apps, app sharing and tasks in signed partner guest chats, off by default (`src/tenants/settings.ts#allowGuestActions`). Set it with `qm tenant settings set <tenant> allowGuestActions true` after upgrading every reader of the strict settings schema. Clear it before rolling back.

- Binding rules (id shape, token minting, `pinTenant`) are in `plugins/chassis/INDEX.md` (Can and can't).
- A `Tenant` token can be used with no tenant bound or with its own tenant bound; inside another tenant's binding `explicitTenantId` throws (`plugins/chassis/src/tenant.ts#used an explicit token for tenant`).
- The boot tenant exists only when `tenants` held exactly one row at process start (`db/schema.sql#qm_boot_tenant`). It is read once; rows added later do not change `bootTenant()` until restart.
- `claimRows` runs the SQL function it is given by name and returns `(tenant_id, id)` rows. The name is quoted as one identifier (`src/tenants/claim.ts#escapeIdentifier(name)`), so it must be the exact, case-sensitive name of a function on the search path; a schema-qualified name does not resolve.
- Tenant settings accept only the keys in `src/tenants/settings.ts#tenantSettingsSchema`; the schema is strict, so an unknown key fails parsing. `settings set` validates the one key it writes and removes the key when the JSON value is `null` (`src/tenants/operator.ts#settingValue`).
- The CLI needs the database owner login (`scripts/tenant.ts#database owner login`). An app login set up by `src/persistence/app-role-grants.ts#grantAppRole` cannot insert, update or delete `tenants` rows (`src/persistence/app-role-grants.ts#REVOKE INSERT, UPDATE, DELETE, TRUNCATE`) and can select only the bound tenant's row (`db/schema.sql#tenant_isolation ON public.tenants`). Outside `src/tenants/operator.ts`, code changes `tenants` only through SQL functions such as `db/schema.sql#qm_set_tenant_handle`.
- `sandboxBackend` and `sandboxScopeBackends` accept only `sprites`, `modal`, `superserve` (`src/tenants/settings.ts#sandboxBackend`).
- `tenantAllowsEmail` returns `undefined` when the tenant has no `allowedEmails`, otherwise whether the address or its `@domain` is listed (`src/tenants/settings.ts#tenantAllowsEmail`).
- App handle: 2 to 61 characters, lowercase letters, digits and hyphens, not starting or ending with a hyphen, not a reserved word (`plugins/chassis/src/dns-label.ts#APP_HANDLE_MAX`, `src/tenants/app-handle.ts#RESERVED_APP_HANDLES`). The app's DNS label `<handle>-<app name>` must fit in 63 characters; the check passes when the tenant has no handle (`src/tenants/app-handle.ts#appLabelLimitError`).
- `members add` upserts the email into `directory_members` as an `internal` member and, with `--admin`, adds an `org_admin` grant on the org scope (`src/tenants/operator.ts#addTenantMember`). The org is `ORG_ID` from the CLI's own environment, or `default-org` when unset (`src/config.ts#DEFAULT_ORG_ID`).
- Self-serve `workspace` finds or creates the tenant for an external `(issuer, org id)` and calls the provisioner until it has answered once. It throws `AdminError` 403 when the process has a boot tenant or `tenants` is empty, 400 for an invalid subject (`src/admin/admin-service.ts#invalid trusted subject`), 503 when the workspace is provisioned but not serving, 502 when the provisioner call fails (`src/tenants/self-serve.ts#self-serve workspaces need a multitenant deployment`, `src/tenants/self-serve.ts#this workspace is switched off`, `src/tenants/self-serve.ts#the new workspace could not be set up`). It adds no member or grant; the route does that (`src/api/routes/auth-broker.ts#provisionSelfServe`).
- The provisioner request is a signed POST that refuses redirects, times out after 30 s, and reads at most 65,536 reply bytes; the reply must be JSON with `settings.modelGatewayKey` (`src/tenants/self-serve.ts#PROVISION_TIMEOUT_MS`, `src/tenants/self-serve.ts#PROVISION_REPLY_BYTES_MAX`, `src/tenants/self-serve.ts#provisionedSettings`).
- A workspace is switched off by setting `serving` to `false`; what SQL then excludes is in `db/INDEX.md` (Terms, serving tenants).
- `externalOrgId` returns the `orgSlug` setting, else the deployment org id for the boot tenant or the tenant id for any other tenant. It throws when neither a tenant nor a boot tenant exists, and for a non-boot tenant whose settings are not loaded (`src/tenants/external-org.ts#tenant settings are not loaded`).
- `tenantFor` returns `undefined` for an empty value. `exists(tenant)` rejects, rather than returning `false`, for a value that is not a lowercase UUID (`src/tenants/lookup.ts#exists`).

## State

- `src/tenants/settings.ts#orgAdminVerified` is an optional literal `true` on the Microsoft Teams connection. Only an org admin save sets it; owner saves omit it.

- Table `tenants` (`id`, `created_at`, `settings` jsonb; `db/schema.sql#CREATE TABLE public.tenants`): written by `src/tenants/operator.ts#createTenant`, `src/tenants/operator.ts#setTenantSetting`, and SQL functions called from here (`db/schema.sql#qm_self_serve_tenant`, `db/schema.sql#qm_self_serve_provisioned`) and from other directories (`qm_set_tenant_handle`, `qm_set_tenant_teams`, `qm_set_discord_settings`); read by `src/tenants/settings.ts#loadTenantSettings`.
- A database built from `db/schema.sql` starts with one `tenants` row (`db/schema.sql#INSERT INTO public.tenants DEFAULT VALUES`), so it has a boot tenant until a second tenant is created.
- Table `tenant_external_orgs`: binds an external `(issuer, org id)` to one tenant, written inside `qm_self_serve_tenant`. A self-serve tenant starts with `brandName`, a claimed `handle`, `serving: false` and `deploymentModelKey: false`; `qm_self_serve_provisioned` stamps `provisioned_at` and sets `modelGatewayKey` and `serving: true`.
- In process, lost on restart: the boot tenant id (`src/tenants/boot.ts#bootRead`); values made by `perTenant` and `tenantKeyed`, held in a map keyed by tenant id that nothing removes from (`src/tenants/cache.ts#byTenantId`); each tenant's loaded settings (`src/tenants/settings.ts#const loaded`); the registered loaders (`src/tenants/cache.ts#tenantLoads`).
- Settings freshness: there is no timer. A `loadTenant()` call made 30 s or more after the tenant's last load starts `loadTenantSettings` again in the background (`src/tenants/cache.ts#refreshing`, `src/tenants/settings.ts#TENANT_SETTINGS_REFRESH_MS`).
- Where settings are consumed: sandbox keys in `src/sandbox/tenant-sandbox-shape.ts#tenantSandboxChoice`; `modelGatewayKey` and `deploymentModelKey` in `src/model/provider-endpoints.ts#gatewayKey`; `serving` only in SQL.

## Already here, don't rebuild

- A cache or listener set that must not leak between tenants: `src/tenants/cache.ts#perTenant` (reads the binding), `src/tenants/cache.ts#tenantKeyed` (takes a `Tenant` token), `src/tenants/cache.ts#tenantListeners`.
- Run something once per tenant before its work starts (again after a failed load, and every `refreshMs` when one is given): `src/tenants/cache.ts#onTenantLoad` plus `src/tenants/claim.ts#inTenant`.
- Cross-tenant background work: `src/tenants/claim.ts#claimThenBind` (one callback per claimed row) and `src/tenants/claim.ts#claimThenLoad` (one load per tenant; rows come back in claim order with `tenantId`, and claimed ids the load does not return are dropped).
- Host name to app: `src/tenants/app-handle.ts#labelOfAppHost` strips the apps domain, `src/tenants/app-handle.ts#appNameFromLabel` strips the tenant handle, `src/tenants/app-handle.ts#appHostLabel` builds the label.
- Lookalikes: `withTenant` binds only; `inTenant` binds and loads; `inBootTenant` binds only and tolerates `undefined`.
- Lookalikes: `boundTenant()` returns the id or `undefined`; `currentTenant()` returns the id or throws; `ambientTenant()` returns the token or throws.
- Lookalikes: `tenantSettings()` returns `{}` when nothing is loaded; `loadedTenantSettings()` returns `undefined`. `src/persistence/pg-pool.ts#function tenantSettings` is an unrelated private helper that builds Postgres session settings.

## Files

| File                          | What it is                                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/tenants/context.ts`      | Re-exports the tenant binding from `plugins/chassis/src/tenant.ts`; adds `currentTenant`.                                                  |
| `src/tenants/boot.ts`         | Boot tenant: `readBootTenant`, `bindBootTenant`, `bootTenant`, `tenancyBooted`, `inBootTenant`.                                            |
| `src/tenants/cache.ts`        | `perTenant`, `tenantKeyed`, `tenantListeners`, `onTenantLoad`, `loadTenant`.                                                               |
| `src/tenants/claim.ts`        | `claimRows`, `claimThenBind`, `claimThenLoad`, `inTenant`, `ClaimedRow`.                                                                   |
| `src/tenants/lookup.ts`       | `tenantLookup`: tenant from a Slack team, webhook, app host, external org, Gmail address and other keys, through SQL functions.            |
| `src/tenants/settings.ts`     | `tenantSettingsSchema`, `TENANT_SETTING_KEYS`, `loadTenantSettings`, the sync readers, `tenantAllowsEmail`, `noteTenantAppHandle`.         |
| `src/tenants/app-handle.ts`   | App handle schema and reserved words, `appHostLabel`, label length check, host and label parsing, `APP_HOSTS_KEY`, `appAddressTakenError`. |
| `src/tenants/external-org.ts` | `externalOrgId`: the `orgSlug` setting, else the deployment org id (boot tenant) or the tenant id.                                         |
| `src/tenants/operator.ts`     | The tenant CLI: `runTenantCommand`, `TenantCommandError`.                                                                                  |
| `src/tenants/self-serve.ts`   | `createSelfServe`, `provisionWorkspace`, `provisionerSigningKey`, `externalOrgSchema`.                                                     |

## Tests

- Runner and Postgres needs: root `INDEX.md` (Tests). Tests start bound, in a process that has a boot tenant (see `test/INDEX.md`); cases that need none or two use `withoutTenant`, `test/support/unbound-test.ts` or `test/support/two-tenants.ts#describeTwoTenants`, and remove the boot tenant with `bindBootTenant(async () => undefined)`.
- Tests change a tenant's settings by updating `tenants.settings` through an owner connection and calling `loadTenantSettings` under that tenant (both in `test/tenant-external-ids.test.ts`).
- No database: `test/tenant-context.test.ts` (binding nests and survives awaits; ids must be lowercase UUIDs), `test/tenant-caches.test.ts` (caches, listeners and load hooks are per tenant and throw when unbound).
- Postgres with two tenants: `test/tenant-claim.test.ts`, `test/tenant-inbound.test.ts` (a key resolves to exactly one tenant or none), `test/tenant-settings.test.ts` (schema, the CLI commands, app labels), `test/tenant-external-ids.test.ts`, `test/tenant-token.test.ts`.
- `test/boot-tenant.test.ts` is skipped without `DATABASE_URL`; it pins that an unbound non-owner role reads a boot tenant only when exactly one tenant exists.
- `test/trusted-self-serve.test.ts`: full app with a loopback provisioner; one workspace per external org, admitted only after the provisioner returns a gateway key.
- `test/startup-hydration.test.ts`: when the identity and configuration stores fail at load, `loadTenant` rejects and both failures are logged.
- Tests match error wording by regex, for example `No tenant is bound`, `not loaded`, `minted only`, `lowercase uuid`; rewording these messages fails them.

## Traps

- `scripts/tenant-ratchet.ts#SITES` counts calls to this directory's `currentTenant`, `perTenant`, `tenantListeners`, `onTenantLoad` and `bootTenant` (and to chassis `withTenant`, `boundTenant`, `ambientTenant`); adding a call can fail `npm run lint:tenancy` (rules: `scripts/INDEX.md`). `tenantKeyed`, `inTenant` and `explicitTenantId` are not counted.
- `tenantSettings()` returns `{}` before the tenant's settings have loaded, so a missing setting and an unloaded tenant look the same (`src/tenants/settings.ts#tenantSettings`).
- `tenantSettings()`, `loadedTenantSettings()`, every `perTenant` getter and `tenantListeners.emit` throw when no tenant is bound, and `loadTenant()` throws synchronously (`src/tenants/cache.ts#perTenant`); `tenantAppHandle()` checks first and returns `undefined`. `tenantListeners.add` with no tenant bound registers the listener for every tenant (`src/tenants/cache.ts#everyTenant`).
- `externalOrgId` sends its `tenant === undefined` case to `tenantSettings()`, so with a boot tenant but nothing bound it throws `No tenant is bound to this work` instead of returning the deployment org id (`src/tenants/external-org.ts#tenant === undefined || tenant === boot`).
- A settings change in the database, including one made by `settings set`, reaches a running process only through the 30 s refresh, and the `loadTenant()` call that starts the refresh still returns the old values. `noteTenantAppHandle` updates only the calling process (`src/api/routes/admin/app-handle.ts#noteTenantAppHandle` is its one caller outside tests).
- A `tenants.settings` row that fails the schema makes the tenant's first `loadTenant()` reject, because the wired loader rethrows (`src/wiring.ts#stopSettingsLoad`), so `inTenant` work for that tenant fails. A rejected loader is forgotten and runs again on the next call (`src/tenants/cache.ts#state.run = undefined`). On a refresh the failure is swallowed and the old values stay.
- `settings set <tenant> handle …` checks only the handle's shape and the reserved words. The app-label length check and the clash messages live in `src/api/routes/admin/app-handle.ts#appHandleResource`; the unique indexes still apply (`db/schema.sql#tenants_app_handle`).
- The handle shape and reserved words are written a second time in SQL (`db/schema.sql#qm_tenant_handle`). `APP_HOSTS_KEY` is the name of a database constraint (`db/schema.sql#app_hosts_pkey`); callers compare it with the constraint of a unique violation.
- Called by string: `qm_tenant_for_<key>` SQL functions (`src/tenants/lookup.ts#qm_tenant_for_${key}`), so most of their names appear nowhere in TypeScript, and a new `TenantKey` needs a matching SQL function that no build step checks; `scripts/tenant.ts` (the CLI builds the path from the command name).
- The `oidcClient` setting is validated and stored, but nothing outside the schema and `test/tenant-settings.test.ts` reads it. `serving` has no TypeScript reader; SQL reads it.
- `inBootTenant(undefined, fn)` calls `fn(undefined)` directly; it does not clear a tenant bound further up the call chain (`src/tenants/boot.ts#inBootTenant`).
- `claimThenBind` and `claimThenLoad` work one tenant row after another and stop at the first failure, wrapping it as `tenant <id>` with the original error as `cause` (`src/tenants/claim.ts#claimThenBind`).
- `appNameFromLabel` returns the label unchanged when it does not start with `<handle>-`, so a bare app name passes through (`src/tenants/app-handle.ts#appNameFromLabel`).
