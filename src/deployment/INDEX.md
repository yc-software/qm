# src/deployment: the deployment layer, required-secret checks, and the post-deploy smoke script

Covers: `src/deployment/`

Three things the operator of a deployment touches. First, the deployment layer: a bundle of tool descriptors (`tools/<dir>/tool.json` plus the text files each descriptor declares for install) and skills (`skills/<dir>/SKILL.md` plus assets), supplied as a directory at boot or uploaded over HTTP. It is resolved into one `DeploymentLayerRuntime` object (`src/deployment/load-layer.ts#export interface DeploymentLayerRuntime`): prompt hints, advertised tool names, credential paths, env templates, command approval rules, install files and at most one brokered tool (a tool whose descriptor declares a credential broker). The rest of core reads that one object. Second, `src/deployment/secret-schema.ts`: the env secrets core requires and the settings that make each one required. Third, `src/deployment/postdeploy-smoke.ts`: a script that checks a running deployment. Example: the deploy CLI sends `PUT /v1/deployment-layer`; `put` validates the bundle, stores it under the key `current`, replaces the contents of the live runtime object, emits a notification so other instances reload, and records an audit event.

## Entry points

- `src/deployment/load-layer.ts#loadDeploymentLayer`: called at boot when `DEPLOYMENT_LAYER` is set (`src/wiring.ts#loadDeploymentLayer(config.deploymentLayerDir)`, `src/config.ts#env.DEPLOYMENT_LAYER`); otherwise wiring starts from `src/deployment/load-layer.ts#emptyDeploymentLayer`. Also called by `scripts/e2b-build-template.ts#loadDeploymentLayer` to get the install files.
- `src/deployment/deployment-layer-store.ts#createDeploymentLayerStore`: built once in `src/wiring.ts#const deploymentLayerStore = createDeploymentLayerStore`. Its `hydrate` runs before the server listens (`src/start.ts#built.deploymentLayerReady()`), then on every notification or resync of the `deployment_layer` channel once the runtime has started (`src/wiring.ts#stopLayerWatch ??= layerChanges.subscribe`).
- `GET` and `PUT /v1/deployment-layer` (`src/api/routes/deployment-layer.ts#deploymentLayerRoutes`, source-authenticated) call the store's `get`, `live`, `isApplied` and `put`.
- The store's `skills()` is the catalog of the skill store (`src/wiring.ts#skills: () => deploymentLayerStore.skills()`).
- `src/deployment/deployment-layer.ts#interpolateSplitEnv`: called when an app is published with an entrypoint; the result is stamped onto the app's env (`src/tools/primitives.ts#stampEnv: authEnv`).
- `src/deployment/secret-schema.ts#validateCoreSecretEnv`: called by `loadConfig`; a non-empty result throws (`src/config.ts#missing or insecure required core secrets`).
- Command line: `node src/deployment/postdeploy-smoke.ts session [baseUrl]` runs `src/deployment/postdeploy-smoke.ts#runSessionSmoke`; the base URL defaults to `http://127.0.0.1:<PORT>`. The deploy CLI runs it on the deployed core: `cli/src/backends/fly.ts#flyLiveSessionCommand`, `cli/src/backends/render.ts#postdeploy-smoke.ts session`, `cli/src/backends/aws.ts#awsLiveSession`. Without `session` the script runs `src/deployment/postdeploy-smoke.ts#runPostdeploySmoke`.
- `POST /v1/deployment/live-session` (`src/api/routes/deployment-live-smoke.ts#deploymentLiveSmoke`) runs `runSessionSmoke` in-process against `http://127.0.0.1:<PORT>`. Wiring supplies it only when `BACKGROUND_DEPLOYMENT_ID` is set and background work is enabled (`src/wiring.ts#deploymentLiveSmoke: smoke`).
- `src/deployment/postdeploy-smoke.ts#stagingApiHeaders`: source-signed request headers that carry a signed portal identity for a principal; also used by `scripts/managed-agents-turn-smoke.ts#stagingApiHeaders`.

