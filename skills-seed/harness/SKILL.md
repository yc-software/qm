---
name: harness
description: Drive a real Claude Code session on a computer for a coding task — start it, answer its questions and permission requests yourself, steer or interrupt it mid-run, and let an engineer join the live session. Use when the person asks for Claude Code, or when the repository's own Claude Code setup (CLAUDE.md, .claude rules, hooks, skills) should do the work.
---

# Driving Claude Code

You stay the person's point of contact; Claude Code does the hands-on work on a computer you pick. A small bridge on that computer runs Claude Code through the Agent SDK, keeps a numbered event log on disk, and connects out to core. Core records the session and wakes this conversation when Claude Code asks a question, wants a permission, finishes a turn, errors or exits. In Slack a single status message in the thread is edited as it works.

## Start

1. Create the session from this conversation:
   `curl -s -X POST -H "x-agent-capability: $AGENT_API_TOKEN" -H 'content-type: application/json' "$AGENT_API_URL/v1/harness-sessions" -d '{"purpose":"<short task>"}'`
   The session runs on this conversation's default computer; to use another, add its id from `sandbox` list as `"sandboxId"`. Core keeps that computer running while the session lives. It returns `session.id`, a bridge `token`, a `modelToken` and `syncPath`. Both tokens work for this session only and stop working when it ends; keep them on that computer.
2. On the computer (pass its `sandbox_id` on every call), install once, then start the bridge:
   ```sh
   bash <skill dir>/scripts/install.sh           # puts the bridge and Claude Agent SDK in ~/.qm-harness/bin
   D=~/.qm-harness/<session id>
   node ~/.qm-harness/bin/bridge.mjs init --dir $D --cwd <repo checkout> \
     --sync-url "$AGENT_API_URL<syncPath>" --token '<token>' --model-token '<modelToken>' \
     --model <model id> --small-model <model id>
   node ~/.qm-harness/bin/bridge.mjs start --dir $D
   ```
   `start` runs the bridge in the background, outliving your turn, and restarts it if it crashes; it stops by itself when the session ends. Claude Code runs on the company's models through `$MODEL_GATEWAY_URL` with the session's `modelToken`, never a personal key; pick `--model` and `--small-model` from `GET $MODEL_GATEWAY_URL/v1/models`.
3. Send the task as the first command (below). Write it like a brief to a capable colleague: goal, constraints, how to check the work.

## Commands

`POST $AGENT_API_URL/v1/harness-sessions/<id>/commands` with one of:

- `{"type":"send","text":"…"}` — a new message; queued if Claude Code is mid-turn.
- `{"type":"steer","text":"…"}` — the same, marked as steering from you.
- `{"type":"interrupt","text":"…"}` — stop the current turn now; `text` (optional) becomes the next message.
- `{"type":"answer","requestId":"…","behavior":"allow"}` or `{"type":"answer","requestId":"…","behavior":"deny","message":"why, and what to do instead"}` — a permission request.
- `{"type":"answer","requestId":"…","answers":{"<question text>":"<chosen label or free text>"}}` — a question.
- `{"type":"set_mode","mode":"acceptEdits"}` — `default`, `acceptEdits` or `plan`.
- `{"type":"stop"}` — end the session.

`GET /v1/harness-sessions/<id>` shows its state, pending requests and recent events; `GET /v1/harness-sessions` lists this conversation scope's live sessions. The full log is on the computer: `node ~/.qm-harness/bin/bridge.mjs log --dir $D`.

## Judgment

- Answer permission requests and questions yourself whenever you would act without asking in your own work: reading, editing inside the checkout, running tests, linters and the repo's own scripts. Bring the person in for what you would ask them about anyway: pushing, opening or merging PRs, deploys, migrations on shared data, production access, spending money, deleting work, or a genuine product decision. Say what you approved when it matters.
- Replies in this thread while it runs are usually meant for it. Relay them as `steer`, naming who said it, unless they are clearly addressed to you; say what you sent.
- After a finished turn, check the work (diff, tests) before telling the person it is done. Steer it rather than redoing its work yourself.
- Stop the session when the task is done or abandoned.

## Engineer joins

An engineer with a shell on the computer can join the live session: `node ~/.qm-harness/bin/bridge.mjs attach --dir $D`. They see events as they happen and can type to Claude Code; your messages wait while they type. `/handoff` gives them the session in the `claude` CLI (`claude --resume <id>` in the checkout); `/takeback` returns it to the bridge. Their joins, leaves and handoffs show up in the event log.

## Recovery

- The bridge keeps retrying core with backoff and replays every unacknowledged event when core comes back, so a core restart needs nothing from you.
- If the bridge crashes, `start` restarts it: it resumes the Claude Code session by its ID and replays its log. A crash mid-turn wakes you with an error; the turn and its pending requests are gone, so tell Claude Code to continue. If the computer restarted, run `start` again.
