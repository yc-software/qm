# cli: the `qm` package root, the templates it ships, and its test fixtures

Covers: `cli/`

`cli/` is the npm package `@yc-software/qm` (command `qm`). This index covers the package root, everything under `cli/templates/`, and the shared test fixtures in `cli/test/`; the command code is in `cli/src/` and is indexed there. A _deployment directory_ is an operator's own repository that holds `qm.config.jsonc` and has the CLI installed as a dependency. Templates are plain files shipped inside the package (`cli/package.json#"templates"`) and read at run time. Some are copied once into a deployment directory by `qm init` (the AWS Terraform scaffold, the `deploy-qm` agent skill). Some are bases the CLI derives its output from every time (Fly app configs, Slack manifests). One pair is the guest image and exec daemon for agent computers on AWS Lambda MicroVMs; the same daemon file also runs inside local Docker sandboxes. Example: `qm init --target aws` reaches `cli/src/commands/init.ts#runInit`, which asks `cli/src/provider-scaffold.ts#awsScaffold` for files; that copies `main.tf`, `outputs.tf`, `variables.tf` and `versions.tf` to `infra/` and renders `infra/terraform.tfvars` beside them.

## Entry points

- `cli/bin/qm.ts`: the executable. Passes `process.argv.slice(2)` to `cli/src/cli.ts#main`. Published as `dist/bin/qm.js` (`cli/package.json#dist/bin/qm.js`); in a checkout `npm run qm` runs the TypeScript file with `node` (`cli/package.json#node -- bin/qm.ts`).
- `@yc-software/qm/contract`: the only import subpath (`cli/package.json#"exports"`). It resolves to the build of `cli/src/contract.ts` under `dist/`, which is not checked in, so `npm run build` must run first. The repository root depends on this package as `package.json#file:./cli`.
- Package scripts (`cli/package.json#"scripts"`): `build` (delete `dist`, then `tsc -p tsconfig.build.json`), `prepack` (runs `build`), `typecheck` (`tsrs`), `test`, `test:e2e`, `test:all`, `test:pack`.
- Who reads each template. Outside tests there is no other reader:
  - `cli/templates/aws/*.tf`: `cli/src/provider-scaffold.ts#awsScaffold`, whose `files` is called only from `qm init`.
  - `cli/templates/aws/microvm-agent/Dockerfile` and `agent.mjs`: `cli/src/commands/infra.ts#microvmBuildArchive` zips both for `qm infra build-image`; `cli/src/backends/docker.ts#localAgentSource` and `local/Dockerfile#agent.mjs` copy `agent.mjs` into local Docker sandbox images. The second MicroVM zip builder is under Already here.
  - `cli/templates/fly/<service>.toml`: `cli/src/backends/fly.ts#deriveToml`.
  - `cli/templates/slack-manifest.json` and `cli/templates/slack-sso-manifest.json`: `cli/src/slack-manifests.ts#renderSlackManifests`, called by `qm init`, by `qm slack render` (`cli/src/commands/outputs.ts#renderSlackFiles`) and by `qm outputs` (`cli/src/commands/outputs.ts#deploymentOutputs`). `cli/src/backends/doctor.ts#requiredSlackScopes` reads the bot manifest's scopes. Core reads the bot manifest at run time (`src/surfaces/slack-manifest.ts#loadTemplate`), and `deploy/core/Dockerfile#cli/templates/slack-manifest.json` copies it into the core image.
  - `cli/templates/deployment/`: `cli/src/commands/init.ts#scaffoldDeploymentSkill`.
  - `cli/manifest.json`: `cli/src/manifest.ts#loadManifest`, behind `manifestRef` and `sandboxBaseRef`. `cli/package.json` is also read at run time for the package name and version (`cli/src/manifest.ts#cliPackage`).
