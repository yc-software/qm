# Render deployment

Use this after the choices and billing confirmation in `deployment.md`.

## Preflight

Require a Render API key for the workspace that owns the deployment and a
GitHub repository and branch that local Git and Render can read. When using a
scoped Render API key, grant Sandboxes and Shared Filesystems read and write
permissions (in addition to workspace project, service, and Postgres permissions
when `qm up` manages the hosted stack). Render builds QM services from the
configured Git source; no local Docker or image publication is involved, and the
deployment needs no Blueprint. Put the key in the generated `.env` as
`RENDER_API_KEY` and keep that file private; Render stores the runtime values.

```bash
npm exec qm -- init . --org <slug> --target render --repo <url> --branch <name>
```

## Configuration

Set these keys in `qm.config.jsonc`:

- `render.workspaceId`: the authorized test or production workspace
  (`tea-...` or `usr-...`).
- `render.source.repo` and `render.source.branch`: initialization requires
  `--repo` and `--branch`. The repository must contain the Render build and startup
  files. Each `qm up` resolves the branch to one commit and pins QM service
  builds to it. Existing MinIO keeps its selected source commit unless
  `--upgrade-minio` is set. Automatic deploys are off so `qm up` controls the
  update order.
- `render.region`: the region for the core services, Postgres, and MinIO.
  Render creates each sandbox in the default sandbox group of the workspace, so
  this setting does not place sandboxes.
- `sandbox.baseImage`: optional. Names the QM sandbox base image that Render
  computers start from, as `<repository>:<tag>@sha256:<digest>`; without it
  `qm up` uses the package's pinned sandbox base. A CLI built from source pins
  none, so set it there. Core imports the image and snapshots it once per
  release, and new computers start from that snapshot.
- `render.corePlan`, `render.servicePlan`, and `render.storage.plan`: Render
  compute plan IDs such as `2c-4g`. Retired names such as `standard` are
  rejected with the current ID. `render.corePlan` defaults to `2c-4g`, which fits the
  default 16 run workers; a smaller core plan needs a lower `env.core.WORKERS`.
- `render.postgresPlan` and `render.postgresDiskSizeGB`: passed through to
  Render Postgres for QM core. `render.storage.diskSizeGB` sizes the MinIO disk.
- `env.core.SHUTDOWN_DRAIN_MS` (default 30000): how long a previous core
  instance gives in-flight turns after SIGTERM. Render ends that instance 300
  seconds after SIGTERM and core needs up to 30 seconds after the drain to
  exit, so keep the value at most 270000.
- `publicUrl` and `apiUrl`: core serves both from one Render web service, so
  both start as its assigned `onrender.com` URL and work without DNS changes.
  To use custom domains, set them to HTTPS origins and run `qm up`. The CLI adds
  each hostname to core and prints the DNS record to create. They may share one
  hostname, but not an apex domain and its `www` subdomain. Until the domains are
  verified, sandboxes and published apps cannot reach core and
  `qm check --live` fails. Run `qm slack render` after changing
  `publicUrl`. A hostname removed from the config stays on its service until it
  is removed in the Render dashboard.

## Deploy

```bash
npm exec qm -- setup .
npm exec qm -- slack render
npm exec qm -- check
npm exec qm -- secrets push
npm exec qm -- plan
npm exec qm -- up
npm exec qm -- doctor
npm exec qm -- check --live
```

`qm up` creates one project with one production environment for core (which
also serves the web UI and sign-in), Render Postgres, and bundled MinIO,
initializes MinIO before it deploys core, applies registered database
migrations, and uploads the deployment layer.
Published apps run in native Render Sandboxes in the workspace and mount a
per-app Render shared filesystem (`qm-app-<app-id>`) at `/data` with
`DATA_DIR=/data`. Files under `/data` survive updates, native suspension,
sandbox replacements, archive, and restore. App updates stage a candidate
process alongside the serving process and switch traffic once readiness passes.
App code rollback does not reverse database schema changes.
Native Render Sandboxes and Shared Filesystems are workspace resources; do not
create a second project for them. The CLI records resource IDs and the selected MinIO repository,
branch, and commit in `render.resources.json`. Existing deployments record
their successful MinIO source before the first update with this CLI. Retain this
file so updates act on the same resources. `qm up`, `qm down`, `qm rollback`,
and `qm secrets push` take `.render.lock` in the deployment directory. A second
such command waits up to 30 seconds for the holder and otherwise stops with an
error. A retry after an interruption cancels any build still running and
deploys the selected commit. MinIO retains its selected source commit
when storage settings change, when a service resumes, and when a deployment
is retried. The first deployment builds MinIO from the selected QM source.
`check --live` proves service health and durable object storage.

