# cli/src/commands: `qm` commands implemented in the CLI itself

Covers: `cli/src/commands/`

Ten files, one per command group of the `qm` CLI: scaffold a deployment directory (`init`, `setup`), validate it (`check`, `conformance`), render Slack manifests and print deployment links (`slack render`, `outputs`), mint an admin sign-in link (`admin-login`), publish a web UI build (`ui publish`), build the sandbox image locally (`sandbox build`), and three AWS-only infra operations. A deployment directory is a folder with `qm.config.jsonc`, `.env` and an optional `sandbox/` layer (skills and tool descriptors). `cli/src/cli.ts#dispatch` parses argv, loads the config for most commands (`cli/src/cli.ts#deployContext`) and calls in. Each function runs in the one-shot CLI process, prints through `cli/src/log.ts#note` and friends, and fails by throwing `cli/src/log.ts#CliError`. Example: `qm infra build-image` reaches `cli/src/backends/registry.ts#"build-image"`, which calls `cli/src/commands/infra.ts#buildAwsMicrovmImage`: it zips two template files, uploads the zip to S3, starts a Lambda MicroVM image build through the AWS CLI, waits for that version to become active, and writes the version into the config file.

## Entry points

All are reached from `cli/src/cli.ts#dispatch` unless noted.

- `qm init [path]` → `cli/src/commands/init.ts#runInit`. Also called by `cli/src/commands/setup.ts#runSetup` when the directory has no config.
- `qm setup [path]` → `cli/src/commands/setup.ts#runSetup`: interactive wizard that fills `.env`.
- `qm check [--json] [--live]` → `cli/src/commands/check.ts#runCheckCommand`. The `--json` report and `--live` are handled in `cli/src/cli.ts#case "check"`.
- `cli/src/commands/check.ts#runChecks`: the static part alone. The dispatcher calls it before `infra render`, `up`/`plan`, `sandbox build` and `doctor`; `runCheckCommand` and `cli/src/commands/conformance.ts#runConformance` call it too.
- `qm conformance [dir] [--static]` → `cli/src/commands/conformance.ts#runConformance`.
- `qm slack render` → `cli/src/commands/outputs.ts#renderSlackFiles`; `qm outputs [--json]` → `cli/src/commands/outputs.ts#runOutputs`.
- `qm admin-login [--email]` → `cli/src/commands/admin-login.ts#runAdminLogin`. It does not use `deployContext`: it loads `--config`, else `qm.config.jsonc` in the working directory, else runs with no config.
- `qm chat <message> [--session <id>]` → `cli/src/commands/chat.ts#runChat`. Reads `QM_URL` and `QM_TOKEN` from the process env only.
- `qm ui publish --dir <built web UI> | --release <id>` → `cli/src/commands/ui.ts#runUiPublish`.
- `qm sandbox build [--from] [--tag] [--dry-run]` → `cli/src/commands/sandbox.ts#runSandboxBuild`.
- `qm infra build-image | delete-image | delete-task-definitions` → the provider's `infra` map (`cli/src/backends/registry.ts#infra?:`, defined on the aws provider only) → `cli/src/commands/infra.ts#buildAwsMicrovmImage`, `cli/src/commands/infra.ts#deleteAwsMicrovmImage`, `cli/src/commands/infra.ts#deleteAwsTaskDefinitions`.

## Can and can't

