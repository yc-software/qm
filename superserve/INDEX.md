# superserve: build and verify the Superserve sandbox template

Covers: `superserve/`

Two hand-run Node scripts and their shared helpers. A template is the base image a Superserve sandbox (an agent's computer on the superserve sandbox backend) boots from. `superserve/templates/qm-agent.ts` asks the Superserve API to build one named `qm-agent-RELEASE` from `ubuntu:24.04` with the agent toolchain. `superserve/templates/verify-qm-agent.ts` boots one sandbox from that template and checks what is inside. Example: `node superserve/templates/qm-agent.ts --release v1.2.3 --wait` builds `qm-agent-1.2.3` (one leading `v` is stripped), prints the build log and returns when the template is ready. Core runs neither script. It is configured with the name of a finished template through `SUPERSERVE_TEMPLATE`, which it requires when `SANDBOX_BACKEND` is `superserve` (`src/sandbox/sandbox-settings.ts#SANDBOX_BACKEND=superserve requires SUPERSERVE_TEMPLATE`). Which template a given sandbox boots from is resolved in core, starting at `src/sandbox/superserve-sandbox.ts#templateFor`.

## Entry points

- `superserve/templates/qm-agent.ts#main`: builder CLI, `--release R [--wait] [--force] [--base-url U] [--vcpu N] [--memory-mib N] [--disk-mib N]`. Looks the template up by name, then reuses, waits for or replaces it, or creates the build. Exits 1 on any error.
- `superserve/templates/verify-qm-agent.ts#main`: verifier CLI, `[--release R | --template NAME] [--keep] [--base-url U]`. Exits 1 when any check fails.
- No code runs them. The only references are `knip.json#superserve/templates/qm-agent.ts` (both scripts are listed as entry files) and `test/superserve-template.test.ts`, which spawns the builder (grep for `superserve/templates` and `verify-qm-agent` across the checkout, including `package.json` scripts, `.github/workflows`, `cli`, `scripts` and the Dockerfiles).

## Can and can't

- Both scripts require `SUPERSERVE_API_KEY`. The API base URL is `--base-url`, else `SUPERSERVE_BASE_URL`, else none is passed and the SDK uses its own (`superserve/templates/common.ts#resolveConnection`).
- The builder requires `--release` (`superserve/templates/common.ts#requireRelease`). After one leading `v` is stripped the release must match `[A-Za-z0-9][A-Za-z0-9._-]*` (`superserve/templates/common.ts#is not a valid template name suffix`).
- The verifier requires `--release` or `--template NAME`. `--template` wins and is used verbatim, with no prefix and no validation (`superserve/templates/verify-qm-agent.ts#values.template ??`).
- What the builder does with an existing template of that name depends on its status (`superserve/templates/qm-agent.ts#already ready`):
  - `ready`: left alone, even when the size flags differ from its shape.
  - `pending` or `building`: reported, and awaited with `--wait` (`superserve/templates/qm-agent.ts#build in progress`).
  - any other status: deleted and rebuilt, without `--force` (`superserve/templates/qm-agent.ts#deleting existing template`).
  - with `--force`: an in-flight build is cancelled (a failed cancel is logged and ignored, `superserve/templates/qm-agent.ts#cancelBuild`), then the template is deleted and rebuilt.
- Can't change a ready template in place. New version pins, a new size or a changed `fly/tools/x-api` reach Superserve only through `--force` or a new release name.
- Without `--wait` the builder returns once the build is queued.
- Size defaults: 8 vCPU, 16384 MiB memory, 32768 MiB disk (`superserve/templates/qm-agent.ts#DEFAULT_VCPU`). `--vcpu`, `--memory-mib` and `--disk-mib` must be positive integers and are checked before any API call (`superserve/templates/qm-agent.ts#must be a positive integer`).
- Template contents (`superserve/templates/qm-agent.ts#buildSteps`): apt base tools (`superserve/templates/qm-agent.ts#APT_PACKAGES`), Node from a sha256-checked tarball, Claude Code and Codex from npm, `gh` and the AWS CLI (both sha256-checked), a Python venv at `/opt/agent-venv` first on `PATH` with `python`, `python3`, `pip`, `pip3` wrappers in `/usr/local/bin`, the `x-api` script, working directory `/root/workspace`.
- The template is x86-64 only: the download URLs and checksums are for x64/amd64 (`superserve/templates/qm-agent.ts#NODE_SHA256_X64`). It installs no Postgres and no browser; `deploy/e2b/e2b.Dockerfile#PLAYWRIGHT_VERSION` is the sandbox image that does.
- The verifier requires the template to exist and be `ready` (`superserve/templates/verify-qm-agent.ts#not ready`). It checks: the first exec exits 0, `HOME` is set, the user is root, `/root/workspace` is writable, the twenty tools in `superserve/templates/verify-qm-agent.ts#EXPECTED_TOOLS` are on `PATH`, every command in `superserve/templates/verify-qm-agent.ts#VERSION_COMMANDS` exits 0, `timeout` ends a long command with exit 124, and `python` and `pip` on `PATH` come from the venv.
- The verifier's sandbox is created with `timeoutSeconds` 300 (`superserve/templates/verify-qm-agent.ts#SANDBOX_TIMEOUT_SECONDS`) and killed at the end of the run. With `--keep` it is not killed and is created with `autoDeleteSeconds` 3600 (`superserve/templates/verify-qm-agent.ts#KEEP_AUTO_DELETE_SECONDS`). On SIGINT or SIGTERM the verifier releases the sandbox, waits at most 15 s, and exits 130 or 143 (`superserve/templates/verify-qm-agent.ts#RELEASE_DEADLINE_MS`, `superserve/templates/verify-qm-agent.ts#SIGNAL_EXIT_CODES`).

## State

- Nothing local: no file is written and no database is used. The builder reads `fly/tools/x-api` from the checkout (`superserve/templates/common.ts#REPO_ROOT`).
- Remote: Superserve templates named `qm-agent-RELEASE`, and verifier sandboxes named `qm-agent-verify-` plus a base-36 timestamp, with metadata `qm_kind: verify` and `qm_template` (`superserve/templates/verify-qm-agent.ts#qm_kind`). The two keys are typed out here; core's copy of them is `src/sandbox/superserve-sandbox.ts#SUPERSERVE_METADATA`.
- Env: `SUPERSERVE_API_KEY`, `SUPERSERVE_BASE_URL`.

## Already here, don't rebuild

- Release to template name: `superserve/templates/common.ts#templateNameForRelease`. Exact-name lookup on top of the SDK's prefix listing: `superserve/templates/common.ts#findTemplateByName`.
- These scripts are the only code in the repo that uses the SDK's `Template` class (grep for `Template.create`, `Template.list`, `Template.connect` and for `@superserve/sdk` imports). They call `@superserve/sdk` directly. Core's wrapper, which only handles sandboxes, is separate: `src/sandbox/superserve-client.ts#createSdkSuperserveClient`.
- Three tool lists, none derived from another: what the template installs (`superserve/templates/qm-agent.ts#buildSteps`), what the verifier checks (`superserve/templates/verify-qm-agent.ts#EXPECTED_TOOLS`), and what core reports for a superserve sandbox (`src/sandbox/superserve-sandbox.ts#const profile: AgentComputerProfile`).
- The toolchain pins (`superserve/templates/qm-agent.ts#CLAUDE_CODE_VERSION`) are repeated in other sandbox images: Claude Code and Codex in `deploy/e2b/e2b.Dockerfile#claude-code@2.1.210` and `fly/Dockerfile#claude-code@2.1.210`; `gh` and the AWS CLI in those two and in `porter/Dockerfile#GH_VERSION`.

## Files

| File                                      | What it is                                                                                                                                                          |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `superserve/templates/common.ts`          | Shared helpers: `REPO_ROOT`, `resolveConnection`, `requireRelease`, `templateNameForRelease`, `fmtMs`, `findTemplateByName`.                                        |
| `superserve/templates/qm-agent.ts`        | Builder CLI: version pins, `buildSteps`, argument parsing, the reuse, wait or replace logic, `Template.create`. Imports `swallowAs` from `src/util/errors.ts`.      |
| `superserve/templates/verify-qm-agent.ts` | Verifier CLI: boots a sandbox from the template, runs the environment, tool, version and exec checks, releases the sandbox. Imports `shq` from `src/util/shell.ts`. |

## Tests

- `test/superserve-template.test.ts` is the only test. It spawns the builder as a child Node process against a local HTTP server that answers the template API. It uses no database and no outside network, and passes alone under `node --test test/superserve-template.test.ts` once dependencies are installed.
- `npm test` (`package.json#run-pg-tests.mjs test/*.test.ts`) runs it with every root test and needs a Postgres it may create databases on (`scripts/run-pg-tests.mjs#set DATABASE_URL to a Postgres 16+ server`).
- Pinned: the 8 / 16384 / 32768 defaults; each size flag changes only its own field; `0`, `-1`, `1.5` and `invalid` are rejected with no API request; a ready template is reused with only GET requests even when size flags are passed.
- Not covered: the verifier, `--force`, `--wait`, in-flight and failed templates, and the contents of `buildSteps`.

## Traps

- Replacing a template deletes the old one before the new build is created (`superserve/templates/qm-agent.ts#await existing.delete()`). `buildSteps` runs after that delete, so a local failure in it (an unreadable `fly/tools/x-api`, the delimiter clash below) leaves no template of that name.
- `x-api` is read from `fly/tools/x-api` when a build is requested and inlined through a heredoc; the builder throws when the script contains the delimiter line (`superserve/templates/qm-agent.ts#x-api contains the heredoc delimiter`).
- Node in the template is 24.22.1 (`superserve/templates/qm-agent.ts#NODE_VERSION`). The E2B, fly and porter sandbox images start from Node 24.24.0 (`deploy/e2b/e2b.Dockerfile#node:24.24.0-bookworm-slim`).
- `/root/workspace` is hard-coded as the template's working directory and in the verifier's check. Core computes its own home and workspace from `src/sandbox/superserve-sandbox.ts#DEFAULT_HOME_DIR`.
- A sandbox the verifier fails to kill counts as a verification failure (`superserve/templates/verify-qm-agent.ts#could not kill sandbox`).
- The scripts are TypeScript run with plain `node`. They import `@superserve/sdk` and reach into `src/util`, so they run only from a repo checkout with dependencies installed.
- The builder is named by path string in `knip.json` and in `test/superserve-template.test.ts`; a rename must update both.