## Can and can't

- Bundle shape: `{ contract: 1, tools: [], skills: [] }`, each entry `{ path, content, executable? }`. Content is text: a NUL character or an unpaired surrogate in a path or in content is rejected. Paths are normalized (`src/skills/skill-store.ts#safeSkillFilePath`), must start with `tools/` or `skills/` to match their list, and cannot repeat (`src/deployment/deployment-layer-store.ts#function normalizedBundle`).
- Tool files: exactly `tools/<dir>/<file>`, no deeper. Each directory needs `tool.json`; every other file must be named in that descriptor's `install.files`, and every declared file must be present. The tool id comes from the descriptor, not the directory name, and must be unique (`src/deployment/deployment-layer-store.ts#function toolDescriptors`).
- Skill files: `skills/<dir>/...` at any depth. Each directory needs `SKILL.md`; skill names must be unique; two skills cannot materialize the same path (`src/deployment/deployment-layer-store.ts#function skillManifests`).
- Can't: upload a bundle whose request body exceeds 1,000,000 bytes. The store has no size check; the `PUT` route sets no `maxBodyBytes`, so the API default applies (`src/api/http.ts#MAX_BODY_BYTES`).
- Can't: declare a credential broker on more than one tool (`src/deployment/load-layer.ts#ambient credential vending supports one brokered tool per deployment`); have two tools install the same target path (`src/deployment/load-layer.ts#assertDistinctInstallTargets`); have two tools declare credential paths that nest, or the same path with different kinds (`src/deployment/load-layer.ts#assertDisjointCredentialLinks`). Two tools may declare the same path with the same kind; it appears once in `credentialPaths`.
- Directory layer: the directory must exist at boot (`src/deployment/load-layer.ts#a configured layer must be present at boot`); a missing `tools` folder is an empty layer. Every entry of `tools`, except `.DS_Store`, `Thumbs.db` and `._*` names (`cli/src/deployment-files.ts#isDeploymentJunkFile`), must be a directory with a `tool.json`. `tool.json` and install files must be regular files, not symlinks; install files must be UTF-8 text without NUL (`src/deployment/load-layer.ts#function readLayerTextFile`).
- `loadDeploymentLayer` reads tools only. Wiring reads the directory's `skills` folder as fallback skills, and only when `SEED_SKILLS` is on, which is the default (`src/wiring.ts#fallbackSkills`).
- An applied stored layer replaces the directory layer in the runtime object; nothing is merged (`src/deployment/load-layer.ts#replaceDeploymentLayer`). A stored record is applied on every boot, so the directory layer stays live only when no record exists or the record fails validation.
- A stored record that fails validation on apply is skipped with a log line and the runtime keeps what it had. That content hash is not retried while it is the latest failure (`src/deployment/deployment-layer-store.ts#keeping the current runtime layer until a valid layer is PUT`).
- A layer skill wins over a built-in skill of the same name (`src/deployment/deployment-layer-store.ts#const useLayerSkills`).
- `put` throws `DeploymentLayerValidationError` before anything is stored, and `DeploymentLayerPersistedError` when the record is stored but the notification, the audit or the apply failed. The route maps them to 400 `invalid_deployment_layer` and to 202 with `status: "degraded"` (`src/api/routes/deployment-layer.ts#invalid_deployment_layer`).
- `interpolateSplitEnv` knows one placeholder, `{actingSlackUserId}`. If any placeholder in a template is unknown or has no value, the whole template yields `{}`.
- Required secrets: an entry of `src/deployment/secret-schema.ts#CORE_SECRET_SPECS` is required when any of its gates holds (`src/deployment/secret-schema.ts#GATE_PREDICATES`). The `production` gate is `NODE_ENV === "production"`. Sandbox gates read `SANDBOX_BACKEND`, deploy gates `DEPLOY_PROVIDER`, OAuth gates the matching client id, model gates `MODEL_PROVIDER`. `OPENAI_API_KEY` is not required when `CODEX_AUTH_CREDENTIAL` is set.
- Outside production this validator does not check the names gated on `production`, but `buildApp` still throws without `DATABASE_URL` and `CONNECTOR_SECRET_KEY` (`src/wiring.ts#DATABASE_URL is required`, `src/wiring.ts#CONNECTOR_SECRET_KEY is required`).
- A required secret is invalid when it is empty or exactly one of `replace-me`, `placeholder`, `changeme`, `todo` (`src/deployment/secret-schema.ts#function isInvalidSecret`). `CONNECTOR_SECRET_KEY`, `CORE_SIGNING_SECRET`, `DEPLOYMENT_CONTROL_SECRET`, `SKILL_SIGNING_SECRET` and `AWS_DEPLOY_GATE_SECRET` must also be at least 32 characters after trimming (`src/auth/source-auth.ts#MIN_SIGNING_SECRET_LENGTH`). `DEPLOYMENT_CONTROL_SECRET` must have no surrounding whitespace.
- The session smoke needs a signing secret, a portal identity secret and an `org_admin` entry in `ADMIN_GRANTS` (`src/deployment/postdeploy-smoke.ts#firstAdminPrincipal`). Through `loadConfig` the portal identity secret falls back to `CORE_SIGNING_SECRET` and the org id has a default (`src/config.ts#env.PORTAL_IDENTITY_SECRET ?? env.CORE_SIGNING_SECRET`), so what must be set is `CORE_SIGNING_SECRET` and the admin grant.
- The session smoke posts a real web turn as that admin with `readOnly` and `skipMemory`. It requires status `ok`, the reply `QM deployment canary passed.`, a session title within 60 s, a persisted user item and assistant item, and no error events for the session. It archives the session afterwards, also when a check failed (`src/deployment/postdeploy-smoke.ts#checkLiveSession`). `runSessionSmoke` adds the request timeouts (300 s for the turn, 30 s for the others) and then runs the database check when a database URL is configured.
- The no-argument mode does not run the session check. It requires a database URL, `PUBLIC_PORT`, `PUBLIC_WEB_URL` and the Slack bot and app tokens. It runs the database check, reads the admin sessions API on localhost, fetches three `/healthz` URLs and calls Slack `auth.test` and `apps.connections.open`.
- The database check fails on any PL/pgSQL function marked parallel-safe whose source contains `EXCEPTION`, and on any invalid or not-ready index, outside the system schemas (`src/deployment/postdeploy-smoke.ts#PARALLEL_EXCEPTION_QUERY`, `src/deployment/postdeploy-smoke.ts#INVALID_INDEX_QUERY`).