- `init` can scaffold any of the four targets (docker by default, fly, aws, render). Target-specific config text, ignore rules, files and next-step text come from `cli/src/provider-scaffold.ts#ProviderScaffold` (`cli/src/commands/init.ts#provider.scaffold.renderConfig`).
- `init` can't run over an existing config (`cli/src/commands/init.ts#refusing to overwrite`), when `.env` is tracked by Git (`cli/src/commands/init.ts#is tracked by Git`), or when an existing `package.json` is not a JSON object (`cli/src/commands/init.ts#must contain a JSON object`). Target render requires `--repo` and `--branch`; other targets reject them (`cli/src/commands/init.ts#--target render requires --repo and --branch`, `cli/src/commands/init.ts#--repo and --branch require --target render`).
- `setup` can't run without a TTY on stdin (`cli/src/commands/setup.ts#setup is an interactive wizard`). It asks only for operator-managed secrets that are required and missing or invalid in `.env`, plus the sign-in email secrets when one already has a value or the user says yes (`cli/src/commands/setup.ts#pendingSecrets`). Secrets with a `mint` are generated, not asked (`cli/src/secrets.ts#mintLocalSecret`); `AUTH_ALLOWED_EMAILS` is derived from `ADMIN_GRANTS` when that yields an address (`cli/src/commands/setup.ts#derived from ADMIN_GRANTS`).
- `runChecks` is synchronous and builds nothing. It reads the loaded config and files under the deployment directory: the provider's `validateConfig` rules, `config.skills` paths, the sandbox layer, plugins, the `sandbox-providers/` layout, secret-delivery collisions (`cli/src/commands/check.ts#would receive env`) and, on aws, secrets that would shadow an env var the target derives (`cli/src/commands/check.ts#is derived by the deployment target`).
- Config env can't hold secret-looking values. Flagged: an env name that is a computed secret name or alias, whatever its value; or a name ending `_SECRET`, `_TOKEN`, `_KEY`, `_CREDENTIAL(S)` or `PASSWORD`, unless it ends `PUBLIC_KEY` or the value starts with `.`, `~` or `/` (`cli/src/commands/check.ts#flagSecretValue`). Applies to service env, plugin env, `sandbox.env` and `aws.services.*.buildArgs`.
- A `sandbox/Dockerfile` fails `runChecks` on target render (`cli/src/commands/check.ts#sandbox/Dockerfile is not supported`); the dispatcher also rejects `sandbox build` there (`cli/src/cli.ts#Render Sandboxes use the native Render base image`).
- `runCheckCommand` adds the Node, Fly-token and SMTP preflights from `cli/src/preflight.ts` (rules: `cli/src/INDEX.md`).
- `conformance --static` stops after `runChecks` (`cli/src/commands/conformance.ts#opts.runtime === false`). Otherwise it reads the live layer through the target's `deploymentLayerTransport` and fails when the content hash, the serving status or the resolved tool descriptors differ from the directory (`cli/src/commands/conformance.ts#runtime.layer-resolved`).
- `outputs` requires `slack` in `services` and manifest files on disk equal to a fresh render (`cli/src/commands/outputs.ts#outputs requires the slack service`, `cli/src/commands/outputs.ts#Slack manifests do not match the current configuration`). `deploymentOutputs` has the same requirement, so it gives no URLs for a deployment without Slack.
- `admin-login` makes no network call: it signs a token and prints a URL with the token in the fragment. It requires an HTTPS origin with no path (HTTP only for `localhost`, `127.0.0.1`, `[::1]`), a session secret of at least 32 characters, and an email listed with `:org_admin` in `ADMIN_GRANTS`; without `--email` there must be exactly one such entry (`cli/src/commands/admin-login.ts#adminLoginUrl`). The lifetime is fixed at 300 seconds (`cli/src/commands/admin-login.ts#exp: now + 300`) and the dispatcher accepts no flag for the lifetime or the secret. The link grants nothing by itself: verification, the admin check and single use happen in the portal (`plugins/portal/src/index.ts#async function adminLogin`).
- `ui publish` takes exactly one of `--dir` or `--release` (`cli/src/commands/ui.ts#takes exactly one of --dir`); `--release` must be a 64-character id already in the store (`cli/src/commands/ui.ts#releaseMarkerKey(id)`). Every target goes through the AWS CLI and its credentials (`cli/src/commands/ui.ts#awsOk`). Target aws needs no extra config. Target render is refused (`cli/src/commands/ui.ts#Render keeps the credentials`). Docker and fly need `env.core.SNAPSHOT_STORE=s3` and `S3_BUCKET` (`cli/src/commands/ui.ts#does not set SNAPSHOT_STORE=s3 and S3_BUCKET`); fly also needs an S3 endpoint in `env.core` or `AWS_ENDPOINT_URL_S3` in the process env (`cli/src/commands/ui.ts#in Tigris, not AWS S3`).
- `sandbox build` needs a `sandbox/Dockerfile` or at least one tool (`cli/src/commands/sandbox.ts#nothing to build in`) and Docker with Buildx (`cli/src/commands/sandbox.ts#docker not found`). It builds for `linux/amd64` only (`cli/src/commands/sandbox.ts#SANDBOX_RUNTIME_PLATFORM`, a constant with no flag) and loads the image into local Docker (`cli/src/commands/sandbox.ts#"--load"`); it does not push. In a custom Dockerfile, `FROM` variables are rejected and at most one external base may lack a digest (`cli/src/commands/sandbox.ts#FROM variables cannot be provenance-pinned`, `cli/src/commands/sandbox.ts#multiple mutable external base images`); `--from` is ignored there (`cli/src/commands/sandbox.ts#--from is ignored`).
- Infra operations run only on target aws (dispatcher side: `cli/src/backends/INDEX.md` Entry points; `cli/src/commands/infra.ts#is only available for target aws`), the AWS CLI's caller account equals `aws.accountId` (`cli/src/commands/infra.ts#AWS account mismatch`), and they hold the `deploy` lease (`cli/src/aws-lease.ts#withAwsLease`). The two image operations also need `env.core.AWS_DEPLOY_IMAGE` (`cli/src/commands/infra.ts#env.core.AWS_DEPLOY_IMAGE is required`) and an AWS CLI that has the `lambda-microvms` commands (`cli/src/backends/aws.ts#guardLambdaMicrovms`).
- Infra operations refuse resources they do not own: an existing image must have the expected name and ARN and the tags `ManagedBy=qm-cli`, `Deployment=<orgId>` (`cli/src/commands/infra.ts#assertImageIdentity`); every task-definition revision of a family must be tagged `Deployment=<orgId>` and `ManagedBy` `qm-cli` or `terraform` before any revision of that family is touched (`cli/src/commands/infra.ts#assertTaskDefinitionOwnership`).
- `--yes` for `delete-image` and `delete-task-definitions` is required by the dispatcher only (`cli/src/cli.ts#requires --yes`); the functions do not ask.
- Image waits poll every 10 s and time out after 15 minutes (`cli/src/commands/infra.ts#15 * 60_000`). `cli/src/commands/infra.ts#InfraWaitOptions` overrides both, but the registry passes none, so no flag or env changes them.

