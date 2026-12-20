# Deployment directory contract

Contract v1 makes a QM deployment a committed, portable directory. The `qm` CLI is the only interpreter of that directory: it validates the same inputs it uses to render containers, task definitions, secret routing, and the agent-computer layer.

## Layout

`package.json` pins the `@yc-software/qm` deployment engine at the exact version that scaffolded the directory, so the directory records which CLI interprets it rather than drifting with whatever version an operator has installed; `contract: 1` remains only the compatibility floor. `package-lock.json` records the installed artifact. `qm.config.jsonc` is the deployment config. `deployment.md` and `.codex/skills/deploy-qm/` are materialized package assets an operator can hand to an agent. `sandbox/` adds tools and skills to agent computers; `plugins/` adds services; `sandbox-providers/` adds sandbox providers to core; `.env.example` documents the computed secret names; `.env` supplies local values and is never committed. `qm init` writes `slack-app-manifest.yml` for the optional Socket Mode bot. It also writes `slack-sso-manifest.yml` only when the portal is configured to use Slack OpenID. `qm slack render` refreshes the applicable manifests after `publicUrl` changes, and `qm outputs` returns their creation links and the web coordinates. `qm init --target aws` also vendors the reference `infra/` Terraform module and its derived `terraform.tfvars`; the copy belongs to the deployment after generation. Init never overwrites an existing deployment config.

The sandbox layout is:

```text
sandbox/
  Dockerfile
  tools/<id>/tool.json
  tools/<id>/<binary>
  skills/<id>/SKILL.md
  skills/<id>/<text assets>
```

The Dockerfile is optional when every declared binary is present in its tool directory. Skill assets delivered through the deployment-layer API are text in v1. Executable text scripts can be delivered as skill assets. Native binary tools must already be installed in the platform image.

The sandbox provider layout is:

```text
sandbox-providers/
  <id>/index.ts
  <id>/<other files it imports>
```

Each directory is one [sandbox provider](./sandbox-providers.md): code that core loads at boot and runs beside its built-in providers. `qm check` validates the ids and the layout without running the code. A core source build on the `docker` and `aws` targets (`qm up --build-from`) puts the directory in the core image; any other `qm up` of core refuses while the directory exists, because the released core image and the other targets' builds would leave it out.

## Configuration

The root object requires `contract: 1`, `orgId`, `publicUrl`, `target`, and `services` including `core`. On AWS the sandbox substrate is an explicit choice: omitting the `sandbox` block runs named Lambda MicroVM images; declaring one requires `sandbox.backend` — `"sprites"` runs Fly Sprites, `"aws"` states the MicroVM default in the file. Unknown contract majors fail closed. `target` is `docker`, `fly`, or `aws`.

