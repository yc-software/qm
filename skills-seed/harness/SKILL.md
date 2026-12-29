---
name: harness
description: Drive a real Claude Code or Codex session on a computer for a coding task — start it, answer its questions yourself, steer or interrupt it mid-run, and let an engineer join the live session. Use when the person asks for Claude Code or Codex, or when the repository's own agent setup (AGENTS.md, CLAUDE.md, .claude or .codex rules, hooks, skills) should do the work.
---

# Driving Claude Code and Codex

You stay the person's point of contact; the harness (Claude Code or Codex) does the hands-on work on a computer you pick. A small bridge on that computer runs it (Claude Code through the Agent SDK, Codex through `codex app-server`), keeps a numbered event log on disk, and connects out to core. Both harnesses produce the same events and take the same commands. Core records the session; you hear from it by waiting on it inside a turn, or by a wake once your turn has ended. In Slack a single status message in the thread is edited as it works.

## Start

1. On the computer that will run it (`execute` with its `sandbox_id`), create the session and pipe the reply to bash, naming the harness, the checkout and the models (pick them from `GET $MODEL_GATEWAY_URL/v1/models`; both harnesses run on the company's models, never a personal key):
   `curl -fsS -X POST -H "x-agent-capability: $AGENT_API_TOKEN" -H 'content-type: application/json' "$AGENT_API_URL/v1/harness-sessions" -d '{"purpose":"<short task>","harness":"claude-code","sandboxId":"<this computer's id>","cwd":"<repo checkout>","model":"<model id>","smallModel":"<model id>"}' | bash`
   `harness` is `claude-code` (the default; needs `model` and `smallModel`, both Claude models) or `codex` (needs only `model`, an OpenAI model). Use the one the person asks for; otherwise either does the job.
   It prints the session id, installs the bridge and the harness, starts it in the background (it outlives your turn and restarts after a crash) and prints `connected to core` once core has heard from it; the status message then reads "connected". Core keeps the computer running while the session lives, and the bridge stops by itself when the session ends. If curl fails, run it again without `| bash` to see what core said.
   Claude Code works in the resolved path of `cwd`, so when it runs through a symlink, its tool calls and `started` event show the target path; both name the same checkout. Codex shows `cwd` as given.
2. Send the task as the first command (below). Write it like a brief to a capable colleague: goal, constraints, how to check the work.

Both run without asking before commands or edits (`bypassPermissions`; for Codex, its "never ask" approval policy with full access), as engineers usually run them. Their questions (Claude Code's `AskUserQuestion`, Codex's `request_user_input`) still reach you as `question` events in every mode. `set_mode` makes it ask before acting again.

Their commits keep the computer's own git identity (global config) as committer whatever they set in the checkout, so a host that only accepts the pushing account as committer takes them. The author is their choice; name the requester in the brief.

## Commands

`POST $AGENT_API_URL/v1/harness-sessions/<id>/commands` with one of the bodies below. Every command comes from QM (`by: "qm"`, with the person you act for as `onBehalfOf`), so name a person in the text when you pass on their words:

- `{"type":"send","text":"…"}` — a new message; mid-turn, Claude Code queues it and Codex takes it into the running turn.
- `{"type":"steer","text":"…"}` — the same, marked as steering from you.
- `{"type":"interrupt","text":"…"}` — stop the current turn now; `text` (optional) becomes the next message.
- `{"type":"answer","requestId":"…","behavior":"allow"}` or `{"type":"answer","requestId":"…","behavior":"deny","message":"why, and what to do instead"}` — a permission request. Codex gets a denial's message as a message from you right after it.
- `{"type":"answer","requestId":"…","answers":{"<question text>":"<chosen label or free text>"}}` — a question. A `message` alone answers every question with it.
- `{"type":"set_mode","mode":"acceptEdits"}` — `bypassPermissions`, `acceptEdits`, `default` or `plan`. For Codex the change applies from its next turn; `acceptEdits` and `default` both ask before any command it does not know to be safe (even simple reads), and `plan` adds its plan mode.
- `{"type":"stop"}` — end the session. Its exit wakes no one.

`GET /v1/harness-sessions/<id>` shows its state, pending requests and recent events. A `progress` event's `input` is always the tool's input object; when it is long, its strings and lists come clipped and the event has `inputTruncated: true` (the bridge's log keeps it whole). Codex's tools show as `shell`, `apply_patch`, `web_search` and `mcp__<server>__<tool>`. Every `turn_done` event carries that turn's own `usage`: input, output, cache-read and cache-write tokens, plus Claude Code's cost estimate (`costUsd`; Codex reports none). `GET /v1/harness-sessions` lists this conversation scope's live sessions. The full log is on the computer: `node ~/.qm-harness/bin/bridge.mjs log --dir ~/.qm-harness/<id>`.

## Waiting for it

Within a turn, block on its next news instead of polling the log:
`curl -s -X POST -H "x-agent-capability: $AGENT_API_TOKEN" -H 'content-type: application/json' "$AGENT_API_URL/v1/harness-sessions/<id>/wait" -d '{}'`
It returns as soon as the harness connects, asks a question, wants a permission, finishes a turn, errors or exits, with the events since you last waited, or after 50 seconds (`"timeoutSeconds"` sets another) with `"timedOut":true`; call it again to keep waiting. Events a wait returned never wake you later.

If you end your turn instead, the same news wakes this conversation once it is between turns: several events that arrive while you are busy come as one wake.

## Judgment

- Answer its questions and any permission requests yourself whenever you would act without asking in your own work. Bring the person in for what you would ask them about anyway: pushing, opening or merging PRs, deploys, migrations on shared data, production access, spending money, deleting work, or a genuine product decision. Tell the harness in the brief which of those to leave to you, and not to skip the repository's commit hooks (`--no-verify`) without asking.
- Replies in this thread while it runs are usually meant for it. Relay them as `steer`, naming who said it, unless they are clearly addressed to you; say what you sent.
- After a finished turn, check the work (diff, tests) before telling the person it is done. Steer it rather than redoing its work yourself.
- Stop the session when the task is done or abandoned, before you end the turn that finishes the work.

## Engineer joins

An engineer with a shell on the computer can join the live session: `node ~/.qm-harness/bin/bridge.mjs attach --dir ~/.qm-harness/<id>`. They see events as they happen and can type to the harness; your messages wait while they type. `/handoff` gives them the session in the harness's own CLI (it prints the command: `claude --resume <id>`, or the bridge's `codex … resume <id>` on the company's models); `/takeback` returns it to the bridge. Their joins, leaves and handoffs show up in the event log.

## Recovery

- The bridge keeps retrying core with backoff and replays every unacknowledged event when core comes back, so a core restart needs nothing from you.
- If the bridge or the harness crashes it restarts: it resumes the session (Claude Code by its session ID, Codex by its thread ID) and replays its log. A crash mid-turn wakes you with an error; the turn and its pending requests are gone, so tell it to continue. If the computer restarted, run `node ~/.qm-harness/bin/bridge.mjs start --dir ~/.qm-harness/<id>` again.
