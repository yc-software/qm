#!/bin/sh
cd "$HOME" || exit 1

row() {
  printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4"
}

count() {
  if [ -e "$1" ]; then find "$@" | wc -l | tr -d ' '; else echo 0; fi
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

documents=$(mktemp)
find . -xdev \( -name Library -o -name Downloads -o -name Pictures -o -name Music -o -name Movies -o -name node_modules \
  -o -name vendor -o -name target -o -name venv -o -name __pycache__ \) -prune \
  -o -type d -name .git -print -prune -o -type d -name '.?*' -prune \
  -o -type f -name '.env*' ! -name '*.example' ! -name '*.sample' ! -name '*.template' -print \
  -o -type f \( -path './Documents/*' -o -path './Desktop/*' \) \( -name '*.md' -o -name '*.txt' -o -name '*.pdf' \
  -o -name '*.docx' -o -name '*.pages' -o -name '*.key' -o -name '*.pptx' -o -name '*.xlsx' -o -name '*.csv' \) -print |
  sed 's|^\./||' | while IFS= read -r path; do
    case "$path" in
      .git | */.git)
        repo=${path%.git}
        repo=${repo%/}
        rules=""
        for file in CLAUDE.md AGENTS.md .cursorrules .cursor/rules; do [ -e "${repo:-.}/$file" ] && rules="$rules $file"; done
        row repos "${repo:-.}" "${repo##*/}" "~/$repo${rules:+ ·$rules}"
        ;;
      .env* | */.env*) row env "$path" "${path##*/}" "~/${path%/*}" ;;
      *) printf '%s\n' "$path" >>"$documents" ;;
    esac
  done

for shell in zsh bash fish; do
  case $shell in fish) history=.local/share/fish/fish_history ;; *) history=.${shell}_history ;; esac
  [ -s "$history" ] && row shell "$history" "$shell history" "~/$history"
done

awk -F/ '{ entry = $1 "/" $2; n[entry]++; dir[entry] = NF > 2 } END { for (e in n) print e "\t" n[e] "\t" dir[e] }' "$documents" |
  sort | while IFS="$(printf '\t')" read -r entry n dir; do
    if [ "$dir" = 1 ]; then
      row files "$entry" "${entry##*/}" "~/$entry · $n documents"
    else
      row files "$entry" "${entry##*/}" "~/${entry%/*}"
    fi
  done
rm -f "$documents"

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