Common optional fields select the model, plugins, extra skill directories, per-service non-secret environment values, image overrides, sandbox settings, and an external security screen. `botName` (at most 31 characters, so the generated "`<botName>` SSO" app name fits Slack's 35-character cap) names the bot everywhere users see it — the generated Slack app manifests, the prompt identity, and sign-in pages — and `orgName` (at most 40) is how the bot refers to the organization; both default to neutral values and can be changed live from the Admin page's Branding card, which then takes precedence over the deployed values. `sandbox.backend` selects the aws-target sandbox substrate (see above); `sandbox.baseImage` records the digest-pinned build input for local layer builds, and on Render names the image (with its tag) that computers start from, overriding the package's pinned sandbox base; `sandbox.env` is non-secret runtime environment; `sandbox.secretEnv` lists org-wide secret names whose values are forwarded to every sandbox. `securityScreen` sets `mode` (`off`, `observe`, or `enforce`) and `classifier` (`model`, the default, or `proxy`). A proxy classifier adds a lowercase `provider` label and an HTTPS `endpoint`, and requires `secretEnv.core.SECURITY_SCREEN_PROXY_TOKEN`. Absence disables screening. See "Content screening" below.

Fly requires `region` and `flyOrg`. AWS requires a 12-digit account, region, deployment label, ECS cluster, deploy-role ARN, Secrets Manager prefix, DNS-valid Cloud Map namespace, and an entry for every enabled first-party service and discovered plugin containing a unique valid ECR repository, a unique valid ECS service, and a valid Fargate CPU/memory combination. The cluster is constrained so every IAM, RDS, ALB, and related name derived by the reference module is valid. `imageLabel` identifies the complete deployment manifest used by rollback and live drift checks; the matching OCI/ECR tag is a convenience pointer. Workloads may also set `arm64`/`amd64` architecture, non-secret build arguments, or role ARNs. External prebuilt images must declare their architecture; built-in workloads default to amd64 to match published images, while source-built plugins default to arm64. Explicit architecture choices are honored for source builds. Cloud Map names are the private workload addresses. The reference AWS module exposes CloudFront over HTTPS and restricts its HTTP ALB origin to CloudFront's managed origin prefix. With portal enabled, it is the ALB's sole target; access to private core, web, and admin surfaces requires signed portal identity. Without portal, only core is an ALB target. A real deployment requires an HTTPS `publicUrl`.

`publicUrl` is the one public coordinate. The CLI derives the core, Slack, web, admin, and portal URL environment from it. Config `env` is for non-secret values only; secret-shaped keys are rejected.

## Security screen proxy

The proxy endpoint receives one or more HTTPS `POST`s per bounded classification with `content-type: application/json`, the routed token in `x-api-key`, redirects disabled, and this body:

```json
{
  "text": "untrusted content",
  "hook": "user_input",
  "metadata": {
    "surface": "webhook",
    "origin": "automation",
    "qm": {
      "request_id": "uuid",
      "input_index": 0,
      "chunk_index": 0,
      "chunk_count": 1
    },
    "provider-label": {
      "request_id": "uuid",
      "input_index": 0,
      "chunk_index": 0,
      "chunk_count": 1
    }
  }
}
```

`hook` is `user_input` or `tool_response`; metadata fields appear only when known. The chunk coordinates are also mirrored under the configured provider label so a direct provider endpoint can consume its own namespace without a built-in adapter. Inputs are capped at 16,000 characters and split into overlapping 1,600-character requests with at most two in flight per classification. All chunks share a request ID. A successful provider returns finite `score` and `threshold` numbers from zero through one plus an optional lowercase `primary_outcome` label:

```json
{
  "score": 0.91,
  "threshold": 0.7,
  "primary_outcome": "prompt_injection"
}
```

A chunk whose score is at or above its threshold resolves to Strict, and any Strict chunk makes the whole classification Strict. When chunks agree, the highest-scoring result supplies the diagnostics. The configured provider is an audit label and metadata namespace, not a built-in adapter name, so any service implementing this contract can be selected. Throttled requests retry with bounded backoff inside the classification deadline. Invalid responses, timeouts, redirects, and other provider errors are unavailable classifications, audited as `error`. Observe mode changes authority, not disclosure: it still sends the full screened content to the configured endpoint, so operators must trust that provider with external messages, files, and surface results.

## Spend export

`secretEnv.core.SPEND_EXPORT_TOKEN` (at least 32 characters, without surrounding whitespace, and distinct from every other environment value) turns on `GET /v1/spend/export?from=YYYY-MM-DD&to=YYYY-MM-DD` for an external spend or chargeback system. Requests send `Authorization: Bearer <token>`; the window is whole UTC days, half-open, and at most 93 days long. The response carries `scopeId`, the `window`, `asOf` when the report is served from saved daily totals, `rows` at the Spend page's ledger grain — one per UTC day, scope, source, cron and model — each with `scopeId`, `kind`, `principalId` (people only, after identity links), `displayName`, `source` (`live`, or the background kind: `cron`, `loop`, `swarm`, `webhook` or `monitor`), `cronId` (the cron that ran it, including its subagents' calls, else `null`), `calls`, `costUsd` and the four token counts, and `crons`: each billed cron's `id`, `title`, `owner`, `ownerScopeId`, `schedule`, `enabled` and `archived`, without its task. A deleted cron keeps its `cronId` on rows but has no `crons` entry. `costUsd` is the same estimate the admin Spend page shows, not a provider bill. Without the secret the route answers 404, and every export is audited as `spend.export`. Callers may use the public URL; the front door forwards this route to core.

