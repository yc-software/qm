# .github: CI, release and native-app workflows

Covers: `.github/`

Ten GitHub Actions workflows in `.github/workflows/`; the directory holds nothing else. `cicd.yml` gates pull requests, the merge queue and pushes to `main`: it works out which test suites a change can reach, runs them, and on the merge queue and on `main` skips work already proven for the exact same tree. `release.yml` is a manual pipeline that builds and signs three container images, publishes the `@yc-software/qm` npm package pinned to those image digests, and creates a tag and a prerelease. The others check the pull request description, PgBouncer compatibility and the desktop and iOS native code, and upload iOS builds to TestFlight. Every third-party action is pinned to a commit SHA, and every `setup-node` step reads `.node-version`.

Example of the reuse path: a pull request passes `cicd.yml`, and its `certify` job prints one `QM_CI_TREE={…}` line naming the tested merge commit and its tree (`.github/workflows/cicd.yml#QM_CI_TREE=`). When the merge queue builds the same tree, `scripts/reuse-ci.ts#reusableCi` finds that line in the job log, the `reuse` job outputs `reusable=true`, and the test jobs print a note and skip their steps (`.github/workflows/cicd.yml#Reuse the exact tested tree`).

## Entry points

- `.github/workflows/cicd.yml` (`CI/CD`): push to `main`, `pull_request`, `merge_group`, `workflow_dispatch`, and `workflow_call` with the boolean input `full` (`.github/workflows/cicd.yml#workflow_call`). Jobs, by id:
  - `reuse`: `node scripts/reuse-ci.ts`; runs for `merge_group` and for a push that is not `full`, and for nothing else (`.github/workflows/cicd.yml#inputs.full`).
  - `select`: `scripts/select-ci.ts` writes the outputs `core-tests`, `shards`, `shard-count`, `render-runner`, `web-ui`, `cli`, `core-image`. Only `core-tests`, `cli` and `web-ui-checks` read them.
  - `core-typecheck`: `npm run typecheck`, then `npm test` of the `desktop` package (`.github/workflows/cicd.yml#Desktop sign-in tests`).
  - `core-tests`: one matrix job per shard, each with a `pgvector/pgvector:0.8.1-pg16` service, running `npm run test:root:shard` (`.github/workflows/cicd.yml#npm run test:root:shard`). When selected, the last shard reruns `test/render-deploy-runner.test.ts` under `sudo` (`.github/workflows/cicd.yml#Render runner tests as root`), because two of its tests skip unless uid is 0 (`test/render-deploy-runner.test.ts#switching the app user requires root`).
  - `core`: one result for `select`, `core-typecheck` and `core-tests`.
  - `cli`: in `cli/`, `npm run typecheck`, `npm test` and `npm run test:e2e` with Terraform 1.15.8; then `npm run build` there, and at the root `npm run typecheck:contract` and `node --test "deploy/stacks/*/test/*.test.ts"`.
  - `lint`: `npm run lint:ci`. `dependency-audit`: `npm run audit:prod`.
  - `core-postgres`: `db/schema.sql` must equal the output of `npm run db:schema`; then `test/model-overlay-postgres.test.ts`, `test/e2e/memorable-cli.e2e.test.ts` and `scripts/check-published-upgrade.sh`.
  - `web-ui-checks`: matrix of `tests 1/2` and `tests 2/2` (in `plugins/web-ui`, when `select` says `web-ui`) and `core image` (`bash scripts/smoke-core-image.sh`, when `select` says `core-image`); `web-ui-plugin` is its single result.
  - `auth-plugin`, `portal-plugin`: `npm ci`, `npm run typecheck`, `npm test` in `plugins/auth` and `plugins/portal`.
  - `coauthor-trailers`: pull requests only; rejects `Co-authored-by` trailers that name an AI tool or use a `@users.noreply.github.com` address (`.github/workflows/cicd.yml#Reject AI coauthors`).
  - `certify`: pull requests only; prints the tested-tree receipt.
  - `notify-deployments`: non-`full` pushes to `main` only; POSTs a signed `main_green` JSON body to a webhook (`.github/workflows/cicd.yml#main_green`).