To upgrade a deployment that has separate `web-ui` and `portal` services, once:

1. Use a CLI version that includes this change, and set `render.source.branch`
   to a branch that contains it. In `qm.config.jsonc`,
   remove `"web-ui"` and `"portal"` from `services`. `qm plan` does not list
   the services this leaves behind; `qm up` reports them.
2. Run `qm up`. Core takes over `publicUrl`. An assigned `onrender.com` URL
   changes from the portal's (`…-portal.onrender.com`) to core's
   (`…-core.onrender.com`), so bookmarks, Slack links and OAuth redirect URLs
   that name the portal's URL stop working once the portal is deleted. For a
   custom domain, `qm up` adds it to core and prints the DNS record. If Render
   reports that the portal still holds the domain, remove it from the portal
   service (Settings, Custom Domains) and run `qm up` again; the site is down
   until the next step finishes. Render can take about a minute after `qm up`
   returns to route core's URL to its new port; until then that URL answers
   with the API instead of the sign-in page.
3. For a custom domain, point its DNS record at core's host and wait until
   `qm check --live` passes.
4. Delete the `web-ui` and `portal` services in the Render dashboard or through
   the Render API. Until then `qm up` lists them as retained services;
   afterwards it drops them from `render.resources.json`.
5. Run `qm slack render` and update OAuth redirect URLs if `publicUrl` changed.

A rollback to a release from before the upgrade fails because those services
are gone. Web UI changes ship with `qm up`, which rebuilds core;
`qm ui publish` does not support Render.

After the first successful deployment, rerun `npm exec qm -- up` and confirm it
reconciles the same resources.

## Agent-computer proof

Render keeps the agent computer through native filesystem snapshots. It does
not write a home archive to MinIO. In the review browser, ask the agent to write
a new UUID to `qm-computer-proof.txt` with `execute`, then read the file with a
second command. Require the exact UUID in the tool output.

After a successful native snapshot, restart the computer through QM and ask
the agent to read the file again without creating it. Require the same UUID.
Check the computer status for the snapshot ID and a new sandbox ID. A missing
file, a different value, or a failed snapshot is a failed proof. Native
snapshots have a provider expiry time. If the sandbox and its snapshot are no
longer available, QM refuses an empty replacement. Keep durable work in Git or
Files.

QM creates every computer with Render's idle suspension disabled and a 30-day
lifetime, so files and background processes stay in place between turns. After
an hour without use and with no running process, QM checkpoints and stops the
computer; the next use restores its files from that checkpoint, but not its
processes. Disposable sandboxes keep a 24-hour lifetime.

Render sandbox recovery does not require `S3_BUCKET` or `SNAPSHOT_STORE=s3`.
The hosted stack still sets these values for durable files, tool output, app
repositories, and shared session files.

## Published apps

Published apps run in Render Sandboxes in the workspace's default sandbox group.
Scoped `RENDER_API_KEY` credentials must include Sandboxes and Shared
Filesystems read and write permissions.

Ordinary apps suspend after 10 minutes of Render inactivity and wake
automatically on public ingress requests. Always-on apps disable automatic idle
suspension (`idleTimeoutSeconds: 0`). Both disable Render's continuous-runtime
termination timer (`timeoutSeconds: 0`). Code and environment updates stage a
candidate process behind the app gateway and cut over without downtime; changing
always-on or updating the runner ensures the runner snapshot is ready before
stopping the previous sandbox so only one sandbox mounts `/data` at a time.

Each published app mounts a workspace Render shared filesystem
(`qm-app-<app-id>`) at `/data` and exposes `DATA_DIR=/data`. Files under `/data`
persist across updates, native suspension, sandbox replacements, archive, and
restore. SQLite at `$DATA_DIR/app.db` works normally with `PRAGMA busy_timeout = 5000`
(`WAL` or `DELETE` journal mode). Treat paths outside `/data` as disposable.