The same token turns on `GET /v1/apps/export?principalId=<id>`, so an external directory can show a person the apps they can open. It answers with the `principalId` it checked and `apps`: the apps on that person's Apps page that are not archived (their own, and those shared with them, with a channel, team or group they belong to, or with the org), with `id`, `name` and `displayName` when set, `url` (or `null`), `createdBy`, `owned` (the app lives in the person's personal scope; otherwise it reaches them through a share, even if they created it), the person's `permission` (`read` or `write`), and `updatedAt`, `lastAccessAt` (anyone's last open) and `viewedAt` (this person's last signed-in page load) in epoch milliseconds when known. Opening an app still goes through the app's own access check. Every request is audited as `app.export` with the person as its resource, and the front door forwards this route to core too.

## Secrets

First-party services publish a typed `SecretSpec` schema. The CLI combines the enabled services and feature predicates with plugin `secrets` and `sandbox.secretEnv` to form the computed secret set. That same schema determines which task receives each secret. Core validates its own required runtime secrets at production boot.

`init` renders the set as `.env.example`; that file has names and descriptions, never values, and is not an input to deployment. Operators place values in gitignored `.env`. Docker reads the file locally. `qm secrets push` uploads supplied operator-managed values to Fly secrets or AWS Secrets Manager without printing them. Terraform owns `DATABASE_URL` on AWS because it owns RDS. `doctor` treats missing and placeholder required values as failures and reports absent optional plugin secrets without blocking deployment.

## Tool descriptors

Only `id` is required. The remaining fields buy these runtime guarantees:

| Field                       | Guarantee                                                                                                                                                                                                                                                                                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `label`                     | Human-readable name in resident-login status.                                                                                                                                                                                                                                                                                  |
| `advertise`                 | Added to the agent computer's installed-CLI list.                                                                                                                                                                                                                                                                              |
| `hints`                     | Added to the model's deployment-tool guidance.                                                                                                                                                                                                                                                                                 |
| `auth.check`, `auth.reauth` | Merged into the resident-login connector registry.                                                                                                                                                                                                                                                                             |
| `auth.credentialPaths`      | One `$HOME`-relative set of `{ path, kind }` entries drives resident capture, ephemeral linking, and device-flow persistence. Each entry explicitly declares `file` or `directory`; absolute paths and traversal are rejected, and `.ssh` warns.                                                                               |
| `egress`                    | Validated as host names and checked for dangerous wildcards. Runtime enforcement is not claimed in v1.                                                                                                                                                                                                                         |
| `approvals`                 | Appended to the command-policy floor. A rule may deny or require approval for its own tool; it may never add an allow or loosen administrator policy.                                                                                                                                                                          |
| `install.binary`            | Must be present in the layer, declared under `install.files`, or installed by its Dockerfile; the image build checks PATH.                                                                                                                                                                                                     |
| `install.files`             | UTF-8 text files beside `tool.json` with an absolute destination under `/usr/local/bin/` or `/usr/local/lib/` and an octal mode (default `0755` under bin, `0644` under lib). They ride the layer bundle and every sandbox backend converges them on each provision by content hash, so a tool reaches imageless machines too. |

Raw approval patterns must start with the canonical `\b<install.binary-or-id>\b` boundary and cannot use a top-level alternative, so every match begins with their own tool; nested alternatives after that prefix remain available. A `command` rule is safely anchored to that same effective binary by the CLI. Duplicate tool ids and duplicate skill names fail. Skills require `name` and `description` frontmatter.

Deployment-specific safety belongs here too. For example, an ambiently authenticated CLI declares a deny `approvals` rule for its login command, a `hints` entry telling the model not to log in, and its `auth.credentialPaths`; generic core carries no vendor-specific command exception or credential path.

## Delivery and pins

When `sandbox/` exists, every `up` sends its descriptors and complete text skill trees to source-authenticated `PUT /v1/deployment-layer`. Without `sandbox/`, `up` skips layer sync and leaves the deployed layer unchanged. Core validates submitted bundles again, stores them in Postgres table `deployment_layer`, versions them by a canonical SHA-256 content hash, records an audit event, loads them into the deployment's shared skill catalog before serving and on every core when they change, and returns the restorable bundle with its metadata and resolved runtime state from source-authenticated `GET /v1/deployment-layer`. Every tenant reads layer-owned skills from that catalog, so a removed skill disappears everywhere at once; a tenant keeps its own rows only for skills it edited or archived. Filesystem `DEPLOYMENT_LAYER` remains a bootstrap input for local and recovery use.

The sandbox handoff is a layer content hash. Sprites boxes boot the platform's stock image; the layer's tool descriptors and skills arrive through the deployment-layer sync. AWS with `sandbox.backend: "aws"` (or no sandbox block) uses `infra build-image` to package the guest agent as a Lambda MicroVM image and records its immutable image version and execution role. Service task definitions use immutable pins, not mutable tags.

Postgres stores create their tables lazily with idempotent DDL through the shared pool. The Terraform module creates RDS and its `DATABASE_URL` secret. On AWS, `up` records a point-in-time restore point before its first mutation — refusing an unavailable database, one whose automated-backup retention is below `aws.dbRetentionMinDays` (default 1), or one whose `LatestRestorableTime` lags more than `QM_AWS_DB_MAX_RESTORE_LAG_MS` (default 10 minutes) — timestamped in the deployment manifest it precedes, and re-checked after the roll (a note while the backup stream is still inside the allowed lag, a loud warning once the restore point has gone uncovered longer than that, since a point is restorable only once the stream covers it and only within the retention window); `aws.predeployDbSnapshot: false` opts a deployment out. Restore remains operator-run: `rollback` prints the restore point (or the legacy snapshot on older manifests) alongside the code it rolls back.

## Targets and prerequisites

| Requirement                                                                                |                          Docker |                             Fly |                                             AWS |
| ------------------------------------------------------------------------------------------ | ------------------------------: | ------------------------------: | ----------------------------------------------: |
| Node 24 and `qm` CLI                                                                       |                             yes |                             yes |                                             yes |
| Docker daemon                                                                              |                             yes |                      build path |                       image transfer/build path |
| Agent-computer image and credentials                                                       |      Fly app for real execution |        Fly app and scoped token | Lambda MicroVM image/version and execution role |
| Slack bot app created from generated manifest, bot token, app token                        |              when Slack enabled |              when Slack enabled |                              when Slack enabled |
| Admin email, verified sender, and a Resend key or SMTP credentials                         | with the built-in `auth` broker | with the built-in `auth` broker |                 with the built-in `auth` broker |
| Slack SSO app, client id/secret, team gate, and exact `<publicUrl>/auth/callback` redirect |            only with Slack OIDC |            only with Slack OIDC |                            only with Slack OIDC |
| Postgres                                                                                   | local container or supplied DSN |       Fly Postgres/supplied DSN |                                   Terraform RDS |
| AWS credentials, ECS/ECR/RDS/ALB/Cloud Map, exact GitHub OIDC trust                        |                              no |                              no |                                             yes |

`doctor` checks target resources read-only. When user-owned CI is requested, the AWS account must already have the account-level GitHub provider at `arn:aws:iam::<account-id>:oidc-provider/token.actions.githubusercontent.com`; check it with `aws iam get-open-id-connect-provider --open-id-connect-provider-arn <arn>` and, if absent, have an account administrator run `aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com --client-id-list sts.amazonaws.com`. The AWS doctor verifies ECS, ECR, RDS, CloudFront-to-ALB routing, the deploy role and its exact operator-owned GitHub repository plus configured branch or environment trust, required secret values, and the Lambda MicroVM image pin. Environment-based trust must be paired with GitHub deployment-branch restrictions because its OIDC subject does not contain a branch. Fork pull requests cannot assume the deploy role. No workflow in the qm source repository deploys a production stack.

## Commands, conformance, and versioning

The normal gate order is `check`, `doctor`, `plan`, `up --yes`, then `check --live`. On AWS with MicroVM sandboxes, `infra build-image` precedes `plan`. First-party services come from the package's matching image manifest; `--build-from` explicitly builds modified services from a source fork or contributor checkout; use the checkout's CLI when changing deployment logic too. `check` is static and has JSON output keyed to clause ids. `doctor` makes read-only external checks. `plan` renders without mutation. On AWS, rollback restores the prior recorded deployment manifest as one unit under the deployment lease; `--to` selects another complete manifest by manifest id or recorded release label. Because rollback restores code and configuration but never data, it prints the pre-deploy database point-in-time restore timestamp recorded on the deployment it rolls back (or the legacy snapshot for older manifests). On Render, rollback builds and deploys the selected commit with the current service settings and secret values. It can take as long as a normal deployment. `--to` selects a recorded release by label, commit, or deploy ID, or selects a full commit. Without `--to`, an interrupted rollback resumes its saved target. An explicit `--to` replaces that target and deploys all services in the selected release. Render accepts operator-owned HTTPS origins for `publicUrl` and `apiUrl` and manages them as Render custom domains. Fly and Docker do not claim rollback.

Render Sandboxes require `DATABASE_URL` in production, including when credentials enable Render as a secondary backend. They also require `RENDER_SANDBOX_IMAGE`, which `qm up` sets from `sandbox.baseImage` or the package's pinned sandbox base; a CLI built from source pins none, so set `sandbox.baseImage` there. `SANDBOX_TIMEOUT_SEC` must stay at least 60 seconds below the 24-hour lifetime of disposable Render sandboxes whenever Render is enabled. Unconfirmed resource and storage-job submissions remain pending until Render reports their result. A retry or purge stops while a submission is unresolved. A crash before submission can require operator reconciliation; clear a pending record only after its outcome is confirmed.

AWS `aws.dbInstanceClass` selects the RDS class rendered as `db_instance_class` and defaults to `db.t4g.small`. Operators set `db_backup_retention_days` in `infra/terraform.tfvars` to override its 35-day default. `aws.dbRetentionMinDays` is separate: it is the minimum retention that `qm up` accepts for its restore-point safety check and does not configure RDS. Before applying, the account must permit the chosen class and retention in the selected region and account plan; AWS availability and plan restrictions vary, and the rest of the deployment is not guaranteed to fit any free tier.

Upgrading the CLI alone does not update vendored Terraform. Existing deployments must preserve their customized Terraform and tfvars, copy only the validated `db_instance_class` variable (including its `db.t4g.small` default) from the current `infra/variables.tf` scaffold, and change only the RDS assignment to `instance_class = var.db_instance_class` before setting `aws.dbInstanceClass`; then run `qm infra render` and review the Terraform plan before applying.

AWS `up` is mutually excluded by a DynamoDB lease, verifies RDS continuous backups and records the exact pre-mutation restore point, registers digest-pinned task definitions, enables the ECS circuit breaker, updates services, and waits stable. AWS `check --live` compares environment, secret routing, task definitions, and the configured release label in both directions. Fly `check --live` verifies every configured workload has a live image-bearing machine and the public health endpoint responds. `qm conformance` remains the later cross-check between the static contract and core's resolved deployment-layer descriptors.

The semver-stable `@yc-software/qm/contract` export contains only config loading, layer validation/parsing, env derivation, approval compilation, and the contract version; AWS task rendering joins it with the AWS backend. A new incompatible directory shape increments the contract major. A CLI may add optional fields within a major.

Built-in targets live in one registry that owns discovery, initialization files and ignores, accepted deploy flags, backend creation, and provider output coordinates. To add one, implement that provider contract and backend lifecycle (`up`, status, logs, down, rollback, doctor, secret delivery, and live checking), add a namespaced config block and templates, render through the shared environment and secret pipelines, document prerequisites honestly, and add conformance fixtures. Loading arbitrary provider packages at runtime is outside contract v1.

## Clause status

| Clause                      | Status         | Verifier                                                                         |
| --------------------------- | -------------- | -------------------------------------------------------------------------------- |
| `config.v1`                 | ENFORCED       | `loadConfigAt`, `qm check`                                                       |
| `config.no-secret-values`   | ENFORCED       | `qm check`                                                                       |
| `secrets.computed-set`      | ENFORCED       | typed schema, `qm check`                                                         |
| `sandbox.descriptors`       | ENFORCED       | `validateSandboxLayer`, core PUT validation                                      |
| `sandbox.approvals-tighten` | ENFORCED       | descriptor parsers, command-policy composition                                   |
| `runtime.layer-resolved`    | ENFORCED       | deployment-layer store/API and core PUT validation, `qm conformance` cross-check |
| `aws.rendered-task`         | ENFORCED       | `renderTaskDefinition`, AWS `plan`/`up`, digest and task-diff tests              |
| `aws.live-drift`            | ENFORCED       | `qm check --live`, bidirectional task/environment/secret/release checks          |
| `sandbox.egress`            | VALIDATED-ONLY | wildcard/host warnings in `qm check`; no runtime enforcement claimed             |
| `sandbox.aws-substrate`     | ENFORCED       | Lambda MicroVM image/version validation and live drift                           |
| `target.provider-registry`  | ENFORCED       | provider registry and packed-artifact tests                                      |

ENFORCED means code rejects or tests the clause today. VALIDATED-ONLY means the directory is checked but runtime enforcement is explicitly absent.

## Published-app credential calls

When core has a signing secret and API base URL, it supplies each deployed app whose
publisher is an internal principal with `AGENT_API_URL` and `AGENT_CREDENTIAL_TOKEN`,
the same pair an agent turn receives. The app's server sends a POST request to
`$AGENT_API_URL/v1/credentials/broker` with the token in `x-agent-capability` and the
same `credential`, `url`, `method`, `headers`, and string `body` fields the agent HTTP
credential broker accepts. Keep the token on the server; it authorizes calls as the
immutable publisher, not the person viewing the app.

An app may borrow an enabled broker-delivery credential that is granted to its whole
audience: the publisher, the app's home, the channel or team it was created in (whose
writers can push new code to it), and everyone it is shared with. A credential granted
org-wide qualifies for every app. A narrower grant qualifies only when one grantee covers
that whole audience: the grantee is the home, creation scope or share itself, or a team
every shared person belongs to. A public app borrows only org-wide credentials. An administrator
switches a credential off for apps without affecting agent turns. The token is long-lived
and names the app, so on every call the broker refuses a credential whose switch was
flipped after the app shipped, or whose grant no longer covers the app because it was
shared further, made public or moved, and the audit row records which app called.
Disabling the credential revokes access on the next call. The token is minted at deploy
time from the credentials the app qualifies for at that moment, so a credential granted
later reaches an app on its next deploy.

