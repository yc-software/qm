<p align="center">
  <img src="docs/images/qm-logo.png" alt="QM" width="120">
</p>

<div align="center">

**A multiplayer agent harness for teams in Slack and on the web.**<br>
Self-host always-on agents in your own cloud, with your own model keys.

[![CI](https://img.shields.io/github/actions/workflow/status/yc-software/qm/cicd.yml?branch=main&label=CI&style=flat-square)](https://github.com/yc-software/qm/actions/workflows/cicd.yml)
[![license](https://img.shields.io/badge/license-MIT-4c1?style=flat-square)](./LICENSE)
[![node](https://img.shields.io/badge/node-24.22.1%2B-3178c6?style=flat-square)](./package.json)
[![npm](https://img.shields.io/npm/v/@yc-software/qm?label=npm&color=000&style=flat-square)](https://www.npmjs.com/package/@yc-software/qm)

[Quickstart](#quickstart) · [How it works](#how-it-works) · [Security](#security-and-secrets) · [Customize](#customize-your-instance) · [Contribute](#contributing) · [Docs](https://labs.ycombinator.com/qm/)

</div>

Teammates message QM in Slack or the web app to run code, query connected tools, publish internal web apps, and automate scheduled or webhook-triggered work. Each person, channel, shared chat, and bot gets an isolated scope (memory, files, permissions, crons, and an on-demand sandbox); Postgres keeps conversation transcripts and state in your cloud, and turns call your chosen model provider.

Unlike vendor-hosted agents (ChatGPT Dots, Grok Bot), core, Postgres, and self-hosted sandboxes run in your own infrastructure under your own keys.

## Quickstart

**Want to run QM on your own computer?** Follow the [step-by-step self-hosting guide](https://labs.ycombinator.com/qm/guides/self-hosting/) for Mac and Linux, including how to run a local model without a paid API key.

**Prerequisites for the hosted-model quickstart below:** Node.js `>=24.22.1`, npm `>=11.10.0`, Docker (with a local Unix socket), and a model provider API key (`ANTHROPIC_API_KEY` by default; pass `--model-provider openai` or `--model-provider openrouter` to `qm init` for `OPENAI_API_KEY` or `OPENROUTER_API_KEY`).

### 1. Scaffold and verify

In an empty directory, scaffold a local Docker deployment from `@yc-software/qm` (no source checkout required), validate it, and run the shipped example sandbox binary:

```bash
npm exec --yes --package=@yc-software/qm@latest -- \
  qm init . --org acme --target docker
npm install
npm exec qm -- check
./sandbox/tools/example-tool/example-tool Ada
```

Observed output:

```text
=== qm check — acme ===
· sandbox: sandbox/
     tools : example-tool (executable)
     skills: greet
     Dockerfile: no
· plugins: (none)
· required secrets: ...
· optional secrets: ...
· sign-in email: disabled; use qm admin-login for administrator access

✓ check passed — config, sandbox layer, and plugins are valid.

Hello, Ada!
```

### 2. Boot the local web instance and run a first turn

Add `"sandbox": { "backend": "local" }` to `qm.config.jsonc` so core runs each scope's sandbox as a local Docker container (the scaffold leaves `sandbox` unset until you choose a backend), then configure secrets and start the stack:

```bash
npm exec qm -- setup        # prompts for provider key, ADMIN_GRANTS (you@example.com:org_admin), and PUBLIC_API_URL (http://qm-acme-core:8080)
npm exec qm -- up           # starts Postgres, core, and the web UI on http://localhost:8082
npm exec qm -- admin-login  # prints a 5-minute single-use administrator sign-in link
```

Open the printed sign-in link and ask the agent to run a command in your sandbox (for example, `Run uname -a in my sandbox`). To materialize custom binaries like `example-tool` into sandbox containers, add `install.files` to `sandbox/tools/<id>/tool.json` (see the [deploy-directory guide](https://labs.ycombinator.com/qm/guides/deploy-directory/)).

### Cloud deploys, templates, and hosted options

- **AWS, Render, or Fly.io:** Initialize an empty private repo with `qm init . --org <slug> --target <aws|render|fly>` (`render` also requires `--repo <url> --branch <name>`) and follow the [getting-started guide](https://labs.ycombinator.com/qm/guides/getting-started/) and [`cli/templates/deployment/deployment.md`](./cli/templates/deployment/deployment.md). You can also tell your coding agent `Let's deploy https://github.com/yc-software/qm`; `qm init` writes a deployment skill and creates no deployment CI.
- **Self-run templates:** [DigitalOcean](https://marketplace.digitalocean.com/apps/yc-qm), [E2B](https://e2b.dev/docs/agents/qm), [Render](https://render.com/docs/deploy-yc-qm), or [Superserve](https://docs.superserve.ai/integrations/agent-platforms/qm).
- **Hosted:** Try [Agent 37](https://www.agent37.com/qm), reach out if you are an infra provider interested in offering hosted QM, or [submit hosted interest for larger companies](https://docs.google.com/forms/d/e/1FAIpQLSfEAhWOYgGHSNHHm7Ae5rS0qH72tZgjA32jDvNmhfFMGsTfOg/viewform).

## What QM includes

- **Personal and shared scopes:** Everyone customizes a private workspace while collaborating with the agent in Slack channels, shared chats, and bots.
- **Slack and web surfaces:** Identity, transcripts, and settings carry across Slack and the built-in web app.
- **Admin controls:** Set org-level security postures, sharing policies, command approvals, and allowed models.
- **Internal web apps:** Agents build and publish custom internal apps scoped to selected people or capability links.
- **Shared skills and connectors:** Skills are scope-owned and shareable by grant, with admin-gated org promotion and git skill-pack imports; external services connect via MCP or optional Composio integration.
- **Background work:** Crons and watches run on schedule, and inbound webhooks fire on receipt, for inbox triage, repository tests and PRs, and channel updates while you are away.

## How it works

```mermaid
flowchart LR
  DB[("Postgres<br/>sessions · memory · queue")]

  subgraph CORE["Headless core"]
    API["API · identity · policy · scheduler"]
    LOOP["Agent loop<br/>(Pi)"]
    API <--> LOOP
  end

  SBX["Per-scope sandbox<br/>files · tools · logged-in services"]

  DB <--> API
  LOOP <--> SBX
```

Every turn runs through a headless core backed by Postgres (sessions, memory, run queue, and durable state). Core runs TypeScript directly on Node with Fastify for HTTP, calls configured model providers through Pi (its multi-provider agent loop), and exposes a small fixed tool surface including `execute`, which runs commands inside a scope's isolated sandbox.

Core also serves the public front door: sign-in, the optional built-in auth broker, and the web UI built with Vite and Lit (on S3-backed deployments outside Render, `qm ui publish` updates the static UI bundle without restarting core). Slack is an optional in-process plugin that core starts and supervises through a direct service client using Bolt.

Org config, custom tools, skills, and sandbox layers live in a deployment directory managed by the [`qm` CLI](./cli/README.md). Memory can route per scope to external providers alongside the built-in notebook, and a deployment can add its own compute as a [sandbox provider](https://labs.ycombinator.com/qm/guides/sandbox-providers/).

## Local development

Prerequisites: Node.js `>=24.22.1`, npm `>=11.10.0`, Docker, a disposable Postgres 16 database (`DATABASE_URL` with a role allowed to create databases), and `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` in `.env` or your shell (see [`.env.example`](./.env.example)).

```bash
npm ci
DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres npm test
npm run sandbox:local:build # build qm-sandbox-local:latest for local execute turns
npm run dev-instance:web    # web UI and settings
npm run dev-instance:slack  # Slack Socket Mode bot (requires a pool slot in ~/.config/qm/slack-pool/)
npm run dev-instance:both   # web and Slack together
```

`npm test` creates a throwaway database per test file and test app. Run `npm run dev-instance:doctor` to check local prerequisites and Slack pool slots; bare `npm run dev-instance` defaults to web for new instances and keeps the active surface on reload.

## Start QM from a script

Create a personal token in Settings → General → Personal tokens. It works with your own sessions until it expires or you revoke it.

```sh
export QM_URL=https://qm.example.com QM_TOKEN=qm_pat_...
qm chat "Summarize yesterday's support tickets"
qm chat "Now draft a reply to the oldest one" --session <id>
```

Without the CLI:

```sh
auth="Authorization: Bearer $QM_TOKEN"
curl "$QM_URL/api/sessions" -H "$auth"
curl "$QM_URL/api/sessions/<id>?tailTurns=5" -H "$auth"
curl "$QM_URL/api/sessions" -H "$auth" --json '{}'
curl "$QM_URL/api/turn" -H "$auth" --json '{"text":"Hello","threadRef":"<threadRef>","scopeId":"<scopeId>"}'
curl -N "$QM_URL/api/runs/<runId>/events" -H "$auth"
```

These list your sessions, read one, start one, send it a message and stream the reply. `threadRef` and `scopeId` come from the session. A token reads the sessions you can see, but only sends to ones on the web: a Slack conversation stays read-only. Nothing else in the API accepts a token, and an admin's token only reads. The agent still works as you in a session a token starts, so keep the token as safe as a password.

## Security and secrets

QM follows local coding agents (OpenCode, Codex, Claude Code): the agent acts as the person it works for, using their credentials and permissions, with security-relevant actions recorded in the audit log. An org sets a baseline security posture (`HARNESS_SECURITY_POSTURE`) that narrower scopes can only tighten:

- **Strict:** Every tool call (including connector calls via `mcp_call`) pauses for human approval unless an existing grant covers it; only `finish_silently`, `withdraw_approval`, and read-only `tool_search` skip the gate.
- **Auto (default):** Skips posture-level per-tool pauses (explicit tool-declared approvals and configured command-policy rules still apply) and blocks private-network access where the sandbox backend enforces egress policy.
- **Dangerous:** Disables posture-level tool gates and caps content screening at `observe`; explicit tool-declared approvals and configured command-policy rules still apply.

**Screening and command policy:** Set `securityScreen.mode` (`off`, `observe`, or `enforce`) and `securityScreen.classifier` (`model` or `proxy`) in `qm.config.jsonc`. Add custom command approvals or denials in the admin UI or via `PUT /v1/admin/scopes/<scopeId>/command-policy`.

**Sharing posture (`HARNESS_SHARING_POSTURE`):** Set `isolated` (default) or `open` independently of security posture to govern cross-scope file and skill recall while keeping personal memory private.

**Limitations:** QM is early, experimental software. Scope isolation, approvals, and screening are defense in depth, not a formal non-interference guarantee or a hardened multi-tenant public SaaS boundary. Model providers receive prompts and browser providers receive traffic; interactive surfaces assume one organization of authenticated internal users (published apps use separate capability links), and model output is not a disclosure filter. Read [`SECURITY.md`](./SECURITY.md) for the full threat model, sharing rules, and operator assumptions.

## Customize your instance

- **Config, tools, skills, and services:** Use a standalone `@yc-software/qm` deployment repository ([Quickstart](#quickstart)). It pins published release images and needs no source checkout; see [`cli/templates/deployment/deployment.md`](./cli/templates/deployment/deployment.md) and the [deploy-directory guide](https://labs.ycombinator.com/qm/guides/deploy-directory/).
- **Changes to QM itself:** Maintain a public or private source fork, keep deployment layers in `deploy/layers/<org>/` (private fork) or a separate private repo (public fork), and deploy via the target-specific build commands in the [source-forks guide](https://labs.ycombinator.com/qm/guides/source-forks/). Upstream syncing and contributions use the `.claude/skills/` coding-agent skills (`update-qm` and `upstream-pr`).

## Contributing

We accept feature contributions as _human-written_ text, not code: open a GitHub issue with informal text, and if we are aligned we will handle implementation (see [`CONTRIBUTING.md`](./CONTRIBUTING.md)). Report bugs via GitHub issues and security vulnerabilities privately via [`SECURITY.md`](./SECURITY.md).

## Going deeper

| Guide                                                                          | Covers                                                          |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| [labs.ycombinator.com/qm](https://labs.ycombinator.com/qm/)                    | Documentation site                                              |
| [self-hosting](https://labs.ycombinator.com/qm/guides/self-hosting/)           | Run QM on Mac or Linux with a hosted model or Ollama            |
| [getting-started](https://labs.ycombinator.com/qm/guides/getting-started/)     | First production deployment, end to end                         |
| [source-forks](https://labs.ycombinator.com/qm/guides/source-forks/)           | Private source forks, target-specific builds, and upstream sync |
| [cli](https://labs.ycombinator.com/qm/guides/cli/)                             | The `qm` CLI and deployment directory contract                  |
| [deploy-directory](https://labs.ycombinator.com/qm/guides/deploy-directory/)   | Deployment directory schema and verification clauses            |
| [model-gateway](https://labs.ycombinator.com/qm/guides/model-gateway/)         | Discovering and routing models through a gateway                |
| [ollama](https://labs.ycombinator.com/qm/guides/ollama/)                       | Running turns on local models with Ollama                       |
| [porter](https://labs.ycombinator.com/qm/guides/porter/)                       | Running QM on Porter                                            |
| [sandbox-providers](https://labs.ycombinator.com/qm/guides/sandbox-providers/) | Adding a deployment-owned sandbox provider in core              |
| [superserve](https://labs.ycombinator.com/qm/guides/superserve/)               | Using Superserve for agent sandboxes                            |
| [`.env.example`](./.env.example)                                               | Environment variables documented in place                       |
| [`plugins/`](./plugins)                                                        | Core-hosted surfaces (web UI, portal, auth broker)              |

## License

Except where otherwise noted, QM is available under the [MIT License](./LICENSE).