- `.github/workflows/full-suite.yml` (`Full suite`): push to `main` or manual; calls `cicd.yml` with `full: true`, so `reuse` is skipped and every suite runs.
- `.github/workflows/wall-of-shame.yml` (`Wall of shame review`): pull request `opened`, `edited`, `synchronize`, `reopened`; pipes `git diff --numstat` of the merge commit, with the PR body and head SHA, into `scripts/wall-of-shame-check.ts#wallOfShameProblems`.
- `.github/workflows/pgbouncer.yml` (`PgBouncer compatibility`): every pull request and push to `main`; `bash scripts/test-pgbouncer.sh`, which starts Postgres and PgBouncer in Docker.
- `.github/workflows/desk-native.yml` (`Desktop native checks`): pull requests that touch `desktop/desk/**`, `desktop/installer/**` or the workflow, and manual runs; on `macos-15`.
- `.github/workflows/ios-native.yml` (`iOS native checks`): pull requests that touch `ios/**`, `desktop/assets/becalmed-off-halfway-rock.webp` or the workflow, and manual runs; on `macos-26`.
- `.github/workflows/ios-testflight.yml` (`iOS TestFlight`): push to `main` that touches `ios/**` or that asset, and manual runs.
- `.github/workflows/release.yml` (`Release`): manual only. `preflight`, then `images` (calls `release-package.yml`), then `cli` (calls `publish-cli.yml` with the resolved version and `secrets: inherit`), then `release`.
- `.github/workflows/release-package.yml` (`Build signed QM images`) and `.github/workflows/publish-cli.yml` (`Publish the QM CLI`): each is `workflow_call` and `workflow_dispatch`, so each can also be run alone.

## Can and can't