The destination host, HTTP methods, and paths remain constrained by the credential
record. If its injection configuration enables actor attestation, the broker sets
`x-qm-actor` from the stored publisher. Caller-supplied actor headers are rejected.
The destination receives the configured credential, never the deployment token.

### Lending a publisher's connected apps to their app

A publisher can let their app call any of their connected apps (mail, calendar, chat,
files, and so on) as them, the same way apps use org credentials through the broker.
Nothing is lent by default. The publisher opts in per app and per connected-app host with
`POST /v1/apps/:id/connectors` and `{"connectors": ["<host>", ...]}`; `[]`
withdraws. Only the publisher may call it; an agent's call raises an approval card to them, and
sharing the app (`POST /v1/shares/deploy/:id`, or `POST /v1/share` for a deploy) takes the
same: an app's sharees reach the connectors it borrows. Public
apps cannot borrow connectors, and an app that borrows them cannot be made public. When
anyone other than the publisher publishes, pushes or rolls back a version, the loan is
withdrawn before that version runs. Moving the app out of the publisher's own library, to
a teammate or a shared home, withdraws it as the app moves, and an app outside that library
can't borrow again until it moves back; `[]` still withdraws. The broker checks the app's
home on every call too, so a loan still recorded on an app outside that library is refused
and the app lists no connectors. While the app borrows
connectors, only the publisher can share it with anyone else. The token comes from the
publisher's personal connection, else their default, else their company one.

