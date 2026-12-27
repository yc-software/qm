# Antigravity

Antigravity runs Google's `agy acp` over the Agent Client Protocol on the person's own Google AI Pro or Ultra subscription. It is a delegated coding agent, never a model provider for you. Core allows it only from the person's own all-internal 1:1 conversation and on a computer that conversation owns, and mints it no model token. The bridge passes agy only a short allowlist of environment variables, so no company, QM, connector or Google API-key credentials reach it, and refuses to start unless `agy` is signed in, `agy usage` shows subscription quota, the session reports a Google AI Pro or Ultra plan, and AI credit overages are off (`useG1Credits: false`), with no API-key provider, Cloud project or ADC configured.

## Setup

Install with `bash <skill dir>/scripts/install.sh antigravity`, then run `node ~/.qm-harness/bin/antigravity.mjs doctor` on the computer before the first session. It reports whether `agy` is installed and its version, sign-in state, what blocks subscription-only billing, quota left and reset times for each model group and the models the account offers. It exits 0 when ready.

- Not signed in: run `agy login --no-browser` as a background job (interactive-login skill), give the person the URL, and send their code to it. If they have a shell on the computer, they can run it themselves instead, so the code never passes through chat. `agy` keeps the sign-in in the OS keyring, or in a file under `~/.gemini` on a headless computer, so it lives on that computer for that person; sign out with `agy logout`. Start the bridge from a command with no credentials selected.
- Overages not explicitly off: ask the person, then `node ~/.qm-harness/bin/antigravity.mjs subscription-only`, which sets only `useG1Credits` to false. Never turn overages on, add an API key or switch billing for them, and never accept an Antigravity prompt to use AI credits; the bridge checks the setting before every message and after every answer, and stops the session if it flips.

## Session

- `init` flags, all optional: `--model "<name or id>"`, `--thought-level <level>` and `--resume <Antigravity session id>`. Leave `--model` off to keep the account's default; a model the account doesn't offer stops the session rather than falling back.
- Plan and quota: `started` carries `plan` and `quota` (`remaining` is a fraction of each weekly or 5-hour window); `node ~/.qm-harness/bin/antigravity.mjs usage` reads it again. A quota error during a turn arrives as an `error` event with Google's message and `resetsAt` when given; tell the person when it resets rather than retrying.
- Model, thinking level and mode: `started` and `options` events list what the account offers; change them with `set_option` (`model`, `thought_level`, `mode`). Antigravity runs only in `default`, `accept-edits` or `plan`, the only modes listed; any other mode, such as `auto`, which runs commands without asking, is refused and reset to `default` at start.
- Tool events: each tool call arrives as `progress`. A `tool_done` follows only for a file change (with its diffs) or a failed tool (with its output); reads and commands that finish send nothing more, so take their results from the agent's reply.
- `steer` goes into the running turn, but Antigravity refuses it while a permission or question waits; answer that first. Approvals are one-time only; a request offering no one-time approval is cancelled. A denial's `message` reaches Antigravity as the next prompt once the turn ends, since Antigravity takes no reason with a denial.
- Resume an earlier session: create a new harness session and `init` it with `--resume <session id>` from an earlier `started` event.
- A session that ends with `auth_required`, `subscription_only`, `subscription_unverified`, `agy_missing`, `protocol_unsupported`, `session_not_found` or `option_unavailable` carries a message saying what to fix; fix it and start a new session.