QM applies its normal app sharing rules. An authorized request wakes a natively
suspended sandbox on ingress while QM lists the app as running. An update starts
a candidate process behind the gateway and switches traffic after it passes
readiness. A missing sandbox is replaced automatically. Each startup probe
requests `/` and allows up to two seconds for a response below HTTP 500.
This matches the HTTP client deadline in `shared-deploy-provider.ts` so one
stalled request cannot consume the entire startup window.

Standard WebSocket connections are proxied through the app gateway; client code
should reconnect after idle suspension or slot updates.

When upgrading an existing deployment from per-app Render Web Services:

1. Suspend the `core` service on Render first so neither keep-warm nor incoming
   requests can recreate legacy Web Services while migrating. Leave MinIO
   running: the script restores from it, and `npm exec qm -- down` would
   suspend it along with `core`.
2. Run the one-shot migration script with `DATABASE_URL`, `RENDER_API_KEY`,
   `RENDER_WORKSPACE_ID`, `S3_BUCKET`, `AWS_ENDPOINT_URL_S3`,
   `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (plus `S3_REGION` / `S3_PREFIX`
   if configured), and `litestream` on `PATH`:

```bash
node scripts/render-migrate-apps.ts
node scripts/render-migrate-apps.ts --apply
```

3. Deploy the upgraded release with `npm exec qm -- up`.

The script suspends each legacy Web Service to flush Litestream, restores
`/data/app.db` from MinIO into the app's `/data` shared filesystem, deletes the
legacy Web Service and isolated environment, and removes `serviceId` and
`environmentId` from `render_deploy_bodies`. Only `/data/app.db` is restored
from Litestream before the legacy Web Service and persistent disk are deleted;
back up any other files stored under `/data` manually before running `--apply`.
`--apply` refuses to run without S3 settings and refuses to delete a legacy
service if no Litestream replica is found unless `--allow-empty` is passed for
apps that never created `/data/app.db`. The script verifies the restored file
before deleting the old service. If a previous attempt left a different file,
inspect and back up both copies before retrying. Verify a second dry run finds
no legacy rows before starting core. The provider refuses to serve, replace or
delete an unmigrated app, without blocking any other app or tenant.
Refresh `sandbox/skills/render-platform/SKILL.md` in the deployment directory.
After migration, rolling back to a pre-Sandbox release is not supported.
Remove `render.appRegion` from existing config before running the new CLI.
The workspace sandbox group determines app placement.

Failed starts report the last 4,000 bytes of output with secrets masked, the
same diagnostic budget as other app providers. This is an excerpt, not an
archive. Sending an entire app-controlled log through the error reporter can
exhaust the redactor's stack (reproduced with a 16 MiB line). Log requests
return up to 1 MiB from the end of the log and mark truncated output. A 1 MiB
line already added 25 MiB of peak memory during redaction. Send logs to a
separate sink if you need the full history after a sandbox is removed.

Routine operations:

```bash
npm exec qm -- status
npm exec qm -- logs core --follow
npm exec qm -- up --upgrade-minio
npm exec qm -- rollback --to <release-label-commit-or-deploy-id>
npm exec qm -- down
```

`up --upgrade-minio` explicitly selects the current source commit for MinIO.
The CLI saves that selection before deployment. If deployment fails or its
reply is lost, a normal `up` retries the same selected version, even if the QM
branch advances. Use the flag again to select another version. The persistent
disk remains attached, but deployment can briefly stop storage access.

`rollback` restores the previous successful service builds, retains the current
operator environment values, and does not reverse database migrations. A
release that needs a setting which the current configuration no longer provides
can fail to start; Render keeps the previous instance serving, and `rollback
--to` selects another release. The CLI retains every release in
`render.resources.json`; `qm status` lists them. `down` suspends the services; Postgres and the MinIO disk keep running and
continue to incur charges. Archive published apps before stopping their parent
deployment. `down --purge` deletes the recorded QM services, Postgres, and MinIO
disk and stored objects while retaining the project, workspace sandboxes, and
shared filesystems. Render does not currently support deleting a shared
filesystem. If app data must be erased, remove the files while the filesystem
is mounted. Use `--purge` only with explicit authorization to delete the
deployment and its stored data. Do not change unrelated
infrastructure, DNS, or Cloudflare rules.