## State

- Table `deployment_layer` (`db/schema.sql#CREATE TABLE public.deployment_layer`): durable, no tenant column, opened as an untenanted map (`src/wiring.ts#processMap<StoredDeploymentLayer>("deployment_layer")`). One record under the key `current`: content hash, version, who and when, the normalized bundle, the resolved runtime, and `pendingAudits`.
- Version starts at 1 and rises by one per `put` whose content hash differs from the stored one. A `put` with the stored hash keeps the version, `updatedAt` and `updatedBy`.
- Postgres notification channel `deployment_layer` (`src/deployment/deployment-layer-store.ts#DEPLOYMENT_LAYER_CHANNEL`). The payload is empty; receivers re-read the record.
- Audit event `deployment_layer.updated`, recorded once per version (`src/wiring.ts#deployment_layer.updated`). A version whose audit write failed stays in `pendingAudits` and is retried by the next `get` or `put`.
- In memory, per process, rebuilt on restart: the runtime object, the applied and the last failed content hash, the skill catalog, and a queue that serializes `hydrate`, `get` and `put`.
- Env: the gates read the variables named in `GATE_PREDICATES` from the env object passed in. The smoke script reads its settings through `loadConfig`.

## Already here, don't rebuild

- Descriptor parsing and approval compilation: `cli/src/tool-descriptor.ts#export function parseToolDescriptor` and `cli/src/tool-descriptor.ts#export function compileApproval`. `src/deployment/deployment-layer.ts` re-exports them. The rules for one descriptor (id charset, credential path rules, install targets, approval patterns) are in that file, not here.
- Tool list to runtime object: `src/deployment/load-layer.ts#resolvedDeploymentLayer`, shared by the directory loader and the store. Install file list: `src/deployment/load-layer.ts#declaredInstallFiles`.
- Lookalike: `cli/src/deployment-layer.ts` is the CLI side. It builds the bundle from a directory (`cli/src/deployment-layer.ts#deploymentLayerBundle`) and syncs it over HTTP. `src/deployment/deployment-layer.ts` only re-exports the parser and holds `interpolateSplitEnv`. Each side declares its own `DeploymentLayerBundle` type.
- Lookalike: `cli/src/sandbox-layer.ts#validateSandboxLayer` is the CLI's validation before upload. It repeats the cross-tool credential path check of `assertDisjointCredentialLinks` in separate code.
- Lookalike: `cli/src/util.ts#isInvalidSecret` is the CLI's own copy of the secret value rule in `src/deployment/secret-schema.ts#function isInvalidSecret`. The two differ: the CLI copy has no length rule for `AWS_DEPLOY_GATE_SECRET`.
- Lookalike: `src/deployment/postdeploy-smoke.ts#firstAdminPrincipal` parses the `ADMIN_GRANTS` string; `scripts/dev/lib/postgres.ts#firstAdminPrincipal` queries the database.
- A new required secret is one entry in `CORE_SECRET_SPECS`, a gate if needed, and a matching spec in `cli/src/secrets.ts#FIRST_PARTY_SECRET_SPECS` (see Tests). `loadConfig` already reports the name and the entry's `reason`.
- Readers of the runtime object: prompt hints (`src/core/orchestrator.ts#Deployment tool hints`), command rules (`src/core/orchestrator.ts#layerCommandRules`), credential paths and env templates (`src/core/orchestrator.ts#layerAuth`), and the sandbox providers wired in `src/wiring.ts#layerToolFiles`.

