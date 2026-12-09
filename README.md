<p align="center">
  <img src="docs/images/qm-logo.png" alt="QM" width="120">
</p>

<div align="center">

**A multiplayer agent harness for teams. In Slack and on the web.**<br>
Run it in your own cloud, with your own models and keys.

[![CI](https://img.shields.io/github/actions/workflow/status/yc-software/qm/cicd.yml?branch=main&label=CI&style=flat-square)](https://github.com/yc-software/qm/actions/workflows/cicd.yml)
[![license](https://img.shields.io/badge/license-MIT-4c1?style=flat-square)](./LICENSE)
[![node](https://img.shields.io/badge/node-24.15%2B-3178c6?style=flat-square)](./package.json)
[![npm](https://img.shields.io/npm/v/@yc-software/qm?label=npm&color=000&style=flat-square)](https://www.npmjs.com/package/@yc-software/qm)

[Deploy](#deploy-it-for-your-org) · [How it works](#how-it-works) · [Security model](#security-and-secrets) · [Customize](#customize-your-instance) · [Contribute](#contributing) · [Documentation](https://labs.ycombinator.com/qm/)

</div>

## Overview

Most agents are designed like personal assistants. You can make one work for a whole
team, but it quickly gets complex. QM is designed for teams. Everyone gets
their own isolated workspace, and can also collaborate with the agent in channels, shared chats, and bots.

Each person and each room has its own scoped memory, files, keychain view, permissions,
crons, web apps, and durable sandbox.

Agents are always on. Each one has its own computer and memory, and keeps working on
schedules and webhooks while you're away. Hosted always-on agents like ChatGPT Dots and
Grok Bot run in the vendor's cloud on the vendor's models. QM runs in yours.

It's built with open source in mind. Pick your own model and switch between models; Pi
runs models from many providers, so a deployment isn't tied to any single vendor.

## Setup

Tell your coding agent of choice `Let's deploy https://github.com/yc-software/qm`. From here, it should follow the deployment guide in this repo.

An easy way to run QM yourself is with [DigitalOcean](https://marketplace.digitalocean.com/apps/yc-qm), [E2B](https://e2b.dev/docs/agents/qm), [Render](https://render.com/docs/deploy-yc-qm), or [Superserve](https://docs.superserve.ai/integrations/agent-platforms/qm).

If you'd rather a fully hosted option, you can try [Agent 37](https://www.agent37.com/qm).

If you're an infra provider interested in offering a hosted version of QM, feel free to reach out.

If you're at a bigger company and are interested in a hosted version of QM, let us know [here](https://docs.google.com/forms/d/e/1FAIpQLSfEAhWOYgGHSNHHm7Ae5rS0qH72tZgjA32jDvNmhfFMGsTfOg/viewform).

## Features

- **Personal and shared scopes.** People customize the agent to be _theirs_, and still
  work with it collaboratively in Slack channels, shared chats, and bots.
- **Slack and web.** The same identity and configuration carries between Slack and the
  web app.
- **Admin control.** Set org-level configuration, security and sharing postures. Choose which
  models are available.
- **Web apps.** Spin up custom internal apps and publish them to the right people.
- **Shared skills.** Skills are scope-owned and shareable by grant, with admin-gated
  promotion to the whole org and skill packs imported from git repositories.
- **Background work.** Crons, watches, and inbound webhooks work while you're away.

## What you can do with it

- Search internal notes, email, documents, databases, and the web together
- Build internal apps, publish them to the right people, and keep their data current
- Learn your writing voice from past sends, then triage your inbox on a schedule —
  labels and reply drafts included
- Work in an existing repository: run tests, open PRs, monitor CI, check system logs
- Track a project in a shared channel and post updates and follow-ups

## Architecture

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

Core requires Postgres: set `DATABASE_URL`. Tests need one too: `DATABASE_URL=<disposable Postgres> npm test` creates a
throwaway database per test file and per test app. To exercise a branch against a real model and real Postgres, run
`npm run dev-instance:web` for the web UI and settings or `npm run dev-instance:slack` for Slack.
Use `npm run dev-instance:both` when testing both surfaces together. Bare
`npm run dev-instance` defaults to web for new instances and preserves the surface
on reload. Switch an existing instance with an explicit surface command.

## How it works

Every turn runs through a central core, which can use a variety of models
to generate the response. A Postgres persistence layer holds user data, session history,
and other durable state. The agent has a small, fixed tool surface; one of those tools is
`execute`, which runs commands in the scope's own isolated sandbox — its durable computer,
where installed tools stay installed. Core also serves the public front door: sign-in, the optional built-in
auth broker, and the web UI, whose browser bundle ships as a static release that `qm ui publish` can update
without restarting core. These modules communicate with core over its HTTP API.
See [the core-hosted front door](docs/combined-services.md) for configuration and migration;
Slack is an optional in-process plugin that core starts
and supervises through a direct service client.

The core runs TypeScript directly on Node and uses Fastify for HTTP. The Slack plugin
uses Bolt; the web UI builds with Vite and renders with Lit.

The core itself is generic. Everything specific to one team — org config, custom tools
and skills, sandbox image, infrastructure — lives in a **deployment directory** that the
[`qm` CLI](./cli/README.md) validates and deploys. Every substrate (session store,
sandbox, memory) sits behind an interface. Memory can also be routed by scope to
[external providers](./docs/memory-providers.md) while retaining the built-in notebook.

## Call the API as yourself

In Settings → Personal access tokens, name the token, choose its expiry date and copy it before closing Settings. Keep it in your local credential store. A token has your current permissions on the user API, including admin access if you have it. Revoke it in Settings to stop new requests immediately.

```sh
curl --fail-with-body "$QM_URL/api/turn" -H "Authorization: Bearer $QM_TOKEN" \
  --json '{"text":"Hello"}'
curl -N "$QM_URL/api/runs/$RUN_ID/events" -H "Authorization: Bearer $QM_TOKEN"
```

Use the `runId` from the first response as `RUN_ID`. Neither request needs a browser cookie.

## Security and secrets

QM's approach follows local coding agents like OpenCode, Codex, and Claude Code: the
agent acts as the person it's working for, with their credentials and permissions, and
everything it does is audited. An org picks one security posture, which narrower scopes
can only tighten:

- **Strict** — every agent tool call pauses for human approval, except the two
  no-effect turn enders.
- **Auto** (default) — blocks private-network access.
- **Dangerous** — no tool approval gates, and content screening only observes.

Content screening is a deployment setting, `securityScreen.mode`: `off` (default),
`observe`, or `enforce`, with `securityScreen.classifier` choosing the built-in
`model` or an external `proxy`. When on, it classifies external content under every
posture. `observe` only records verdicts in the audit log. `enforce` quarantines
flagged content pending release approval, except under Dangerous, which caps
screening at `observe`.

Command policy ships with no rules. An administrator can add approval rules and hard
denials, for example for recursive deletes or destructive SQL, in the admin Command policy
card or with `PUT /v1/admin/scopes/<scopeId>/command-policy`. Configured rules apply in
every posture, Dangerous included.

Sharing posture is independent:

- **Isolated** — saving this posture for an organization, person or room prevents recall from that room in the person's DM. The deployment default alone does not.
- **Open** — on an authenticated internal turn that carries a person's authority, that
  person's opted-in personal files, artifacts, and skills may be read in an opted-in
  shared room. Shared rooms cannot read personal memory.

Ask QM in your own DM about a room you belong to. It can recall its notes from that
room or project, and messages it saw in a Slack channel or group DM. It never searches
another person's DM. Once QM's roster records that you left, new searches stop finding
the room's content; earlier replies stay in the conversation.

[`SECURITY.md`](./SECURITY.md) has the threat model, the operator assumptions, and the
known limitations.

## Deploy it for your org

Create an organization-owned deployment repository that depends on `@yc-software/qm`:

```bash
npm exec --yes --package=@yc-software/qm@latest -- \
  qm init . --org <slug> --target <aws|render|fly>
npm install
```

Render also needs `--repo` and `--branch`; see [`docs/getting-started.md`](./docs/getting-started.md).

Initialization materializes a deployment skill for an agent and walks through
infrastructure, web sign-in, connector credentials, optional Slack access, deployment,
and live verification — no source checkout required. Each deployment runs in the
operator's own cloud account; initialization does not generate or enable deployment CI,
and this repository has no production deployment workflow. See
[`deployment.md`](./deployment.md) for the details.

## Contributing

We take contributions as _human-written_ text, not code — see
[`CONTRIBUTING.md`](./CONTRIBUTING.md). Describe the change you'd like informally in a
`.txt` or `.md` file in [`adrs/`](./adrs/), and if we're aligned we'll handle the
implementation. Report vulnerabilities privately — see [`SECURITY.md`](./SECURITY.md),
not a public issue.

## Customize your instance

Choose how you want to customize QM:

- **Config, tools, skills, and services:** use the deployment repository above. It
  pins `@yc-software/qm` and uses that release's runtime images; no source copy is needed.
- **Changes to QM itself:** keep your own source fork, public or private. You may
  modify any part of core, including the runtime, plugins, CLI, docs, and CI.
  Contributing those changes upstream is optional.

### Create a source fork

For a private source fork, create a standalone private repository, outside GitHub's
fork network. Seed only `main` and explicitly set it as the default branch:

```bash
gh repo create <org>/qm-private --private
git clone --single-branch --branch main --no-tags git@github.com:yc-software/qm qm-private
git -C qm-private remote rename origin upstream
git -C qm-private remote add origin git@github.com:<org>/qm-private
git -C qm-private push -u origin main
gh repo edit <org>/qm-private --default-branch main
```

Do not seed with `git push --mirror`: it copies unrelated upstream branches and tags,
leaves default-branch selection implicit, and can delete destination-only refs on later
pushes. The `upstream` remote supplies source updates without copying those refs to your
repository. For a public source fork, GitHub's Fork button is also an option. A GitHub
fork of a public repository cannot be private; keep private work outside that network.

Review inherited workflows before enabling Actions or adding credentials. Choose the CI
checks you want, and disable or adapt upstream release and publishing workflows for your
own package and image registries. Copying the source does not configure production
deployment CI.

### Customize and run your source

Keep deployment configuration, tools, skills, plugin images, and infrastructure in
`deploy/layers/<org>/` in a private source fork, or in a separate private deployment
repository when your source is public. Never commit secrets. See
[`deploy/layers/README.md`](./deploy/layers/README.md) for initialization and layout.
Keep deployment data separate from core code, but change core wherever your desired
behavior requires it.

From the source checkout, install dependencies with `npm ci` and use the in-tree CLI.
After completing the provider setup in [`deployment.md`](./deployment.md), build and
deploy your modified services explicitly:

```bash
node cli/bin/qm.ts check --config <deployment-dir>/qm.config.jsonc
node cli/bin/qm.ts plan --config <deployment-dir>/qm.config.jsonc --build-from .
node cli/bin/qm.ts up --config <deployment-dir>/qm.config.jsonc --build-from .
node cli/bin/qm.ts check --config <deployment-dir>/qm.config.jsonc --live
```

Use this checkout's CLI when changing the CLI itself. Without `--build-from`, the
normal deployment path selects published images, so editing source alone does not
change the deployed runtime. If you publish custom images instead, configure their
immutable references through `imageOverrides`. Follow the provider guide for sandbox
image builds; service builds do not replace that step.

### Keep it current

For a source fork, `update-qm` merges upstream changes while preserving intentional
local behavior. Land sync PRs with their merge ancestry intact, never squash or rebase
them. Conflicts are expected maintenance work, not a requirement to discard
customizations. Use `upstream-pr` only when you want to contribute a generic change;
it prepares a clean upstream branch without private deployment data or history.

For a package deployment, upgrade the exact `@yc-software/qm` dependency and lockfile,
review contract changes and generated assets, then validate and deploy. There is no
upstream source history to merge.

## Going deeper

- [labs.ycombinator.com/qm](https://labs.ycombinator.com/qm/) — the documentation site
- [`docs/getting-started.md`](./docs/getting-started.md) — first run, end to end
- [`cli/README.md`](./cli/README.md) — the `qm` CLI and the deployment directory contract
- [`docs/deploy-directory.md`](./docs/deploy-directory.md) — the deployment directory in full
- [`docs/principal-links.md`](./docs/principal-links.md) — one person, several sign-ins: linking principals
- [`docs/porter.md`](./docs/porter.md) — running qm on Porter
- [`docs/superserve.md`](./docs/superserve.md) — using Superserve for agent sandboxes
- [`.env.example`](./.env.example) — every knob, documented in place
- [`docs/swarms.md`](./docs/swarms.md) — durable agent pools, scoped messages, and blank Modal workers
- [`docs/model-gateway.md`](./docs/model-gateway.md) — discover and route models through a gateway
- [`docs/ollama.md`](./docs/ollama.md) — run turns on local models with Ollama
- [`plugins/`](./plugins) — the surfaces core hosts (web UI, portal, auth broker)

## License

Except where otherwise noted, QM is available under the [MIT License](./LICENSE).