- Reuse is attempted only on `merge_group` events and on pushes that are not `full`. Pull request, manual and `Full suite` runs execute every selected job. `reuse` is `continue-on-error`, and any refusal or error leaves `reusable` false (`scripts/reuse-ci.ts#No reusable CI proof`).
- On the merge queue, `scripts/reuse-ci.ts#reusableCi` accepts a proof only when all of these hold: the ref is a `gh-readonly-queue/main/pr-<n>-<sha>` branch and the queue commit has one parent; the PR is open, into `main`, and from this repository (`scripts/reuse-ci.ts#is not an open same-repository PR into main`); `cicd.yml` and `scripts/reuse-ci.ts` are identical at base and queue commit, so a PR that edits either is not reused (`scripts/reuse-ci.ts#changed between base and release`); the newest `pull_request` run of `cicd.yml` for the PR head succeeded and was created less than 24 hours ago (`scripts/reuse-ci.ts#is older than 24 hours`); every job in `scripts/reuse-ci.ts#PR_JOBS` passed exactly once; the receipt names that run, attempt and PR; the tested commit has the queue commit's tree and parents `[base, PR head]`; and a CodeQL run of the PR head succeeded (`scripts/reuse-ci.ts#no successful CodeQL scan of the PR head`).
- On a push to `main`, `scripts/reuse-ci.ts#mergeQueueCi` accepts the newest `merge_group` run of `cicd.yml` for the same SHA on a `gh-readonly-queue/main/` branch, provided it has not failed (it may still be running) and every job in `scripts/reuse-ci.ts#CI_JOBS` passed exactly once.
- A receipt is written only for a pull request whose head is in this repository (`.github/workflows/cicd.yml#PR_REPOSITORY_ID`), so a fork's pull request is never reused.
- The dependency audit is never reused: the `dependency-audit` job has no reuse condition (`.github/workflows/cicd.yml#Never reused`).
- Test selection needs a base commit. Pull requests use `HEAD^1`, the merge queue uses the group's `base_sha` (`.github/workflows/cicd.yml#CI_BASE`). Push, manual and called runs have none, and then every suite is selected (`scripts/select-ci.ts#No base commit, so every suite runs.`).
- Changes that select every suite, including any change under `.github/`: see `scripts/INDEX.md` (Can and can't).
- Selection narrows `core-tests`, `cli` and `web-ui-checks` only. `core-typecheck`, `lint`, `core-postgres`, `auth-plugin` and `portal-plugin` run in full whenever the tree is not reused, and `dependency-audit` always.
- Core tests run in at most 8 shards (`scripts/select-ci.ts#Math.min(8`); shard runner rules: `scripts/INDEX.md` (Can and can't). With zero selected files there are zero shards, and `core` accepts a skipped `core-tests` (`.github/workflows/cicd.yml#test "$SHARDS" = 0`).
- The shards run only root test files (see `scripts/INDEX.md`). From the subdirectories of `test/`, CI runs one file, `test/e2e/memorable-cli.e2e.test.ts`. No workflow runs the rest of `test/e2e/` (`package.json#test:e2e`), `test/integration/`, the live Slack suite (`package.json#live-e2e`) or the desktop Electron tests (`desktop/package.json#test:electron`).
- The Wall of shame check runs for pull requests only; on `merge_group` its one job is skipped (`.github/workflows/wall-of-shame.yml#github.event_name == 'pull_request'`). It fails unless the PR description has a `## Wall of shame review report` section whose `Reviewed commit:` line names the head SHA in backticks, with one table row per reviewed lens whose verdict is Accept, Waived or Not relevant (`scripts/wall-of-shame-check.ts#not Accept, Waived or Not relevant`). Every row needs a reviewer and an assessment, and every row except Not relevant an `N/100` score. The lens list is `scripts/wall-of-shame-check.ts#wallOfShameLenses`; a lens it marks always reviewed can't be Not relevant (`scripts/wall-of-shame-check.ts#always reviewed; triage cannot mark it Not relevant`).
- The same script computes one lens from the piped diff: net test lines added must not exceed source lines added, unless the row is Waived, or is Accept with an assessment on a test-only change or a PR labelled `security` (`scripts/wall-of-shame-check.ts#overTesting`).
- A release can't be cut without a completed successful `cicd.yml` run on the commit (`.github/workflows/release.yml#refusing to release`), from a ref other than `main` (`.github/workflows/release.yml#releases are cut from main`), onto a tag that already exists (`.github/workflows/release.yml#already exists; refusing to move it`), or while an open issue carries the `release-blocker` label (`.github/workflows/release.yml#release-blocker`).
- Images are built only on `refs/heads/main`; on another ref the job is skipped, not failed (`.github/workflows/release-package.yml#github.ref == 'refs/heads/main'`). They are built for `linux/amd64` only (`.github/workflows/release-package.yml#platforms: linux/amd64`), and each pushed digest is signed and verified with cosign (`.github/workflows/release-package.yml#cosign sign`).
- The npm package is published only from `yc-software/qm` on `main` (`.github/workflows/publish-cli.yml#github.repository == 'yc-software/qm'`), with provenance, to the dist-tag `next` (`.github/workflows/publish-cli.yml#--tag next`). Moving it to `latest` is a manual step; the release job only prints the commands (`.github/workflows/release.yml#npm dist-tag add`).
- Publishing a version that is already on npm is accepted only when the published `manifest.json` pins the same digests; otherwise the job fails (`.github/workflows/publish-cli.yml#bump the version`).
- `publish-cli.yml` needs an image of every service already pushed under the tag `images_ref`, and that tag must be a 40-character commit SHA (`.github/workflows/publish-cli.yml#[0-9a-f]{40}@sha256`). The default is the commit of the run. The digest lookup sends no credentials (`.github/workflows/publish-cli.yml#ghcr.io/token`).
- The TestFlight upload runs only when the repository variable `DEVELOPMENT_TEAM` is set (`.github/workflows/ios-testflight.yml#vars.DEVELOPMENT_TEAM != ''`), and its upload step fails when `TESTFLIGHT_GROUPS` is empty (`.github/workflows/ios-testflight.yml#TESTFLIGHT_GROUPS is not set`). It distributes to external testers (`.github/workflows/ios-testflight.yml#--distribute_external true`). A manual run is not limited to `main`.
- `notify-deployments` sends nothing when either webhook secret is missing, and a non-2xx answer is only a warning (`.github/workflows/cicd.yml#no deployment webhook configured`).
- The desktop and iOS native checks do not run on pushes to `main` or on pull requests outside their path filters (`.github/workflows/desk-native.yml#workflow_dispatch`, `.github/workflows/ios-native.yml#workflow_dispatch`).

## State

- Job-log receipts: `QM_CI_TREE={sha, tree, runId, attempt, pr}` printed by `certify`; `scripts/reuse-ci.ts#readReceipt` requires exactly one such line in the log. `reuse` prints `QM_CI_REUSE=…` (`scripts/reuse-ci.ts#QM_CI_REUSE=`), which nothing in the repository parses.
- Container images `ghcr.io/yc-software/qm/core`, `…/egress-proxy` and `…/sandbox-base`, tagged with the commit SHA (`.github/workflows/release-package.yml#ghcr.io/yc-software/qm/`). Each build also uploads an artifact `qm-<name>-<sha>` holding the digest reference, kept 30 days; no workflow downloads it.
- `cli/manifest.json`: overwritten in the publish job's checkout with the digests of the images for `images_ref`. The service list is `cli/src/services.ts#SERVICE_NAMES` plus `sandbox-base` (`.github/workflows/publish-cli.yml#cli/manifest.json`). The checked-in file is a placeholder (see `cli/INDEX.md` Traps).
- Git tag `v<version>` and a GitHub prerelease with the asset `images.json` (`.github/workflows/release.yml#images.json`); npm package `@yc-software/qm` at dist-tag `next`.
- Secrets read: `QM_GREEN_MAIN_WEBHOOK_URL`, `QM_GREEN_MAIN_WEBHOOK_SECRET`, `NPM_TOKEN`, `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_PRIVATE_KEY`, `IOS_DIST_P12_BASE64`, `IOS_DIST_P12_PASSWORD`, `IOS_DIST_PROFILE_BASE64`. Repository variables read: `DEVELOPMENT_TEAM`, `QM_BUNDLE_ID`, `TESTFLIGHT_GROUPS`.
- Caches: the lint cache `node_modules/.cache/ci-lint`, keyed on the lockfile, `.node-version`, `.prettierrc.json`, `eslint.config.mjs` and the commit; the npm caches of `setup-node`; one build cache per image (`.github/workflows/release-package.yml#scope=qm-`).
- Concurrency groups: `cicd-<workflow>-<ref>` cancels older runs for pull requests and the merge queue only (`.github/workflows/cicd.yml#cancel-in-progress`); `release` and `ios-testflight` never cancel; `wall-of-shame-<PR or ref>` always cancels.
- Each `core-tests` job reconfigures its Postgres service with `max_connections = 1000` and `fsync`, `synchronous_commit` and `full_page_writes` off (`.github/workflows/cicd.yml#ALTER SYSTEM SET`).

## Already here, don't rebuild

- Running only the tests a change can reach: `scripts/select-ci.ts#select` walks from the changed files to every file that imports them or names their path in a string. Sharding by recorded timings: `scripts/run-root-test-shard.mjs#pack` with `scripts/root-test-timings.json`.
- Skipping CI for a tree that already passed: the `reuse` and `certify` jobs with `scripts/reuse-ci.ts`.
- A full, never-reused run on `main`: `full-suite.yml` calls `cicd.yml` through `workflow_call`, so a job added to `cicd.yml` is covered by it.
- One result for a matrix: `core` wraps `core-tests`, and `web-ui-plugin` wraps `web-ui-checks`.
- Telling a deployment that `main` is green: `notify-deployments` sends `{event, repository, sha, run_id, attempt}` with an `x-hub-signature-256` HMAC (`.github/workflows/cicd.yml#x-hub-signature-256`) and the header `x-github-event: push`. No other file in the repository mentions `main_green` or the two webhook secrets.
- Image build, signing and digest pinning: `release-package.yml` and `publish-cli.yml`, chained by `release.yml`.
- Choosing the release version: `preflight` takes `cli/package.json` when it is higher than both the highest `vX.Y.Z` tag and the version `npm view @yc-software/qm version` returns, and otherwise bumps the patch of the higher of those two (`.github/workflows/release.yml#patch + 1`).

## Files

| File                                    | What it is                                                                                                                                                 |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.github/workflows/cicd.yml`            | The CI gate: reuse proof, test selection, core, CLI, lint, audit, Postgres, web UI, auth and portal jobs, the tested-tree receipt, the green-main webhook. |
| `.github/workflows/desk-native.yml`     | macOS job: `cargo fmt`, `clippy`, `test` and release build of `desktop/desk`, plus compile checks of two Swift files and one Objective-C file.             |
| `.github/workflows/full-suite.yml`      | Full-suite caller of `cicd.yml`.                                                                                                                           |
| `.github/workflows/ios-native.yml`      | macOS job: `swift-format` lint, `xcodegen`, `xcodebuild test` on the first available iPhone simulator.                                                     |
| `.github/workflows/ios-testflight.yml`  | Archives, signs and uploads the iOS app to TestFlight with `fastlane pilot`.                                                                               |
| `.github/workflows/pgbouncer.yml`       | PgBouncer compatibility check.                                                                                                                             |
| `.github/workflows/publish-cli.yml`     | Tests the packed CLI, pins image digests into `cli/manifest.json`, publishes `@yc-software/qm` to npm. Output: `manifest`.                                 |
| `.github/workflows/release-package.yml` | Builds, pushes and cosign-signs the `core`, `egress-proxy` and `sandbox-base` images.                                                                      |
| `.github/workflows/release.yml`         | Release pipeline.                                                                                                                                          |
| `.github/workflows/wall-of-shame.yml`   | Wall of shame report check.                                                                                                                                |

## Tests

- Four root test files read these workflows as text. CI runs them in the `core-tests` shards (root runner: see `INDEX.md` Tests).
- `test/ci-reuse.test.ts`, `test/release-workflows.test.ts` and `test/deploy-core-image.test.ts` use no database and no installed package; `node --test <file>` from the repository root runs them. `test/deployment-skill.test.ts` needs a git checkout (`git ls-files`).
- `test/ci-reuse.test.ts`: the reuse rules over in-memory API responses, and the job shape of `cicd.yml` (see Traps).
- `test/release-workflows.test.ts`: source-text assertions on `release.yml`, `release-package.yml` and `publish-cli.yml`: dispatch-only, main-only, the CI gate before the version step, cosign sign and verify, digests pinned before `npm publish`, one job with `contents: write`, and the manifest placeholder (see `cli/INDEX.md` Traps).
- `test/deployment-skill.test.ts` fails if `.github/workflows/deploy.yml` is tracked or `cicd.yml` contains `aws-actions/configure-aws-credentials`, `flyctl deploy` or `qm up` (`test/deployment-skill.test.ts#flyctl deploy`). `test/deploy-core-image.test.ts` requires `run: npm run audit:prod` in `cicd.yml`.
- One ordering assertion in `test/release-workflows.test.ts#already released` searches `release.yml` for text it does not contain, so it passes whatever the order of the tag check and `gh release create`.
- No test reads `full-suite.yml`, `pgbouncer.yml`, `wall-of-shame.yml`, `desk-native.yml`, `ios-native.yml` or `ios-testflight.yml`.

## Traps

- Job and step display names are matched as strings. `scripts/reuse-ci.ts#CI_JOBS` and `scripts/reuse-ci.ts#PR_JOBS` list job names, `reusableCi` requires three `certify` step names (`scripts/reuse-ci.ts#Validate receipt eligibility`), and `certify` lists job ids again in its `needs` and in an inline Node check (`.github/workflows/cicd.yml#did not pass`). Renaming a listed job or step makes every reuse refuse.
- `test/ci-reuse.test.ts` fixes the shape of the jobs in `cicd.yml`. The job names, apart from `reuse`, `certify`, `notify-deployments` and the two matrix jobs, must equal `PR_JOBS` without `Certify tested tree`. `core-typecheck`, `cli`, `lint`, `core-postgres`, `web-ui-checks`, `auth-plugin`, `portal-plugin` and any job added later must have `needs: reuse` (or `[reuse, select]`), `if: always() && !cancelled()`, the reuse note as the first step and the reuse condition on every later step (`test/ci-reuse.test.ts#needs.reuse.outputs.reusable`). A new job without these, or with a name missing from `PR_JOBS`, fails the test.
- No workflow file runs CodeQL. Merge-queue reuse looks for a run whose path is `dynamic/github-code-scanning/codeql` (`scripts/reuse-ci.ts#dynamic/github-code-scanning/codeql`), which this directory does not define.
- `certify` does not need `dependency-audit`, but `PR_JOBS` includes `Production dependency audit`, so reuse still requires it to have passed in the PR run.
- The `select` job installs only the `typescript` package (`.github/workflows/cicd.yml#Install the TypeScript parser alone`). `scripts/select-ci.ts` and what it imports (`scripts/select-ci.ts#../src/util/errors.ts`) can't load another npm package there, and a failed `select` fails `core`.
- Two root tests skip in the shards and run for real in one job each. `test/model-overlay-postgres.test.ts#skip: !databaseUrl` needs `MODEL_OVERLAY_TEST_DATABASE_URL`, which in CI only `core-postgres` sets. `test/pg-pool-routing.test.ts#requires direct Postgres and transaction PgBouncer URLs` needs `DATABASE_POOL_URL`, which in CI only `scripts/test-pgbouncer.sh#DATABASE_POOL_URL` exports, so only `pgbouncer.yml` runs it.
- `core-postgres` installs `memorable-cli@0.5.15` at job time with the release-age guard off (`.github/workflows/cicd.yml#memorable-cli@0.5.15`).
- The `cli` job sets `QM_TERRAFORM_BIN` (`.github/workflows/cicd.yml#QM_TERRAFORM_BIN`), which nothing in the repository reads. The tests read `cli/test/e2e/aws-terraform.e2e.test.ts#QM_TEST_TERRAFORM`.
- The tag `v<version>` is created at the released commit, whose `cli/package.json` can hold another version: `publish-cli.yml` applies the version with `npm version … --no-git-tag-version` in the job's checkout and commits nothing (`.github/workflows/publish-cli.yml#--no-git-tag-version`).
- `release.yml` reads only the first `cicd.yml` run the API returns for the commit (`.github/workflows/release.yml#workflow_runs[0]`). Nothing in it reads the result of `full-suite.yml`.
- `publish-cli.yml` runs `npm run test:pack` before it rewrites `cli/manifest.json` (`.github/workflows/publish-cli.yml#Pin published image digests`), so that test sees the checked-in placeholder (see `cli/INDEX.md` Traps).
- `publish-cli.yml` carries a one-off: when the version is `0.1.5` it deprecates `1.0.5` (`.github/workflows/publish-cli.yml#npm deprecate`).
- The iOS build number is the UTC timestamp of the archive step (`.github/workflows/ios-testflight.yml#CURRENT_PROJECT_VERSION`), and the TestFlight changelog is the subject of the last commit.
- `wall-of-shame.yml` re-runs when the PR description is edited, because `edited` is one of its trigger types. It diffs `HEAD^1..HEAD` of the merge commit with a fetch depth of 2.
- `cicd.yml` only checks the co-author trailers of commits that are not already on `main`: it fetches `main` and excludes it (`.github/workflows/cicd.yml#--not FETCH_HEAD`).
- The repository name is written out, not taken from `github.repository`, in the image tags, the digest lookup (`.github/workflows/publish-cli.yml#repo="yc-software/qm/$service"`), the co-author fetch and the webhook body (`.github/workflows/cicd.yml#repository: "yc-software/qm"`). A fork's runs still point at `yc-software/qm`.