## State

- Files `init` writes into the deployment directory: `qm.config.jsonc`, `package.json`, `.env.example`, `.gitignore`, `.env` (mode 0600, minted secrets filled in), `AGENTS.md`, `deployment.md`, `.codex/skills/deploy-qm/`, `slack-app-manifest.yml`, `slack-sso-manifest.yml` (only when `cli/src/slack-manifests.ts#usesSlackOidc`), `sandbox/skills/greet/`, `sandbox/tools/example-tool/`, plus the provider's files (`cli/src/commands/init.ts#runInit`).
- `.env`: `setup` rewrites it with the collected values, mode 0600 (`cli/src/commands/setup.ts#updateEnvContent`).
- `qm.config.jsonc`: `infra build-image` writes `env.core.AWS_DEPLOY_IMAGE_VERSION` and `AWS_DEPLOY_EXEC_ROLE_ARN` into it in place, keeping comments (`cli/src/commands/infra.ts#recordImagePin`, `cli/src/config.ts#updateConfigStrings`).
- Slack manifests: `slack render` overwrites the bot manifest and writes or deletes the SSO manifest (`cli/src/commands/outputs.ts#renderSlackFiles`).
- S3, MicroVM build archives: `deployment/microvm-images/<sha256 of the zip>.zip` in the bucket from `cli/src/terraform.ts#awsObjectStoreBucket` (`cli/src/commands/infra.ts#deployment/microvm-images/`). `delete-image` removes every object version under that prefix.
- S3, web UI releases under `<S3_PREFIX>web-ui/` (layout: `cli/src/INDEX.md` State; completion marker: `cli/src/INDEX.md` Traps) (`cli/src/commands/ui.ts#webReleaseStore`). Core reads the pointer in `src/web/releases.ts#createWebReleaseReader`.
- AWS resources touched by infra: one Lambda MicroVM image and its MicroVMs, the ECS task-definition families named by `aws.services.*.ecsService`, and the DynamoDB lease item.
- Process env read here: `AWS_BIN` (AWS CLI path, default `aws`), `AWS_ENDPOINT_URL_S3`, and for `admin-login`, when not in `.env`, `PUBLIC_WEB_URL`, `PORTAL_SESSION_SECRET`, `ADMIN_GRANTS` (`cli/src/commands/admin-login.ts#runAdminLogin`, `cli/src/util.ts#deploymentSecretValue`).
- Temp directories: `qm-microvm-*` is removed after the upload; `qm-sandbox-*`, which holds the generated Dockerfile, is not removed (`cli/src/commands/sandbox.ts#qm-sandbox-`).