## Files

| File                                       | What it is                                                                                                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/deployment/deployment-layer-store.ts` | `createDeploymentLayerStore`: bundle validation, the stored `current` record, apply to the live runtime, pending-audit reconciliation, skill catalog.              |
| `src/deployment/deployment-layer.ts`       | Re-exports the tool descriptor parser and types from the CLI; `interpolateSplitEnv`.                                                                               |
| `src/deployment/load-layer.ts`             | `DeploymentLayerRuntime`, `loadDeploymentLayer` (directory), `resolvedDeploymentLayer`, `replaceDeploymentLayer`, `declaredInstallFiles`, `emptyDeploymentLayer`.  |
| `src/deployment/postdeploy-smoke.ts`       | Smoke script and its checks: `runSessionSmoke`, `checkLiveSession`, `checkDeployedHealth`, `checkSlackCredentials`, `stagingApiHeaders`, the two database queries. |
| `src/deployment/secret-schema.ts`          | `CORE_SECRET_SPECS`, the gates, `validateCoreSecretEnv`.                                                                                                           |

## Tests

- Root tests run with `npm test` (`node scripts/run-pg-tests.mjs test/*.test.ts`), which needs a Postgres 16+ server it may create databases on (`scripts/run-pg-tests.mjs#set DATABASE_URL to a Postgres 16+ server`). One file: `node scripts/run-pg-tests.mjs test/<file>`. CLI tests run with `npm test` in `cli/`.
- `test/deployment-layer-store.test.ts` (Postgres-backed map): the version rises only on a content change; apply re-parses the bundle; a bad stored record keeps the filesystem layer; audits reconcile once; concurrent puts get increasing versions.
- `test/deployment-layer-load.test.ts` and `test/broker-layer-compatibility.test.ts`: the directory loader's rejections, one brokered tool, and in-place replace reaching existing holders.
- `test/deployment-layer-routes.test.ts`: the two HTTP routes.
- `cli/test/tool-descriptor.test.ts` asserts that the re-exports in `src/deployment/deployment-layer.ts` are the same function objects as the CLI's.
- `test/secret-schema-drift.test.ts` requires the names in `CORE_SECRET_SPECS` to equal the CLI's required core secrets, one spec per name, and the literal line `ENV NODE_ENV=production` in `deploy/core/Dockerfile`; it spawns `node` in `plugins/portal/`. `test/secret-schema-conformance.test.ts` requires a CLI spec for every name. Adding or removing a name here alone fails them.
- `test/postdeploy-smoke.test.ts` (injected `fetch` and clock) covers `checkLiveSession` and the individual checks. `test/postdeploy-session-command.test.ts` pins the order in `runSessionSmoke` (archive before database) and its timeout values; it uses `mock.module("pg")`, which needs the `--experimental-test-module-mocks` flag that the runner passes.
- `test/postgres-store.test.ts` runs `PARALLEL_EXCEPTION_QUERY` against the test schema.
- No test runs the no-argument mode end to end.

## Traps

- `replaceDeploymentLayer` keeps the same arrays and replaces their contents. Wiring hands those arrays out once at build time (`src/wiring.ts#const brokeredTools = deploymentLayer.brokeredTools`), so reassigning a field instead of splicing it leaves holders with the old layer. After a stored layer is applied, `dir` is `durable:<hash>`, not a filesystem path; `live()` derives `source` from that prefix.
- `get` is not read-only: it retries pending audits and applies the stored record. `hydrate` applies without the audit step and retries a failed read three times (250 ms, 1 s, 4 s) before it throws.
- `put` applies the record before it notifies and audits. When a later step throws, the layer is already stored and usually already live.
- `apply` validates the stored `bundle` again. It never reads the stored `resolved` field, which is only echoed in the `PUT` response.
- The content hash is `sha256(JSON.stringify(bundle))` of the normalized bundle. The CLI recomputes it from the bundle that `GET` returns and fails on a mismatch (`cli/src/deployment-layer.ts#does not match its contentHash`), so key order and normalization here are part of the wire contract.
- Fallback skills from the layer directory are dropped when a stored layer is applied; the stored layer's skills replace them.
- `skills()` must return a new array when the catalog changes: the skill store rebuilds its copy only when the array identity changes (`src/skills/skill-store.ts#built?.source !== source`).
- Imports from `cli/src` (here: `cli/src/tool-descriptor.ts`, `cli/src/deployment-files.ts`) must be on the core image's copy list (see `cli/src/INDEX.md`).
- No command, script, workflow or package script in the repo runs `postdeploy-smoke.ts` without `session`. `runPostdeploySmoke` and `checkApi` are not exported.
- The smoke's error messages say "staging" whatever deployment it runs against.
- The `aws-deploy-gate` gate holds when `AWS_DEPLOY_APPS_DOMAIN` or `DEPLOY_APPS_DOMAIN` is set, whatever `DEPLOY_PROVIDER` is. The `render` gate holds for `SANDBOX_BACKEND=render` or `DEPLOY_PROVIDER=render`. The `email-auth` gate holds when `AUTH_ALLOWED_EMAILS` is defined at all, so an empty value fails boot.
- `loadConfig` rejects a weak `DEPLOYMENT_CONTROL_SECRET`, or one equal to `CORE_SIGNING_SECRET`, before it calls the validator (`src/config.ts#BACKGROUND_DEPLOYMENT_ID requires a distinct DEPLOYMENT_CONTROL_SECRET`).