Without a loan, a non-public app uses any connected app standing-granted to its home, as a
turn there would (a room's grants for a channel or group app). The grant is checked on every
call and the audit row names it. An org admin may move an app into a room they are not in.

The app's server sends the broker `connector` (the host) instead of `credential`, with
the same `url`, `method`, `headers` and `body`. The broker pins the URL to that exact host
over standard HTTPS, injects the token and returns only the response; the app never sees
the token. Every call acts as the publisher, whoever is using the app, so the app's own
code decides who may do what, typically from the signed-in viewer in
`x-portal-identity`. A bug in the app, or code a co-manager slipped in before the
publisher lent again, can act as the publisher without a click, exactly as with an org
credential.

Each call and refusal is audited as `connector.broker.use`, `.denied` or `.error` with the
app, method, path and outcome; each loan change as `deploy_connectors`.

### Public AWS plugin routes

Plugins stay private by default. An AWS plugin workload can declare
`publicPaths: ["/hooks/*"]` under `aws.services.hooks` to expose its own
namespace. Each of the one to five unique patterns (one ALB listener rule
holds at most five path conditions) must start with the plugin
name and end in `/*`; broader catch-all paths and paths outside that namespace
are rejected. The plugin must authenticate its requests.

The AWS scaffold renders these paths before core's front-door catch-all rule. Deployment preflight verifies the exact paths, target-group attachments
and listener precedence, including native blue/green weighted routing. Update
vendored Terraform with the `public_paths` service attribute and
`public_path_services` routing before enabling this setting.

Preflight rejects any other listener rule unless it carries the
`qm:operator-managed` tag. Tag a rule only when you run the service behind it
and keep it correct yourself; qm does not check what a tagged rule matches or
where it sends traffic. Shared ALBs never skip rules. The deploy role needs
`elasticloadbalancing:DescribeTags`.

### Sandbox egress proxy

Add `"egress-proxy"` to `services` to deploy the sandbox egress proxy
(`deploy/egress-proxy`) with every `qm up`, from the same release as core. It
receives `CAPABILITY_SECRET` and `CORE_SIGNING_SECRET` from the computed secret
set and relays its audit records to core.

On AWS the reference module puts it behind its own network load balancer, which
terminates TLS on 443 with the module's `certificate_arn` (required) and forwards
plain TCP to the proxy. The proxy runs in its own security group, outside the
services' private network, so it relays audit records through `apiUrl` (or
`publicUrl`). Point a hostname covered by the certificate at the
`egress_proxy_hostname` output. On Fly it serves TLS on 443 at
`<appPrefix>-egress-proxy.fly.dev`. Docker publishes the plain listener on a host
port and leaves TLS to the operator. Then set `env.core.EGRESS_PROXY_URL` to
`https://<proxy hostname>`; every sandbox provider that can force traffic through it does, except those listed in `env.core.EGRESS_PROXY_EXEMPT_BACKENDS`. Update vendored Terraform from the current scaffold
before enabling it on AWS.

