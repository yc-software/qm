# Desktop shell: one-shot commands now, sessions with approvals next

## Context

Computer use could only see and drive apps, so the simplest check on the person's Mac (a `ps`, a `defaults read`, a log tail) meant opening Terminal through accessibility and typing into it. Each investigation left windows behind and was slow, fragile and hard for the person to follow.

## Decision: stage A (shipped)

`computer.run(command, {cwd})` in the desktop runtime, implemented in `desktop/shell.mjs` in the Electron main process rather than in `desk`, which serves one accessibility request at a time.

- The person's login shell runs `-lc command` under `sandbox-exec` with `desktop/shell.sb`, a deny-by-default profile adapted from Codex's read-only Seatbelt policy (`codex-rs/sandboxing/src/seatbelt_base_policy.sbpl` and `seatbelt_preferences_policy.sbpl`, Apache-2.0). On top of Codex's base it allows every file read, preference reads, process information for any process and the `sysmond` and Spotlight services (so `pgrep`, `lsof` and `mdfind` work), and writes only to the temporary folder.
- An `(allow default)` profile with `(deny appleevent-send)` was tried first and dropped: on macOS 27 it still let commands launch apps with `open -a` and write the clipboard, and adding `(deny mach-lookup (global-name "com.apple.coreservices.appleevents"))` did not change that. Under the deny-by-default profile, QA on macOS 27.2.1 confirmed that Apple Events to Finder and System Events, `open -a`, `pbcopy`, writes outside the temporary folder and DNS/network all fail, while `pgrep`, `lsof`, `mdfind`, `defaults read`, `git`, `node` and `python3` work. Testing Apple Events needs an event that reaches the app (`count windows`); AppleScript answers `get name` of an application locally.
- Setuid programs (`ps`, `top`) cannot run in any sandbox, and `log show` refuses to run sandboxed; the model is told to use `pgrep` and `lsof` instead.
- The environment is rebuilt from the account, not inherited from the app.
- Output is captured head and tail, the first and last 25,000 characters of each stream. This bounds main-process memory for commands like `yes` or a large `cat`, and sizes stdout and stderr together to fit the runtime's existing 100,000-character result text limit, so stderr is never crowded out.
- The command runs in its own process group, killed after the caller's optional `timeoutMs` or before the desktop call's deadline (about 50 seconds), whichever comes first, on reset, and when the turn ends. The kill always lands at least `SHELL_RESULT_HANDOFF_MS` (1 second) before the call's deadline, so the command returns `timedOut: true` with its output instead of losing the race to the call's own timeout; packaged-app QA showed a command killed exactly at the call deadline returned nothing. Kill, close and output collection took under 10 ms in QA, so a second is ample.
- It reuses the existing turn binding: only person-initiated desktop turns, one owner at a time, the same sender checks as `desk` requests.

No server, protocol or schema change beyond the `desktop` tool description.

## Known gaps in stage A

- **No long-running or interactive commands.** Everything must finish within one `desktop` call; there is no stdin, no TTY and no way to poll a running process.
- **A call that outruns its own deadline loses everything it printed.** The handoff second covers returning a shell result, not slow JavaScript after `run` returns; `evaluate()` still resets the runtime when the call timer fires.
- **Commands inherit QM's privacy grants.** A child is attributed to QM, so reads that need Full Disk Access or other grants QM holds succeed.
- **`sandbox-exec` is deprecated by Apple.** It still ships and Codex and Chromium rely on it, but a future macOS could remove it; stage B should watch for that.
- **Commands are only visible in the transcript,** as the `desktop` tool's code. There is no per-command card in the UI.

## Decision: approvals and writable folders (shipped)

- A `desktop` call can name a project `folder` and a `commandPrefix`. Commands whose working directory is inside the folder run under the same profile with that folder writable (`-D WRITE`); a command that starts with the prefix and has no shell operators also gets the network (`-D NETWORK`, the mach services Codex's network policy allows). Credential folders are denied in every sandboxed command, as the profile's last rule.
- Naming a folder raises the existing approval card. The call names a standing grant for its folder and prefix on one Mac, the same kind of grant unsandboxed calls name, so This session and Always become the remembered "don't ask again" rules, stored as ordinary approval grants in Postgres, and cover later calls with the same folder and prefix whatever their code.
- Precedence: the profile's denials hold for any grant; a call without a matching grant waits on the card; a grant runs it without asking.
- Stopping sends SIGTERM to the group, then SIGKILL half a second later, so git and package managers can release locks. QM's one menu bar item (the meetings item, or one shown only while such a command runs) lists commands that can write and offers Stop Commands.

## Stage B: Codex-style sessions

Model it on Codex's `exec_command` / `write_stdin` and macOS Seatbelt sandboxing (`codex-rs/core/src/tools/handlers/shell_spec.rs`, `codex-rs/core/src/unified_exec`, `codex-rs/sandboxing/src/seatbelt.rs`, `codex-rs/execpolicy`).

1. **Separate tools.** Add `mac_exec {cmd, workdir, tty, yield_ms, max_output}` and `mac_stdin {session, chars, yield_ms}` alongside `desktop`. Both relay through the same client-relay path, so a command can outlive one call. `mac_exec` returns output so far plus a session id when the process is still running.
2. **PTY sessions.** Run them in the main process (`node-pty`, rebuilt for Electron) or in `desk` (`portable-pty`). Sessions are keyed by turn owner and killed with the turn. Cap the number of live sessions per owner and their idle lifetime.
3. **Sandbox levels.** Read-only stays the default. Add a workspace-write level scoped to named writable roots, passed as `-D` parameters like Codex. Extend `shell.sb` with those roots, as Codex's profile does.
4. **Approvals.** A command that needs more than the default level (writes, network, full access) raises QM's existing approval card with the exact command, working directory and requested level. Approved prefixes can be remembered per person, in Postgres, in the spirit of Codex `execpolicy` rules.
5. **Visibility.** Show each command and its exit status in the session view as it runs, not only in the tool code.
6. **Environment parity.** Capture the login shell's environment once per session, like Codex's shell snapshot, instead of paying login-shell startup on every command.

When stage B lands, remove `computer.run` rather than keeping it as a wrapper, so there is one shell path.
