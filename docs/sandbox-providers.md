# Sandbox providers

A deployment can offer its own compute to the agent as one more sandbox provider, beside the built-in ones. Core loads no deployment code for this: it speaks a small HTTP protocol to a service the deployment runs, and that service maps each computer to a machine of its own. The provider shows up under its `id` in the `sandbox` tool's `list` and `create`, and `execute`, the file tools, background jobs and `retire` work on its computers as on any other ([sandbox resources](./sandbox-resources.md)).

## Configuration

`SANDBOX_PROVIDER_CONFIG` is the only setting. It is JSON:

```json
{
  "providers": [
    {
      "id": "pool",
      "url": "https://sandboxes.example.com/qm",
      "tokenEnv": "POOL_SANDBOX_TOKEN",
      "homeDir": "/home/dev",
      "actsAsCreator": false,
      "maxExecSec": 240
    }
  ]
}
```

| Field           | Required | Meaning                                                                                                                                                                                                                                                                  |
| --------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`            | yes      | The provider's name as the agent sees it. 1 to 63 lowercase letters, digits or hyphens, not starting or ending with a hyphen, and not the name of a built-in sandbox backend.                                                                                            |
| `url`           | yes      | Base URL of the provider service, without a query string. `https://`, or `http://` only on a private host, under the same rule as [memory providers](./memory-providers.md#troubleshooting).                                                                             |
| `tokenEnv`      | yes      | Name of the environment variable that holds the bearer token core sends. It must be set and non-empty in core's environment.                                                                                                                                             |
| `homeDir`       | yes      | Absolute home directory on the provider's machines, with no trailing slash. The workspace is `<homeDir>/workspace`.                                                                                                                                                      |
| `actsAsCreator` | no       | `true` when a machine carries its creator's own identity and logins. See [Computers that act as their creator](#computers-that-act-as-their-creator).                                                                                                                    |
| `maxExecSec`    | no       | The longest `timeoutSec` core sends in one `exec` request. A provider behind a proxy or daemon with a request ceiling sets it below that ceiling, leaving room for the minute core adds. See [Request duration](#request-duration). Unset, every command is one request. |

Unknown fields, a duplicate `id` and a missing token refuse to boot.

In a [deployment directory](./deploy-directory.md), put the JSON in `env.core.SANDBOX_PROVIDER_CONFIG` and route the token with `secretEnv.core`, which maps an environment variable in core to an entry in the target's secret store:

```jsonc
{
  "env": { "core": { "SANDBOX_PROVIDER_CONFIG": "{\"providers\":[{\"id\":\"pool\", ...}]}" } },
  "secretEnv": { "core": { "POOL_SANDBOX_TOKEN": "POOL_SANDBOX_TOKEN" } },
}
```

The token's value goes in the gitignored `.env` and reaches the target with `qm secrets push`, like every other operator secret.

## What the agent gets

- A provider is used only through sandbox resources: the agent creates a computer with `sandbox create` and the provider's `id`. A provider can never be `SANDBOX_BACKEND`, and scratch computers never run on one. When a scope's default computer is a provider's, scratch commands run on the deployment's default backend.
- A provider does not keep tenants apart, so only a single-tenant deployment can use one.
- Core reports no egress enforcement for these computers and sends none of its egress proxy settings; the machine's network is the provider's.
- `status` and `restart` are not offered. `retire` calls `delete`.
- Core installs no deployment tools and takes no home snapshots on these machines, and it exports files (to publish an app) only from the workspace. Their disk is the provider's to keep.
- On a provider without `actsAsCreator`, `execute` with `credentials` works as on any computer: at each provision core replaces the home's credential paths (`.aws`, `.netrc`, `.config/gh`, `.config/glab`, `.config/glab-cli`, `.config/gcloud` and those the deployment declares) with links into `/tmp/agent-creds`, moving anything already there to `<homeDir>/.agent-displaced`.

Outside `<homeDir>/workspace` core otherwise only adds files of its own: `$HOME/.agent-proc` for background jobs, `$HOME/.auto-pilot` for the review gate's git hooks when the turn has one, `<homeDir>/.qm-exec-*` while a detached command runs, and temporary files under `/tmp`. Skills and subagent directories live in the workspace.

## Protocol v1

Every call is `POST <url>/<op>` with a JSON body, `Authorization: Bearer <token>`, and the headers `x-qm-actor` and `x-qm-actor-aliases` naming the person who created the computer (`x-qm-actor-aliases` is a JSON array of that person's other attestable ids). Core follows no redirects.

- `ensure` `{ "name": string }` → `{ "state": "ready", "coldStart": boolean }` or `{ "state": "starting", "detail"?: string }`. Idempotent find-or-create of the machine called `name`. The provider answers within about 30 seconds; core repeats the call while it says `starting`, showing `detail` as the computer's status, until it is ready. Core gives up after 15 minutes of `starting`, so that a machine that never comes up does not hold the computer forever. Core calls `ensure` at the start of every provision, so it should be cheap for a machine that is already up. `coldStart` is advisory: core does nothing with it beyond an audit entry.
- `exec` `{ "name": string, "script": string, "timeoutSec": number }` → `{ "stdout": string, "stderr": string, "code": number, "timedOut": boolean }`. Runs `script` with bash on the machine.
- `delete` `{ "name": string }` → `{}`. Idempotent.
- Errors: any non-2xx with `{ "error": { "code": string, "message": string } }`. `code: "not_found"` on `exec` means the machine no longer exists (providers may reap idle machines); the next provision ensures it again. Every error's `message` reaches the agent verbatim with its code.
- `name` is core's own machine name: lowercase letters, digits and hyphens, at most 63 characters. The provider maps it to its own ids.

There are no file endpoints. Core reads and writes files over `exec` in base64 chunks of at most 64 KiB per write and 256 KiB per read, and runs background jobs as short `exec` calls against files under `$HOME/.agent-proc`.

Core retries `ensure` and `delete` on a network failure or a 429, 500, 502, 503 or 504 answer. It never retries `exec`.

### Request duration

Core waits for an `exec` answer for `timeoutSec` plus one minute, so a provider that enforces `timeoutSec` always answers first. Without `maxExecSec`, `timeoutSec` is the command's own timeout, which can be 15 minutes for a file transfer.

With `maxExecSec`, core never sends a larger `timeoutSec`. A command allowed to run longer keeps its own timeout: core starts it detached on the machine with `nohup` under `timeout`, polls for its exit with short `exec` calls, then collects its output from `<homeDir>/.qm-exec-*`. This needs `nohup` and `timeout` on the machine.

## Computers that act as their creator

Set `actsAsCreator` when a machine holds the identity and logins of the person it was made for, so whoever runs a command on it acts as that person. Core then enforces, for every computer of that provider:

- Only the creator can create it, and only in their own personal scope: never as a background job's computer or a swarm's worker or forum.
- Only the creator can use, list or retire it, and only from their own private conversation with QM.
- It is never a scope's default computer, so every command names it with `sandbox_id`.
- `execute` on it refuses `credentials`, and core leaves the home's credential paths alone: the machine's logins are the person's own.

Each call to the provider still names the creator in `x-qm-actor`, so the provider can check that the machine it maps `name` to belongs to them.