### Shared AWS foundations

Existing AWS deployments retain their company-owned resources by default. For a shared DynamoDB deployment table, set `aws.deploymentState` to `{ "table": "fleet-deploy-locks", "namespace": "acme" }`. Every lease, current pointer, label pointer and immutable manifest uses that namespace. Use a unique namespace for each company and scope its item IAM permissions with `dynamodb:LeadingKeys` to `acme/*`; grant `DescribeTable` separately. Changing an existing deployment's state location requires explicitly migrating its history while deployment operations are stopped.

To use a shared ALB, set `aws.alb` and `aws.sharedAlb: true`. The supported shared topology has one blue/green core front-door ingress on port 8000 per company, with an exact host-header condition plus `/*` path, a fixed-404 listener default, separate primary/alternate target groups and a company-owned production rule. Additional public plugin/core routes are not supported in this topology. Other companies' rules must use explicit non-wildcard hostnames and must not reference this company's target groups. Name the front door's primary target group in `aws.services.core.targetGroup`, and set each service's `taskRoleArn` and `executionRoleArn` explicitly when sharing an ECS cluster. Retain company-specific service permissions and allow ECS to modify only that company's listener rule.

Two stacks of one deployment (two colors, each its own ECS cluster) can share one ALB listener and switch traffic by forward weights while DNS stays on that ALB. Give both colors the same `aws.alb`. The listener has the ECS blue/green layout, a fixed-404 default and one rule per ingress route forwarding to exactly two target groups with weight on exactly one, except that the second group belongs to the other color's ECS service instead of being an ECS alternate; a stack with no ECS alternates behind a fixed-404 default is checked as such a color pair. Rules tagged `qm:operator-managed`, such as header-matched rules that reach one color directly for probes, are ignored. Live checks report each color's own target groups. `awsTakeColorTraffic` (`cli/src/backends/aws-color.ts`) moves every ingress rule to a color; `awsRequireColorDrained` resolves only when no rule gives a color weight and CloudWatch counted no request to its target groups for five minutes (ending two minutes ago, for metric delay), and fails after twenty minutes without changing anything, so a caller never stops or replaces a color that is still serving. Each color's deploy role needs `elasticloadbalancing:ModifyRule` on the listener's rules and `cloudwatch:GetMetricStatistics`.

