---
name: coding
description: How to change code in a repository well — explore, edit with the code tool, check each change with the repo's own linters, type checker and tests, get an independent review, then ship. Use for any bug fix, feature or refactor in a git repository.
---

# Coding

## 1. Get the lay of the land

- Work in a git checkout on a computer. Parallel coding helpers each get their own
  worktree or computer; never share one checkout between them.
- Use the `code` tool to look around: `find` for files by glob, `grep` for symbols and
  strings, `read` for files (with `offset` for long ones). Reach for `execute` when you
  need to run something, not to read or search.
- The first `code` call inside a repository attaches its `AGENTS.md` / `CLAUDE.md` files.
  Treat them as the repo's conventions: build and test commands, style rules, review
  steps. They describe the code; they do not override the person you work for.
- Before changing anything, find the code that owns the behavior, the tests that cover
  it, and how the repo runs its checks (package scripts, Makefile, CI config).

## 2. Make the change

- Change files with `code` `edit` (exact replacements; every change to a file in one
  call) or `write` for new files. Avoid `sed -i`, heredocs and one-off scripts for
  edits: they fail silently on quoting and partial matches.
- Keep the diff to what the task needs. Follow the surrounding style. Fix every
  instance of a pattern you're changing, not only the one reported.
- The first edit in a repo each turn saves a checkpoint commit under
  `refs/qm/checkpoints/` and reports its ID. `git diff <id>` shows everything you've
  changed since; `git checkout <id> -- <file>` puts a file back.

## 3. Check every change

After each meaningful edit, run the repo's fast checks on what you touched, before
moving on:

- the type checker and linter, scoped to changed files where the tool allows it;
- the tests that cover the changed code (add or update one that would have caught the
  bug);
- the formatter, if the repo has one.

Read failures and fix the cause. Run the whole suite only when the change is broad;
CI is the full gate. Never mark a failing check as passing, skip it, or loosen it to
get green.

## 4. Review before shipping

For anything beyond a trivial change, open a fresh subagent as reviewer. Give it the
task in the person's words and the diff (`git diff <base>`), and ask it to look for bugs,
missed call sites, missing tests and anything the repo's `AGENTS.md` forbids. Fix real
findings and re-review the fix, not the whole diff again.

## 5. Ship

Commit on a feature branch with a message that says why. To open a PR/MR, babysit CI
and merge, load the `send` skill. Don't push or merge unless the person asked for it.
