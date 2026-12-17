#!/bin/sh
cd "$HOME" || exit 1

row() {
  printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4"
}

count() {
  find "$@" 2>/dev/null | wc -l | tr -d ' '
}

found() {
  [ "$2" -gt 0 ] && row agents "$1" "$3" "$2 $4"
}

[ -f .claude/CLAUDE.md ] && row agents .claude/CLAUDE.md "Claude Code memory" "~/.claude/CLAUDE.md"
found .claude/projects/memory "$(count .claude/projects -mindepth 3 -maxdepth 3 -path '*/memory/*.md')" "Claude Code auto memory" "notes"
found .claude/skills "$(count .claude/skills -mindepth 2 -maxdepth 2 -name SKILL.md)" "Claude Code skills" "skills"
found .claude/commands "$(count .claude/commands -name '*.md')" "Claude Code commands" "commands"
found .claude/agents "$(count .claude/agents -name '*.md')" "Claude Code subagents" "subagents"
found .claude/projects "$(count .claude/projects -mindepth 2 -maxdepth 2 -name '*.jsonl')" "Claude Code past sessions" "sessions"
[ -f .codex/AGENTS.md ] && row agents .codex/AGENTS.md "Codex memory" "~/.codex/AGENTS.md"
found .codex/skills "$(count .codex/skills -mindepth 2 -maxdepth 2 -name SKILL.md)" "Codex skills" "skills"
found .codex/prompts "$(count .codex/prompts -name '*.md')" "Codex prompts" "prompts"
found .codex/sessions "$(count .codex/sessions -name '*.jsonl')" "Codex past sessions" "sessions"
found .cursor/rules "$(count .cursor/rules -name '*.md*')" "Cursor rules" "rules"
found .cursor/skills "$(count .cursor/skills -mindepth 2 -maxdepth 2 -name SKILL.md)" "Cursor skills" "skills"
found "Library/Application Support/Cursor/User/workspaceStorage" "$(count "Library/Application Support/Cursor/User/workspaceStorage" -mindepth 2 -maxdepth 2 -name state.vscdb)" "Cursor past chats" "workspaces"

find . \( -name Library -o -name node_modules -o -name Pictures -o -name Music -o -name Movies \) -prune \
  -o -type d -name .git -print -prune -o -type d -name '.?*' -prune |
  sed 's|^\./||; s|/\.git$||' | while IFS= read -r repo; do
    [ "$repo" = .git ] && repo=.
    rules=""
    for file in CLAUDE.md AGENTS.md .cursorrules; do [ -f "$repo/$file" ] && rules="$rules $file"; done
    [ -d "$repo/.cursor/rules" ] && rules="$rules .cursor/rules"
    row repos "$repo" "${repo##*/}" "~/$repo${rules:+ ·$rules}"
    find "$repo" \( -name node_modules -o -type d -name '.?*' \) -prune -o -type f -name '.env*' \
      ! -name '*.example' ! -name '*.sample' ! -name '*.template' -print 2>/dev/null |
      sed 's|^\./||' | while IFS= read -r env; do
        row env "$env" "${env#"$repo"/}" "~/$repo"
      done
  done

for history in .zsh_history .bash_history .local/share/fish/fish_history; do
  [ -s "$history" ] && row shell "$history" "Shell history" "~/$history"
done

documents() {
  find "$1" -type f \( -name '*.md' -o -name '*.txt' -o -name '*.pdf' -o -name '*.docx' -o -name '*.pages' \
    -o -name '*.key' -o -name '*.pptx' -o -name '*.xlsx' -o -name '*.csv' \) | wc -l | tr -d ' '
}

for entry in Documents/* Desktop/*; do
  [ -e "$entry" ] || continue
  n=$(documents "$entry")
  [ "$n" -gt 0 ] || continue
  size=$(du -sh "$entry" | cut -f1 | tr -d ' ')
  if [ -d "$entry" ]; then
    row files "$entry" "${entry##*/}" "~/$entry · $n documents, $size"
  else
    row files "$entry" "${entry##*/}" "~/${entry%/*} · $size"
  fi
done

app() {
  label=$1
  shift
  for path in "$@"; do
    if [ -e "$path" ]; then
      case "$path" in /*) row apps "$label" "$label" "$path" ;; *) row apps "$label" "$label" "~/$path" ;; esac
      return
    fi
  done
}

app GitHub .config/gh/hosts.yml
app Slack /Applications/Slack.app "Library/Application Support/Slack"
app Linear /Applications/Linear.app "Library/Application Support/Linear"
app Notion /Applications/Notion.app "Library/Application Support/Notion"
app Zoom /Applications/zoom.us.app
app Figma /Applications/Figma.app
app Dropbox Library/CloudStorage/Dropbox /Applications/Dropbox.app
app "Microsoft Outlook" "/Applications/Microsoft Outlook.app"
google=""
for drive in Library/CloudStorage/GoogleDrive-*; do
  [ -d "$drive" ] && google=1 && row apps "Google ${drive#*GoogleDrive-}" "Google" "${drive#*GoogleDrive-}"
done
[ -z "$google" ] && app Google "Library/Application Support/Google/Chrome/Default"
exit 0