An exact `--candidate` deployment consumes its digest-pinned images without changing ECR tags. Its publisher owns image retention; retain every active and rollback digest. Builds performed by the deployment CLI still stage and promote their images as before.

## Content screening

When `securityScreen.mode` is not `off`, the classifier screens external content — inbound data, attachments and documents, shared skills, steering context, and external tool output — under every security posture. Posture only caps enforcement: Dangerous scopes observe, and Auto and Strict follow the deployment mode. Scope posture changes cannot turn screening off; they keep their own tool approvals and private-network policy.

- `observe` classifies in the background and never delays a turn, quarantines, prompts, or adds untrusted-content markers. Each observation is bounded by `SECURITY_SCREEN_TIMEOUT_MS`, the same deadline enforce uses; there is no separate concurrency cap. Observed model screens are not charged to the user's budget.
- `enforce` waits for the verdict. Flagged content is quarantined pending release approval. Content too long for the screen to read does not pass through: a message waits for a once-only approval and then runs with the untrusted-content marker, and a file or document is withheld with a notice that says why. Human-owned background runs (crons, loops, webhooks, monitors, and credential resumes) surface their approval card to the owner via Slack DM (or generic chat when targeted there) and on the session's web page, while runs on a web or swarm thread keep their approval inline on that thread. Runs without a human approver — bot-authored triggers and scope-actor runs — fail closed instead. Loop triage is the exception for a long backlog: each fire screens and sorts as many items as fit, and later fires take the rest. Outages, timeouts, and other unscreenable content fail open with an untrusted-content marker and an audit record.

Every classification writes one `security_screen.classify` audit record with status `allow`, `block`, `would_block`, or `error`. Its detail carries the hook, source labels, surface, origin, session, run and thread identifiers, request ID, attempt count, and any score, threshold, or outcome — enough to find the transcript behind a would-block. It never includes the screened text.

`SECURITY_SCREEN_BACKEND`, `SECURITY_SCREEN_ALL_POSTURES`, and `SECURITY_SCREEN_PROXY_ROLLOUT` (and the `backend`, `allPostures`, and `rollout` config keys) are retired. The core ignores the old environment variables. In a deployment config, `securityScreen` that only says `backend: "off"` still loads as `mode: "off"` with a deprecation warning; any other use of the old keys is refused.

New tool-output release approvals deliver the exact saved text without running the tool again. They are once-only and retain the source scope in durable history. A release is refused if the current audience is no longer entitled to that source scope. Legacy persisted screening grants remain effective and are audited; remove those grants explicitly if a deployment requires every result to be classified. New release approvals cannot create session or always grants.