## Already here, don't rebuild

- Static validation of a deployment directory, returning the validated layer, plugins, computed secrets and sandbox provider ids: `cli/src/commands/check.ts#runChecks`. Pass `{ report: false }` to silence output.
- Deployment URLs as a typed object (web UI, onboarding, connectors, keychain, health, Slack app-creation links): `cli/src/commands/outputs.ts#deploymentOutputs`.
- Signed admin-login URL as a pure function: `cli/src/commands/admin-login.ts#adminLoginUrl`.
- Write-only-if-missing scaffold helper: `cli/src/commands/init.ts#writeIfAbsent` (private).
- Dockerfile parsing (escape directive, line continuations, heredocs, `FROM` stages and aliases) and base rewriting: `cli/src/commands/sandbox.ts#dockerfileLogicalLines`, `cli/src/commands/sandbox.ts#dockerfileFroms`, `cli/src/commands/sandbox.ts#replaceDockerfileBase` (private).
- Dependency-free zip writer that stamps a fixed date instead of the clock: `cli/src/commands/infra.ts#zipFiles` (private), used by `cli/src/commands/infra.ts#microvmBuildArchive`.
- Per-secret setup instructions and prefix hints: `cli/src/commands/setup.ts#PLAYBOOKS`, `cli/src/commands/setup.ts#FORMAT_HINTS`, read through `cli/src/commands/setup.ts#playbookFor`.
- Two `.env` writers: `cli/src/commands/setup.ts#updateEnvContent` replaces `NAME=` or commented `# NAME=` lines for many keys and appends the rest; `cli/src/util.ts#writeEnvValue` (`qm secrets set`; rules: `cli/src/INDEX.md` Traps).
- `ADMIN_GRANTS` splitting into principal and role per entry: `cli/src/util.ts#adminGrantEntries`. Its three readers: `cli/src/commands/admin-login.ts#adminLoginUrl` (keeps `:org_admin` emails), `cli/src/commands/setup.ts#adminGrantEmails` (strips roles), `cli/src/util.ts#isInvalidSecret` (format check).
- Three AWS account checks: `cli/src/commands/infra.ts#configuredAws` (also requires the image name), `cli/src/commands/infra.ts#configuredAwsAccount`, and `cli/src/backends/aws.ts#assertAwsCallerAccount`.
- AWS CLI wrappers differ by file: `cli/src/util.ts#capture` (used by `infra.ts`), the local `cli/src/commands/ui.ts#awsOk` (adds region and endpoint, accepts stdin), and `cli/src/aws-lease.ts#awsText`.
- Two uploaders of a web UI release: see `cli/src/INDEX.md` (Traps, Web UI assets). Both take keys, the pointer format and the release id from `cli/src/web-release.ts#releaseKey` and its neighbours.
- Two readers of the live deployment layer: the inline GET in `cli/src/commands/conformance.ts#runConformance` and `cli/src/deployment-layer.ts#currentDeploymentLayerState`.
- Template and package-file resolvers: see `cli/INDEX.md` (Already here). `init` and `infra` both read templates through `cli/src/util.ts#templatePath`.

