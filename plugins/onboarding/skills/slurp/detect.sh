#!/bin/sh
cd "$HOME" || exit 1
limit=${SLURP_SECONDS:-40}
depth=4
deadline=$(($(date +%s) + limit))
raw=$(mktemp "${TMPDIR:-/tmp}/slurp.XXXXXX") || exit 1
trap 'rm -f "$raw"' EXIT

row() {
  printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4"
}

count() {
  if [ -e "$1" ]; then find "$@" | wc -l | tr -d ' '; else echo 0; fi
}

found() {
  [ "$2" -gt 0 ] && row agents "$1" "$3" "$2 $4"
}

repo() {
  rules=""
  for file in CLAUDE.md AGENTS.md .cursorrules .cursor/rules; do [ -e "$1/$file" ] && rules="$rules $file"; done
  printf 'repo\t%s\t%s\n' "$1" "$rules"
  for file in "$1"/.env* "$1"/*/.env* "$1"/*/*/.env*; do
    case "$file" in */node_modules/* | */vendor/*) continue ;; esac
    [ -f "$file" ] && printf 'file\t%s\n' "$file"
  done
}

walk() {
  for entry in "$1"*; do
    [ -L "$entry" ] && continue
    if [ -d "$entry" ]; then
      case "$3/${entry##*/}" in
        home/Library | home/Applications | home/Downloads | home/Pictures | home/Music | home/Movies) continue ;;
        */node_modules | */vendor | */target | */venv | */__pycache__) continue ;;
      esac
      if [ -e "$entry/.git" ]; then
        repo "$entry"
      elif [ "$3/$entry" = home/Documents ] || [ "$3/$entry" = home/Desktop ]; then
        walk "$entry/" "" documents
      elif [ "$2" = 1 ]; then
        printf 'deeper\t%s\n' "$entry"
      else
        walk "$entry/" "${2:+$(($2 - 1))}" "${3#home}"
      fi
    elif [ -n "$3" ] && [ -f "$entry" ]; then
      printf 'file\t%s\n' "$entry"
    fi
  done
}

disk() {
  for file in .env*; do [ -f "$file" ] && printf 'file\t%s\n' "$file"; done
  walk "" "$depth" home
}

timed() {
  left=$((deadline - $(date +%s)))
  [ "$left" -gt 0 ] || return 1
  sleep "$left" >/dev/null 2>&1 &
  timer=$!
  (
    "$@"
    kill "$timer" 2>/dev/null
  ) >"$raw" &
  job=$!
  if wait "$timer" 2>/dev/null; then
    kill "$job" 2>/dev/null
    wait "$job" 2>/dev/null
    return 1
  fi
  wait "$job" 2>/dev/null
  return 0
}

sort_found() {
  awk -v list="$1" -v depth="$depth" '
    BEGIN {
      FS = OFS = "\t"
      split("md txt pdf docx pages pptx xlsx csv", types, " ")
      for (i in types) document[types[i]] = 1
      split("api_key apikey accesskey privatekey password passwd credential _secret_ _secrets_ _token_ _tokens_", words, " ")
    }
    function name(path,   parts, n) {
      n = split(path, parts, "/")
      return parts[n]
    }
    function parent(path,   n) {
      n = length(path) - length(name(path)) - 1
      return n > 0 ? substr(path, 1, n) : ""
    }
    function home(path) {
      return path == "" ? "~" : "~/" path
    }
    function suffix(file,   parts, n) {
      n = split(tolower(file), parts, ".")
      return n > 1 ? parts[n] : ""
    }
    function ends(text, tail) {
      return substr(text, length(text) - length(tail) + 1) == tail
    }
    function holds_key(file,   lower, tail, i) {
      lower = tolower(file)
      if (suffix(file) == "example" || suffix(file) == "sample" || suffix(file) == "template") return 0
      if (index(lower, ".env") == 1 || index(lower, ".env.") || suffix(file) == "env") return 1
      tail = suffix(file) == "" ? "_" : "_" suffix(file) "_"
      lower = "_" lower "_"
      gsub(/[-. ]/, "_", lower)
      if (ends(lower, "_key" tail) || ends(lower, "_keys" tail)) return 1
      for (i in words) if (index(lower, words[i])) return 1
      return 0
    }
    $1 == "repo" {
      repos[++r] = $2
      detail[$2] = home($2) ($3 == "" ? "" : " ·" $3)
    }
    $1 == "deeper" {
      split($2, parts, "/")
      if (!(parts[1] in deeper)) tops[++t] = parts[1]
      deeper[parts[1]]++
    }
    $1 == "file" {
      file = name($2)
      if (holds_key(file)) {
        if (list) print $2 ": left out, named like a key or password" > "/dev/stderr"
        else keys[++k] = $2
        next
      }
      if (!(suffix(file) in document)) next
      if (list) {
        print $2
        next
      }
      n = split($2, parts, "/")
      if (n < 2) next
      entry = parts[1] "/" parts[2]
      if (!(entry in documents)) entries[++e] = entry
      documents[entry]++
      nested[entry] = n > 2
    }
    END {
      if (list) exit
      for (i = 1; i <= r; i++) print "repos", repos[i], name(repos[i]), detail[repos[i]]
      for (i = 1; i <= k; i++) print "env", keys[i], name(keys[i]), home(parent(keys[i]))
      for (i = 1; i <= e; i++) {
        entry = entries[i]
        if (nested[entry]) print "files", entry, name(entry), home(entry) " · " documents[entry] (documents[entry] == 1 ? " document" : " documents")
        else print "files", entry, name(entry), home(parent(entry))
      }
      for (i = 1; i <= t; i++) folders = folders (i > 1 ? ", " : "") home(tops[i]) " (" deeper[tops[i]] ")"
      if (t) print "repos: looked " depth " folders deep; folders further down were not checked, under " folders > "/dev/stderr"
    }
  ' "$raw"
}

if [ "$1" = documents ]; then
  if [ -d "$2" ]; then
    timed walk "$2/" "" documents || echo "$2: stopped after ${limit} seconds, so this list is partial" >&2
  else
    printf 'file\t%s\n' "$2" >"$raw"
  fi
  sort_found 1
  exit 0
fi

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

for folder in Documents Desktop; do
  [ -d "$folder" ] && ls "$folder" >/dev/null
done
timed disk || echo "repos, keys and files: stopped after ${limit} seconds, so these lists are partial" >&2
sort_found ""

for shell in zsh bash fish; do
  case $shell in fish) history=.local/share/fish/fish_history ;; *) history=.${shell}_history ;; esac
  [ -s "$history" ] && row shell "$history" "$shell history" "~/$history"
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