- HTTP routes of the exec daemon `cli/templates/aws/microvm-agent/agent.mjs`:
  - `/health` (`cli/templates/aws/microvm-agent/agent.mjs#/health`): any method; returns pid, start time, uptime.
  - `POST /exec` (`cli/templates/aws/microvm-agent/agent.mjs#handleExec`): body `{cmd, timeoutSec}`; runs `/bin/sh -c cmd`; answers 200 with `{stdout, stderr, code, timedOut}` whatever the exit code, 400 without `cmd`.
  - `POST /write` (`cli/templates/aws/microvm-agent/agent.mjs#handleWrite`): body `{path, b64}`; creates parent directories and writes the file.
  - `POST /read` (`cli/templates/aws/microvm-agent/agent.mjs#handleRead`): body `{path}`; returns `{b64}` or 404.
  - Callers: `src/sandbox/aws-microvm-api.ts#createMicrovmClient` and `src/sandbox/local-sandbox.ts#createLocalSandbox`.

## Can and can't

AWS Terraform scaffold (`cli/templates/aws/`):

- Can: one apply declares a VPC with two public subnets, an ALB, a CloudFront distribution in front of it, a Cloud Map namespace, an ECS cluster with one Fargate service and one ECR repository per entry of `var.services`, RDS Postgres 16, the versioned object bucket, one Secrets Manager secret per name in `secret_names`, a DynamoDB lock table, and the IAM roles (`cli/templates/aws/main.tf#aws_ecs_cluster`, `cli/templates/aws/main.tf#aws_db_instance`, `cli/templates/aws/main.tf#aws_dynamodb_table`).
- The scaffold has no private subnets: tasks get public IPs and the database subnet group uses the same two subnets (`cli/templates/aws/main.tf#assign_public_ip`). The database accepts 5432 only from the services security group; `egress-proxy` tasks are in a different group.
- Terraform creates the services inert: `desired_count = 0` on a placeholder Alpine task that answers `ok` with `nc`, and it ignores later changes to task definition and count (`cli/templates/aws/main.tf#aws_ecs_task_definition`, `cli/templates/aws/main.tf#ignore_changes = [task_definition, desired_count]`). Real task definitions are registered by the CLI (`cli/src/backends/aws.ts#registerTaskDefinition`).
- The public edge has two modes, switched by `certificate_arn`. Empty: the ALB listens on HTTP 80 and its security group admits only the CloudFront origin-facing prefix list (`cli/templates/aws/main.tf#com.amazonaws.global.cloudfront.origin-facing`). Set: the ALB listens on HTTPS 443 from `0.0.0.0/0` (`cli/templates/aws/main.tf#aws_lb_listener`).
- Routing: a service's `public_paths` become path rules; core's `public_port` gets `/*` at priority 50000; `core_public_hosts` become host-header rules to core's `internal_port` at priority 1000; the listener default is a fixed 404 (`cli/templates/aws/main.tf#core-public`, `cli/templates/aws/main.tf#fixed-response`).
- Every ingress route gets a primary and an alternate target group, a production listener rule, and a 5xx alarm on each group. Services other than `egress-proxy` deploy `BLUE_GREEN` with circuit-breaker and alarm rollback; `egress-proxy` deploys `ROLLING` (`cli/templates/aws/main.tf#BLUE_GREEN`, `cli/templates/aws/main.tf#primary_target_5xx`).
- Can't: run an `egress-proxy` service without `certificate_arn`. Its network load balancer listens only on TLS 443 and a `precondition` rejects an empty certificate (`cli/templates/aws/main.tf#the egress-proxy service requires certificate_arn`). The proxy tasks accept their port only from the VPC CIDR (`cli/templates/aws/main.tf#aws_security_group" "egress_proxy"`).
- Can't: omit `services.core.public_port` (`cli/templates/aws/variables.tf#services.core.public_port must be set`).
- `core_public_hosts` without `certificate_arn`, and a region with fewer than two availability zones, are asserted in `check` blocks, not variable validations (`cli/templates/aws/variables.tf#core_hosts_require_direct_tls`, `cli/templates/aws/main.tf#two_availability_zones`). With fewer than two zones `local.azs` is empty and no subnet is declared.
- Can't: plan with the `github_repository` value the CLI writes into a fresh `terraform.tfvars`. `cli/src/terraform.ts#OPERATOR_DEFAULTS` writes `replace-me/repository` and `cli/templates/aws/variables.tf#replace-me/repository` rejects exactly that value until the operator edits it. `github_ref` must be `refs/heads/...` (`cli/templates/aws/variables.tf#github_ref must be an explicit refs/heads/* branch`).
- GitHub deploy role (`cli/templates/aws/main.tf#github_deploy`): assumable only through the account's GitHub OIDC provider by a token whose subject is `<prefix>:environment:<github_environment>` when that variable is set, otherwise `<prefix>:ref:<github_ref>`; `<prefix>` is `github_subject_prefix` or `repo:<github_repository>`. It can push to the stack's ECR repositories, register and deregister the stack's task-definition families, update services in this cluster, `ecs:RunTask` only core's family in this cluster, read and put the contract secrets, use the lock table, and read and write `deployment/layers/*` and `deployment/microvm-images/*` in the object bucket (`cli/templates/aws/main.tf#ManageStackTaskDefinitions`, `cli/templates/aws/main.tf#RunCoreMigrationTask`). It can update and delete only the MicroVM image named by `deploy_microvm_image`; create is granted on `*` (`cli/templates/aws/main.tf#CreateStackMicrovmImage`).
- Can't: delete task definitions with the deploy role; its policy grants register and deregister only. `qm infra delete-task-definitions` calls `ecs delete-task-definitions` (`cli/src/commands/infra.ts#deleteAwsTaskDefinitions`) and needs other credentials.
- Core's task role (`cli/templates/aws/main.tf#task_objects`): object access to the whole bucket, run/suspend/resume/terminate MicroVMs of that one image, pass the MicroVM execution role. The default task role `aws_iam_role.task` gets no policy unless a service with `assume_role_arns` resolves to it. Terraform creates a per-service task role only when `manage_task_role` is true (`cli/templates/aws/main.tf#managed_assume_role_services`). A service's role is its `task_role_arn` if set, else its managed role, else core's or the default role (`cli/templates/aws/main.tf#effective_task_role_arns`); `assume_role_arns` adds one `sts:AssumeRole` policy to that role (`cli/templates/aws/main.tf#managed_service_assume_role`, `cli/templates/aws/main.tf#configured_service_assume_role`).
- Object bucket rules: non-TLS and cross-account access are denied; noncurrent object versions expire after 1 day; objects under `transfer_lifecycle_prefix` expire after 1 day (`cli/templates/aws/main.tf#DenyCrossAccount`, `cli/templates/aws/main.tf#qm-version-cleanup`, `cli/templates/aws/main.tf#qm-transfer-expiry`).
- Terraform writes the `DATABASE_URL` secret value only when `DATABASE_URL` is in `secret_names`, with `sslmode=no-verify` (`cli/templates/aws/main.tf#aws_secretsmanager_secret_version`).
- Destructive defaults are off: `db_skip_final_snapshot`, `ecr_force_delete`, `object_store_force_destroy` default to false and `secret_recovery_window_days` to 7 (`cli/templates/aws/variables.tf#secret_recovery_window_days`). The ALB log bucket is always `force_destroy` (`cli/templates/aws/main.tf#alb_logs`).
- Provider pins: Terraform `>= 1.7`, AWS provider `>= 6.6, < 7.0`; the provider refuses any account other than `account_id` (`cli/templates/aws/versions.tf#allowed_account_ids`).
- The CLI never rewrites `infra/*.tf` after `qm init`. The only writer is `cli/src/commands/init.ts#writeIfAbsent`; init refusal rules: `cli/src/commands/INDEX.md`.
- `qm infra render` rewrites only `infra/terraform.tfvars` (`cli/src/terraform.ts#renderTerraformVars`), and regenerates it whole: variables in `cli/src/terraform.ts#DERIVED_VARS` come from the config (`db_instance_class` keeps the operator's value when `aws.dbInstanceClass` is unset); other variables keep the operator's value only if `infra/variables.tf` declares them or they are in `OPERATOR_DEFAULTS`; anything else in the file, comments included, is dropped (`cli/src/terraform.ts#terraformVars`).
- The current scaffold version is `cli/templates/aws/main.tf#qm_scaffold_version`; the CLI's minimum-version rule is in `cli/src/INDEX.md` (AWS).

MicroVM guest image (`cli/templates/aws/microvm-agent/`):

- The daemon checks no credential and runs commands and file reads and writes as its own user on any path (`cli/templates/aws/microvm-agent/agent.mjs#createServer`). Access control sits in front of it: the AWS client sends a per-MicroVM token in `X-aws-proxy-auth` to the MicroVM endpoint (`src/sandbox/aws-microvm-api.ts#vmFetch`); the local client sends none (`src/sandbox/local-sandbox.ts#async function daemon`).
- Limits in the daemon: request body, stdout and stderr are each capped at 256 MiB (`cli/templates/aws/microvm-agent/agent.mjs#MAX_BUFFER`); `timeoutSec` defaults to 60; a timeout kills with SIGKILL and reports `code: 124, timedOut: true`; `/read` and `/write` move a whole file as base64 in one JSON body. The AWS client splits writes above 32 MiB into parts and joins them with a command (`src/sandbox/aws-microvm-api.ts#writeChunkBytes`).
- It listens on `0.0.0.0`, port `AGENT_PORT` or 8080 (`cli/templates/aws/microvm-agent/agent.mjs#AGENT_PORT`). No image sets `AGENT_PORT`; only `test/local-sandbox.test.ts#AGENT_PORT` does.
- The image installs `gh` and the AWS CLI from arm64 archives only; only Litestream has an architecture switch (`cli/templates/aws/microvm-agent/Dockerfile#linux_arm64`, `cli/templates/aws/microvm-agent/Dockerfile#awscli-exe-linux-aarch64`, `cli/templates/aws/microvm-agent/Dockerfile#LS_ARCH`). Downloads are checked against pinned SHA-256 values and the base image is digest-pinned.

Fly templates (`cli/templates/fly/`):

- `cli/src/backends/fly.ts#deriveToml` rewrites only `app`, `primary_region`, the `[env]` table, and `size`/`memory` under `[[vm]]` (from `config.vms[service]`). Every other line (ports, concurrency limits, health checks, kill timeout, deploy strategy, restart policy) reaches Fly exactly as written here; no config key changes them.
- In `[env]`, a template key is replaced when an override supplies it, dropped when it is in the service's `stackKeys` and nothing supplies it, and otherwise kept verbatim (`cli/src/services.ts#stackKeys`); overrides the template lacks are appended (`cli/src/backends/fly.ts#pendingExtra`). Kept from `cli/templates/fly/core.toml` unless overridden: `PORT`, `DATA_DIR`, `REQUIRE_SIGNED_PORTAL_IDENTITY`, `SANDBOX_BACKEND`, `SECURITY_SCREEN`.
- Only `core` and `egress-proxy` have templates, matching `cli/src/services.ts#SERVICE_NAMES`; `slack` and `auth` run inside core (`cli/src/services.ts#VIRTUAL_SERVICE_NAMES`).

Slack manifests:

- `cli/src/slack-manifests.ts#renderSlackManifests` changes only the display name, description and bot display name (from `config.botName`, default `qm`, and `orgId`) and the SSO redirect URL (`<publicUrl>/auth/callback`). Scopes, events and Socket Mode come from the templates. Output is YAML.
- The SSO manifest is written only when `cli/src/slack-manifests.ts#usesSlackOidc` finds a `slack.com` host in one of four `env.core` OIDC keys.
- `qm outputs` rules: `cli/src/commands/INDEX.md`.

Deployment skill (`cli/templates/deployment/`):

- `qm init`, for every target, copies `deployment.md` to the deployment root, and `SKILL.md`, `agents/openai.yaml` and the references `fly`, `aws`, `render`, `slack`, `email` to `.codex/skills/deploy-qm/` (`cli/src/commands/init.ts#scaffoldDeploymentSkill`). Existing files are left untouched, and the CLI never updates a deployment's copies later.

Package and image manifest:

- Requires Node 24 or later (`cli/package.json#"engines"`). The package ships `dist`, `templates` and `manifest.json` (`cli/package.json#"files"`).
- `cli/src/manifest.ts#manifestRef` and `sandboxBaseRef` throw unless the reference ends in `@sha256:` plus 64 hex digits.
- There is no template directory for the `docker` or `render` target: their scaffolds are inline strings in `cli/src/provider-scaffold.ts#dockerScaffold` and `cli/src/provider-scaffold.ts#renderScaffold`.

## State

- `cli/manifest.json`: image references for `core`, `egress-proxy` and the sandbox base; how CI pins it at publish: `.github/INDEX.md` (State).
- `cli/dist/`: build output, ignored by `cli/.gitignore`.
- Files these templates become in a deployment directory: `infra/main.tf`, `infra/outputs.tf`, `infra/variables.tf`, `infra/versions.tf`, `infra/terraform.tfvars`; `deployment.md`; `.codex/skills/deploy-qm/...`; `slack-app-manifest.yml`, `slack-sso-manifest.yml`; `.generated/fly/<appPrefix>/<service>.fly.toml` (`cli/src/backends/fly.ts#writeDerived`).
- Durable AWS resources the scaffold declares: RDS instance `<cluster>-core`; the object bucket (versioned; prefixes `deployment/layers/`, `deployment/microvm-images/`, the transfer prefix); Secrets Manager secrets `<secrets_prefix><name>`; DynamoDB table `<cluster>-deploy-locks` (lease rules: `cli/src/INDEX.md` State); CloudWatch log groups `/ecs/<ecs_service>` and `/aws/lambda/microvms/<image>` with 30-day retention.
- Terraform outputs (`cli/templates/aws/outputs.tf`) are not read by code; the operator copies them into the config.
- Env: the daemon reads `AGENT_PORT`. The fixtures set `FLY_BIN` (read by `cli/src/util.ts#flyBin`) and `FAKE_FLY_LOG`, and prepend a fake `git` to `PATH` (`cli/test/render-fixture.ts#process.env.PATH`).
- In memory only, per test: the fake Render cloud in `cli/test/render-fixture.ts#renderState` (services, env vars, deploys, projects, custom domains, one database).

## Already here, don't rebuild

- Two builders of the MicroVM image zip: `cli/src/commands/infra.ts#microvmBuildArchive` (used by `qm infra build-image`; in-process zip writer; key `deployment/microvm-images/<sha256>.zip`) and `scripts/aws-build-sandbox-image.ts` (shells out to `zip`; configured by `AWS_SANDBOX_*` env; key `deployment/microvm-images/<imageName>.zip`).
- Two builders of the local sandbox image: `cli/src/backends/docker.ts#ensureLocalSandboxImage` (docker target; daemon at `/opt/qm/agent.mjs`) and the repository script (see root `INDEX.md`, Entry points, Sandbox images).
- Two Slack bot manifests: `cli/templates/slack-manifest.json` is the one the CLI and core use. `src/slack/manifest.json` is read only by tests.
- Template lookup: each reader has its own two-path resolver, source layout first and built `dist/` layout second (`cli/src/provider-scaffold.ts#template`, `cli/src/commands/init.ts#template`, `cli/src/slack-manifests.ts#template`, `cli/src/commands/infra.ts#asset`, `cli/src/backends/fly.ts#flyTemplateRoot`, `cli/src/manifest.ts#readSibling`, `cli/src/preflight.ts#cliPackagePath`). The `dist/` layout nests one directory deeper; there is no shared helper.
- Blue/green for AWS is already declared in Terraform: target-group pairs, production listener rules, 5xx alarms and rollback (`cli/templates/aws/main.tf#advanced_configuration`).
- Slack app creation link from a manifest: `cli/src/slack-manifests.ts#slackManifestCreationUrl`.
- Fake Render API for tests: `cli/test/render-fixture.ts#fakeRender` (not yet deployed) and `cli/test/render-fixture.ts#deployedRender` (after one `backend.up`). `c.calls` records every request, `c.intercept` overrides one, `cli/test/render-fixture.ts#writes` and `cli/test/render-fixture.ts#deployedCommits` summarize them.
- Two functions named `fakeFly`: `cli/test/fly-fixture.ts#fakeFly` is for in-process tests (sets `process.env.FLY_BIN`, the test supplies the script body, returns `restore`); `cli/test/e2e/harness.ts#fakeFly` writes a canned `flyctl` for subprocess runs, and `cli/test/e2e/harness.ts#fakeFlyEnv` returns the env to pass to `runCli`.
- Two config writers: `cli/test/config-fixture.ts#withConfig` and `withAws` (temp dir, removed after the callback) for unit tests; `cli/test/e2e/harness.ts#writeConfig` writes into a directory the e2e test owns.
- Console capture: `cli/test/console-capture.ts#captureConsole`, `quiet`, `captureOutput`, `captureOutputAsync`. Scoped `process.env` changes: `cli/test/deployment-layer-fixture.ts#withEnv`. A minimal sandbox layer on disk (two skills, one tool): `cli/test/deployment-layer-fixture.ts#writeLayer`.
- Lock waits without real time: `cli/test/lock-fixture.ts#hurryLockClock` makes each `Date.now()` call advance one second.
- Subprocess runs of the CLI: `cli/test/e2e/harness.ts#runCli`. Docker e2e helpers: stand-in service images that print the readiness lines and serve on 8000 (`cli/test/e2e/harness.ts#standInCheckout`, `standInPlugin`), `dockerAvailable`, and cleanup by the `qm.org` label (`cli/test/e2e/harness.ts#dockerCleanup`).

## Files

| File                                            | What it is                                                                                                                                                                                            |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cli/.gitignore`                                | Ignores `dist/`.                                                                                                                                                                                      |
| `cli/LICENSE`                                   | MIT license text for the package.                                                                                                                                                                     |
| `cli/bin/qm.ts`                                 | Executable entry; calls `main` from `cli/src/cli.ts`.                                                                                                                                                 |
| `cli/manifest.json`                             | Image references the CLI deploys: `sandboxBase`, `services.core`, `services.egress-proxy`.                                                                                                            |
| `cli/package.json`                              | Package `@yc-software/qm`: bin `qm`, export `./contract`, Node >= 24, shipped files, build and test scripts, dependencies `nodemailer` and `yaml`.                                                    |
| `cli/templates/aws/main.tf`                     | The AWS stack: network, ALB, CloudFront, ECS services, ECR, RDS, object bucket, secrets, lock table, IAM roles, alarms. Carries `qm_scaffold_version`.                                                |
| `cli/templates/aws/microvm-agent/Dockerfile`    | Guest image for agent computers on Lambda MicroVMs: Node 24, Python venv, git, `gh`, AWS CLI, Litestream; starts `agent.mjs`.                                                                         |
| `cli/templates/aws/microvm-agent/agent.mjs`     | Exec daemon inside an agent computer: `/health`, `/exec`, `/write`, `/read` over HTTP.                                                                                                                |
| `cli/templates/aws/outputs.tf`                  | Terraform outputs: ALB, egress-proxy and CloudFront hostnames, cluster, role ARNs, bucket, `core_object_store_environment`.                                                                           |
| `cli/templates/aws/variables.tf`                | Input variables with validations and defaults; the `services` object type; the `core_hosts_require_direct_tls` check.                                                                                 |
| `cli/templates/aws/versions.tf`                 | Terraform and provider version pins; AWS provider locked to `account_id`.                                                                                                                             |
| `cli/templates/deployment/SKILL.md`             | Skill `deploy-qm`: front matter and short instructions that point at `deployment.md` and the references.                                                                                              |
| `cli/templates/deployment/agents/openai.yaml`   | Display name, short description and default prompt for the skill.                                                                                                                                     |
| `cli/templates/deployment/deployment.md`        | The seven-step deployment workflow an agent follows in a deployment directory, from collecting choices to the handoff.                                                                                |
| `cli/templates/deployment/references/aws.md`    | AWS steps: preflight, Terraform apply, image build, deploy order, scaffold upgrade and the manual move from `web-ui`/`portal` services to core.                                                       |
| `cli/templates/deployment/references/email.md`  | Sign-in email setup: Resend or SMTP, Gmail and SES recipes, invitation emails, who may sign in.                                                                                                       |
| `cli/templates/deployment/references/fly.md`    | Fly.io steps: preflight, deploy order, upgrade from separate web UI, portal and auth apps, `qm ui publish`, proof and routine commands.                                                               |
| `cli/templates/deployment/references/porter.md` | Porter steps driven by the Porter CLI and dashboard instead of `qm` commands.                                                                                                                         |
| `cli/templates/deployment/references/render.md` | Render steps: config keys, deploy order, published-app storage, upgrade from separate services, rollback and purge.                                                                                   |
| `cli/templates/deployment/references/slack.md`  | The two Slack apps (bot and SSO): how to create each and the `env.core` values for Slack sign-in.                                                                                                     |
| `cli/templates/fly/core.toml`                   | Base Fly config for core: front door on 8000, health checks on 8080 and 8000, blue/green deploys, `performance-2x` with 4 GB.                                                                         |
| `cli/templates/fly/egress-proxy.toml`           | Base Fly config for the egress proxy: TCP service on 48080 behind TLS 443, `shared-cpu-1x`.                                                                                                           |
| `cli/templates/slack-manifest.json`             | Slack bot app manifest: Socket Mode, bot scopes, bot events, agent view. Also read by core.                                                                                                           |
| `cli/templates/slack-sso-manifest.json`         | Slack sign-in app manifest: user scopes `openid`, `profile`, `email` and a redirect URL placeholder.                                                                                                  |
| `cli/test/config-fixture.ts`                    | Temp-directory config files for unit tests. Exports `withConfig`, `withAws`, `AWS`, `AWS_CORE`.                                                                                                       |
| `cli/test/console-capture.ts`                   | Swaps `console.log`, `warn` and `error` to collect lines. Exports `captureConsole`, `quiet`, `captureOutput`, `captureOutputAsync`.                                                                   |
| `cli/test/deployment-layer-fixture.ts`          | Sandbox-layer fixture. Exports `SECRET`, `writeLayer`, `makeConfig`, `withEnv`.                                                                                                                       |
| `cli/test/e2e/harness.ts`                       | E2E helpers: `runCli` (spawns `bin/qm.ts`), temp dirs, `writeConfig`, stand-in Docker images, Docker inspection and cleanup, fake `flyctl`.                                                           |
| `cli/test/fly-fixture.ts`                       | Fly unit-test fixture. Exports `repoRoot`, `S3_ENV`, `flyConfig`, `writeDotEnv`, `fakeFly`.                                                                                                           |
| `cli/test/lock-fixture.ts`                      | `hurryLockClock`: mocks `Date.now` to jump one second per call.                                                                                                                                       |
| `cli/test/render-fixture.ts`                    | In-memory fake of the Render REST API over mocked `fetch`, plus a Render deployment directory. Exports `deployment`, `fakeRender`, `deployedRender`, `addReportsPlugin`, `deployedCommits`, `writes`. |
| `cli/tsconfig.build.json`                       | Build config: emits `bin/` and `src/` to `dist` with declarations and rewritten `.ts` import extensions; excludes tests.                                                                              |
| `cli/tsconfig.json`                             | Typecheck config: strict, `nodenext`, `erasableSyntaxOnly`, `.ts` import extensions, no emit; includes `bin`, `src`, `test`.                                                                          |

## Tests

- Run in `cli/`: `npm test` is `node --test test/*.test.ts` (Node runs the `.ts` files directly); `npm run test:e2e` runs `test/e2e/*.e2e.test.ts`. CI runs them in the `cli` job (see `.github/INDEX.md`).
- The tests under `cli/test/` need no model or browser, and no Postgres except the container the Docker lifecycle e2e starts. External CLIs are fakes chosen by `AWS_BIN` and `FLY_BIN` or put first on `PATH`. `cli/test/e2e/docker-lifecycle.e2e.test.ts` needs a real Docker daemon and skips without one. `cli/test/e2e/aws-terraform.e2e.test.ts` runs real `terraform` on the scaffold; it skips only when `QM_TEST_TERRAFORM` is unset and `terraform` is absent, and fails when the variable names something that does not run.
- `cli/test/terraform.test.ts`: tfvars re-render keeps operator values; most of the rest is regexes over `main.tf`, `variables.tf` and `versions.tf` by IAM `Sid` and resource name, so renaming either fails it.
- `cli/test/microvm-dockerfile.test.ts` is source-text regexes over the guest `Dockerfile` (digest pin, checksums, package names).
- `cli/test/manifest-template.test.ts`: the bot template's scopes and events must equal those in `src/slack/manifest.json`.
- `cli/test/package.test.ts` packs and installs the tarball (it runs under `npm test` and `test:pack`; needs `npm` and the build): pins the packed file list including `references/porter.md`, the placeholder digests, the `./contract` export, and wording in `deployment.md`.
- `cli/test/init.test.ts` and `cli/test/render-init.test.ts` require the scaffolded Markdown to exist and contain given wording.
- `test/local-sandbox.test.ts` spawns the real `agent.mjs` on a free port and runs commands through it on the host.
- `test/deployment-skill.test.ts` requires `SKILL.md` and all six references, `porter` included, under `cli/templates/deployment/`.
- The deployment stack tests import `@yc-software/qm/contract`; CI builds the CLI before running them (`.github/workflows/cicd.yml#Deployment stack contracts`).
- `cli/test/fixtures/imagefrom-stack.json` is a config used only by `cli/test/fly-derive.test.ts`.

## Traps

- `cli/manifest.json` in the repository is not usable: registry `registry.invalid`, digests of 64 `a`. Real pins exist only in a published package. From a checkout the docker target pulls this placeholder (image rules: `cli/src/backends/INDEX.md`). `cli/src/manifest.ts#isPlaceholderRef` is how code detects the placeholder.
- `agent.mjs` sits under `templates/aws/` but is also the daemon of local Docker sandboxes. A change to its protocol affects both sandbox backends.
- The Fly templates are not free-form samples: their `acme` values are what the `acme` stack derives, and `cli/test/fly-derive.test.ts#byte-for-byte` holds template, stack config and `deriveToml` together.
- In both Fly templates `kill_signal` and `kill_timeout` are written after the `[[vm]]` header with no table header between (`cli/templates/fly/core.toml#kill_timeout`, `cli/templates/fly/egress-proxy.toml#kill_timeout`).
- `cli/templates/slack-manifest.json` is part of core's runtime: moving or renaming it breaks `src/surfaces/slack-manifest.ts#loadTemplate` and the `COPY` in `deploy/core/Dockerfile`.
- `cli/templates/aws/outputs.tf#microvm_execution_role_arn` outputs the input variable `deploy_microvm_execution_role_arn`, not the role `aws_iam_role.microvm_execution` that `main.tf` creates. They name the same role only while the variable keeps the value `cli/src/terraform.ts#derivedValues` computes (`<cluster>-microvm-exec`); `env.core.AWS_DEPLOY_EXEC_ROLE_ARN` changes the variable, and core's `iam:PassRole`, but not the created role.
- `cli/templates/aws/main.tf#aws_lb_listener_rule` ignores changes to `action`; the rule is handed to ECS as `production_listener_rule`.
- `cli/templates/deployment/deployment.md#references/porter.md` sends a Porter operator to a file that `qm init` does not copy. `porter.md` and `email.md` also name paths that exist in the QM source repository, not in a deployment directory (`cli/templates/deployment/references/porter.md#porter/apps/`, `cli/templates/deployment/references/email.md#plugins/auth/src/hash-password.ts`).
- The upgrade script in `cli/templates/deployment/references/aws.md#renderTaskDefinition` imports `loadConfigAt` and `renderTaskDefinition` from `@yc-software/qm/contract`; renaming either export in `cli/src/contract.ts` breaks that text.
- `cli/test/render-fixture.ts` asserts inside its fake handlers (for example Postgres version `18`, `autoDeploy` `no`, the bearer token). A change to the request shape fails inside the fixture, with the stack pointing here rather than at the test.
- `cli/test/render-fixture.ts#deployment` puts a fake `git` first on `process.env.PATH` for the whole test process and restores it in `t.after`; `cloud` replaces `globalThis.fetch` through the test's `t.mock`.
- `cli/test/e2e/harness.ts#runCli` merges the repository root `.env` into the child environment unless the call passes `withRepoEnv: false`, so a developer's `.env` can change e2e results.
- `cli/test/e2e/harness.ts#dockerCleanup` also deletes the CLI's state directory for that org, `cli/src/state.ts#deploymentDir`, under `XDG_CONFIG_HOME` or `~/.config`.
- `cli/test/e2e/harness.ts#FakeFlyOpts` declares `logPath` and `fakeFlyEnv` passes it, but `fakeFly` never reads it; the fake logs to the path in `FAKE_FLY_LOG`.
- `cli/test/config-fixture.ts#writeConfig` adds `env.core.AWS_DEPLOY_IMAGE` and an `https` `publicUrl` whenever `target` is `aws`; a test's own value for either still wins.