## Files

| File                              | What it is                                                                                                                                                                       |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cli/src/commands/admin-login.ts` | Signs a five-minute admin sign-in token and prints its URL. Exports `adminLoginUrl`, `runAdminLogin`.                                                                            |
| `cli/src/commands/chat.ts`        | `runChat`: sends a message with a personal token, waits for the run and prints the reply.                                                                                        |
| `cli/src/commands/check.ts`       | Static deployment-directory validation and the `check` command. Exports `runChecks`, `runCheckCommand`, `ChecksResult`.                                                          |
| `cli/src/commands/conformance.ts` | Static gates, then compares the live deployment layer with the directory. Exports `runConformance`, `expectedDescriptors`, `ConformanceDeployment`.                              |
| `cli/src/commands/infra.ts`       | AWS CLI calls for the deploy MicroVM image and ECS task definitions. Exports `buildAwsMicrovmImage`, `deleteAwsMicrovmImage`, `deleteAwsTaskDefinitions`, `microvmBuildArchive`. |
| `cli/src/commands/init.ts`        | Scaffolds a deployment directory; holds the `AGENTS.md`, greet-skill and example-tool text. Exports `runInit`.                                                                   |
| `cli/src/commands/outputs.ts`     | Deployment URLs and Slack manifest files. Exports `deploymentOutputs`, `runOutputs`, `renderSlackFiles`, `DeploymentOutputs`.                                                    |
| `cli/src/commands/sandbox.ts`     | Generates a Dockerfile for the sandbox layer and runs `docker buildx build`. Exports `runSandboxBuild`, `SandboxBuildOpts`.                                                      |
| `cli/src/commands/setup.ts`       | Interactive secret wizard and its pure helpers. Exports `runSetup`, `pendingSecrets`, `updateEnvContent`, `playbookFor`, `adminGrantEmails`.                                     |
| `cli/src/commands/ui.ts`          | Uploads a web UI bundle to S3 with the AWS CLI and switches the live pointer. Exports `runUiPublish`, `UiPublishOptions`.                                                        |

## Tests

- Runner: `cli/INDEX.md` (Tests). The tests use temp directories; `cli/test/init.test.ts` needs the `git` binary.
- The infra tests replace the AWS CLI with a fake executable through `AWS_BIN` (`cli/test/infra-image.test.ts`, `cli/test/infra-task-definitions.test.ts`). They pin that account and ownership checks precede any mutation and that task definitions are deleted in batches of at most 10.
- `cli/test/check.test.ts`: sandbox layer rules, secret-looking values, `secretEnv` collisions, plugin and `sandbox-providers/` layout rules; one test mocks the global `fetch` for the Fly probe.
- `cli/test/stack-configs.test.ts` runs `runChecks` over every checked-in config under `deploy/stacks/`; a new check rule can fail it.
- `cli/test/admin-login.test.ts` and `test/admin-login-token.test.ts` open CLI-minted tokens with the portal's `openAdminLogin`; changing the token format on one side fails them. `test/integration/admin-login.test.ts` needs a live deployment and is skipped unless `QM_ADMIN_LOGIN_ENV_FILE` is set.
- `test/web-ui-release-publish.test.ts` publishes, switches and rolls back releases against a running core: it needs `DATABASE_URL` and uses a fake `aws` through `AWS_BIN`. `cli/test/ui-publish-targets.test.ts` pins the per-target refusals.
- `cli/test/outputs.test.ts`: edited manifest files are rejected until re-rendered; the SSO manifest exists only for Slack OIDC.
- `sandbox build` is tested with `--dry-run` only (`cli/test/sandbox-build.test.ts`, `cli/test/e2e/sandbox-build.e2e.test.ts`); `runSetup` is tested only for the no-TTY refusal (`cli/test/setup.test.ts`).

## Traps

- Most CLI commands are not in this directory; `cli/src/INDEX.md` (Entry points) lists where each command is implemented.
- `runChecks` returns only on success. All problems arrive in one thrown `CliError` whose `clause` is the first problem's and whose `problems` lists all of them (`cli/src/commands/check.ts#problems: errors`).
- `conformance` prints three static `pass` lines, including `secrets.computed-set`, after a single `runChecks` call; no secret values are checked there (`cli/src/commands/conformance.ts#secrets.computed-set: pass`).
- `setup` in a directory with no config offers every target, then calls `runInit` without `repo` or `branch`; choosing render therefore fails in `runInit` (`cli/src/commands/setup.ts#runInit({ dir, org: orgId, target })`, `cli/src/commands/init.ts#--target render requires --repo and --branch`).
- `init` does not treat every file as write-if-absent: an existing `package.json` is merged and rewritten (forces `private`, `engines.node` and the CLI dependency), and `.gitignore` is appended so `.env` is the last rule (`cli/src/commands/init.ts#packageContent`, `cli/src/commands/init.ts#ensureGitignore`).
- The scaffolded `AGENTS.md` text is the string constant `cli/src/commands/init.ts#AGENTS_TEMPLATE`, not a template file.
- `infra build-image` uploads the archive and starts a new image version on every run, even when nothing changed; the client token includes a random UUID (`cli/src/commands/infra.ts#randomUUID()`).
- `delete-image` deletes the S3 build archives even when the image is already gone (`cli/src/commands/infra.ts#deleteMicrovmBuildArtifacts`).
- AWS CLI failures in `infra.ts` are plain `Error`s from `cli/src/util.ts#capture`, not `CliError`; `cli/src/cli.ts#main` rethrows them instead of printing an `error:` line. `ui.ts` wraps its failures in `CliError`.
- On aws the two S3 users resolve the bucket differently: `ui publish` prefers `env.core.S3_BUCKET` and prefixes keys with `S3_PREFIX` (`cli/src/commands/ui.ts#webReleaseStore`); the image operations always use `cli/src/terraform.ts#awsObjectStoreBucket` and no prefix.
- `sandbox build` with a custom Dockerfile appends a presence check for every tool binary to the user's Dockerfile, and rewrites a single digest-less `FROM` to `sandbox.baseImage` only when the part before `@` matches it exactly (`cli/src/commands/sandbox.ts#presenceCheck`, `cli/src/commands/sandbox.ts#pin.split("@")[0] === mutable[0]`). The `base` value computed on that path is never read (`cli/src/commands/sandbox.ts#printBuild`).
- Without a custom Dockerfile, the generated one copies only executables found at `tools/<dir>/<binary>`; files a descriptor lists under `install.files` are not copied, yet the presence check covers every tool binary (`cli/src/commands/sandbox.ts#tool.executablePath`).
- `ui publish` keeps the pointer's existing `deployed` field; which release a core then serves: see `src/web/INDEX.md` (Can and can't).
- The admin-login token format is implemented twice: by hand here and in the portal through `plugins/portal/src/session.ts#deriveKey` and `plugins/chassis/src/sealed.ts#open`, checked by `plugins/portal/src/admin-login.ts#openAdminLogin`. The key label `portal.admin-login.v1`, the claim names, the 24-character `jti` and the 300-second limit must match on both sides.
