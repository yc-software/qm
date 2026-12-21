#!/bin/sh
cd "$HOME" || exit 1
limit=30
deadline=$(($(date +%s) + limit))
tab=$(printf '\t')
work=$(mktemp -d "${TMPDIR:-/tmp}/slurp.XXXXXX") || exit 1
trap 'rm -rf "$work"' EXIT
: >"$work/queue"
: >"$work/found"

keyrules='
  BEGIN {
    split("api_key apikey accesskey privatekey password passwd credential _secret_ _secrets_ _token_ _tokens_", words, " ")
  }
  function suffix(file,   parts, n) {
    n = split(tolower(file), parts, ".")
    return n > 1 ? parts[n] : ""
  }
  function ends(text, tail) {
    return substr(text, length(text) - length(tail) + 1) == tail
  }
  function envish(lower,   i, c, word) {
    for (i = 1; i <= length(lower) + 1; i++) {
      c = substr(lower, i, 1)
      if (c != "" && index("abcdefghijklmnopqrstuvwxyz0123456789", c)) {
        word = word c
        continue
      }
      if (ends(word, "env") || (length(word) > 3 && index(word, "env") == 1 && index("0123456789", substr(word, 4, 1)))) return 1
      word = ""
    }
    return 0
  }
  function env_named(file,   lower) {
    lower = tolower(file)
    if (suffix(file) == "example" || suffix(file) == "sample" || suffix(file) == "template") return 0
    return index(lower, ".env") == 1 || index(lower, ".env.") || suffix(file) == "env" || envish(lower)
  }
  function holds_key(file,   lower, tail, i) {
    if (suffix(file) == "example" || suffix(file) == "sample" || suffix(file) == "template") return 0
    if (env_named(file)) return 1
    lower = tolower(file)
    tail = suffix(file) == "" ? "_" : "_" suffix(file) "_"
    lower = "_" lower "_"
    gsub(/[-. ]/, "_", lower)
    if (ends(lower, "_key" tail) || ends(lower, "_keys" tail)) return 1
    for (i in words) if (index(lower, words[i])) return 1
    return 0
  }
'

row() {
  printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4"
}

count() {
  if [ -e "$1" ]; then find "$@" | wc -l | tr -d ' '; else echo 0; fi
}

found() {
  [ "$2" -gt 0 ] && row agents "$1" "$3" "$2 $4"
}

built() {
  case "/${1%/}" in */node_modules | */vendor | */target | */venv | */__pycache__) return 0 ;; esac
  return 1
}

repo() {
  printf 'open\t%s\n' "$1"
  for file in "$1"/.env*; do [ -f "$file" ] && printf 'env\t%s\t%s\n' "$1" "$file"; done
  for inner in "$1"/*/; do
    built "$inner" && continue
    for file in "$inner".env* "$inner"*/.env*; do [ -f "$file" ] && printf 'env\t%s\t%s\n' "$1" "$file"; done
  done
  rules=""
  for file in CLAUDE.md AGENTS.md .cursorrules .cursor/rules; do [ -e "$1/$file" ] && rules="$rules $file"; done
  linked=0
  [ -f "$1/.git" ] && linked=1
  printf 'repo\t%s\t%s\t%s\n' "$1" "$rules" "$linked"
}

real() {
  file=$1/SKILL.md
  hops=0
  while [ -L "$file" ] && [ "$hops" -lt 20 ]; do
    link=$(readlink "$file") || break
    case $link in /*) file=$link ;; *) file=${file%/*}/$link ;; esac
    hops=$((hops + 1))
  done
  (cd -P "${file%/*}" 2>/dev/null && pwd -P)
}

pack() {
  for top in $tops; do
    case $1 in "$top"/*/*) rest=${1#"$top"/} && echo "${rest%%/*}" && return ;; "$top"/*) return ;; esac
  done
  dir=$1
  while [ "$dir" != "$base" ] && [ -n "$dir" ] && [ "$dir" != / ]; do
    [ -e "$dir/.git" ] && echo "${dir##*/}" && return
    dir=${dir%/*}
  done
  case $1 in "$base"/*) rest=${1#"$base"/} && rest=${rest%%/*} && echo "${rest#.}" ;; *) dir=${1%/*} && echo "${dir##*/}" ;; esac
}

checkout() {
  while IFS="$tab" read -r name file; do
    root=$(real "${file%/SKILL.md}")
    while [ -n "$root" ] && [ "$root" != / ] && [ ! -e "$root/.git" ]; do root=${root%/*}; done
    [ -e "$root/.git" ] && [ "$root" != "$base" ] || continue
    for top in $tops; do [ "${root%/*}" = "$top" ] && echo "$root" && return; done
    [ "$root" = "$(real "${file%/SKILL.md}")" ] && echo "$root" && return
  done <"$work/members"
}

pushed() {
  remote=$(git -C "$1" remote get-url origin 2>/dev/null)
  case $remote in
    https://*@*) remote="" ;;
    https://*) ;;
    ssh://git@*)
      remote=${remote#ssh://git@}
      host=${remote%%/*}
      remote=https://${host%:*}/${remote#*/}
      ;;
    git@*:*) remote=${remote#git@} && remote=https://${remote%%:*}/${remote#*:} ;;
    *) remote="" ;;
  esac
  [ -n "$remote" ] || { echo "$2: ${1##*/} has no https or ssh origin QM can read, so it is uploaded" >&2 && return 1; }
  head=$(git -C "$1" rev-parse HEAD 2>&1) || { echo "$2: git could not read ${1##*/}: $head" >&2 && return 1; }
  on=$(git -C "$1" branch -r --contains "$head" 2>&1) || { echo "$2: git could not check ${1##*/}: $on" >&2 && return 1; }
  [ -n "$on" ] || { echo "$2: ${1##*/} has commits not on its remote, so it is uploaded" >&2 && return 1; }
  printf 'pack\t%s\tgit\t%s\t%s\n' "$2" "$remote" "$head"
}

keep() {
  awk -v id="$1" -v under="$2" -v rule="$3" "$keyrules"'
    BEGIN { split(".git node_modules vendor target venv __pycache__", skip, " ") }
    {
      if (substr($0, 1, 2) != "./") $0 = "./" $0
      n = split($0, parts, "/")
      for (i = 2; i < n; i++) for (j in skip) if (parts[i] == skip[j]) next
      if (rule == "env" ? env_named(parts[n]) : holds_key(parts[n])) print id ": left out " under substr($0, 3) ", named like " (rule == "env" ? "an env file" : "a key or password") > "/dev/stderr"
      else print
    }
  '
}

measure() {
  tr '\n' '\0' <"$1" | xargs -0 wc -c 2>/dev/null | awk -v files="$(wc -l <"$1")" '
    $2 != "total" { bytes += $1 }
    END { print files + 0, bytes + 0 }
  '
}

listing() {
  : >"$work/sizes"
  if [ -n "$2" ]; then
    (cd "$2" && git -c core.quotePath=false ls-files >"$work/all") || { echo "$1: git could not list ${2##*/}" >&2 && return 1; }
    keep "$1" "" env <"$work/all" >"$work/list"
    (cd "$2" && measure "$work/list") >>"$work/sizes"
  else
    while IFS="$tab" read -r name file; do
      dir=$(real "${file%/SKILL.md}")
      (cd "$dir" && find . -type f >"$work/all") || { echo "$1: could not list $dir" >&2 && return 1; }
      keep "$1" "$name/" key <"$work/all" >"$work/list.$name"
      (cd "$dir" && measure "$work/list.$name") >>"$work/sizes"
    done <"$work/members"
  fi
  awk -v id="$1" '
    { files += $1; bytes += $2 }
    END {
      if (files <= 5000 && bytes <= 33554432) exit 0
      print id ": " files " files in " bytes " bytes, over the skill pack limit of 5000 files and 32 MiB" > "/dev/stderr"
      exit 1
    }
  ' "$work/sizes"
}

bundle() {
  out="${TMPDIR:-/tmp}/slurp-${1#pack:}.tar"
  COPYFILE_DISABLE=1
  export COPYFILE_DISABLE
  rm -rf "$work/stage" "$out" && mkdir "$work/stage"
  if [ -n "$2" ]; then
    (cd "$2" && tar -cf "$out" --no-recursion -T "$work/list") || { echo "$1: could not tar ${2##*/}" >&2 && return 1; }
  else
    while IFS="$tab" read -r name file; do
      dir=$(real "${file%/SKILL.md}")
      mkdir "$work/stage/$name"
      (cd "$dir" && tar -cf "$work/part.tar" --no-recursion -T "$work/list.$name") &&
        (cd "$work/stage/$name" && tar -xf "$work/part.tar") || { echo "$1: could not tar $dir" >&2 && return 1; }
    done <"$work/members"
    (cd "$work/stage" && tar -cf "$out" ./*) || { echo "$1: could not write $out" >&2 && return 1; }
  fi
  printf 'pack\t%s\tupload\t' "$1"
  printf '%s\n' "$out" | sized
}

census() {
  base=$(pwd -P)
  places="Claude_Code:.claude/skills Codex:.codex/skills Codex:.agents/skills Cursor:.cursor/skills"
  tops=""
  for place in $places; do
    top=$(cd -P "${place#*:}" 2>/dev/null && pwd -P) && tops="$tops $top"
  done
  for place in $places; do
    tool=$(echo "${place%%:*}" | tr _ ' ')
    for entry in "${place#*:}"/*/; do
      entry=${entry%/}
      [ -e "$entry/SKILL.md" ] || continue
      printf '%s\t%s\t%s\t%s\n' "${entry##*/}" "$(pack "$(real "$entry")")" "$tool" "$entry"
    done
  done | awk -v want="$1" '
    BEGIN { FS = OFS = "\t" }
    !($1 in where) { names[++n] = $1; where[$1] = $4; packed[$1] = $2 }
    !(($1, $3) in seen) {
      if ($1 in tools) also[$1] = also[$1] (also[$1] == "" ? "" : ", ") $3
      seen[$1, $3] = 1
      tools[$1] = tools[$1] (tools[$1] == "" ? "" : ", ") $3
    }
    END {
      for (i = 1; i <= n; i++) {
        name = names[i]
        if (packed[name] != "" || !index(name, "-")) continue
        prefix = substr(name, 1, index(name, "-") - 1)
        if (++share[prefix] == 5) shared[prefix] = 1
      }
      for (i = 1; i <= n; i++) {
        name = names[i]
        if (packed[name] == "" && index(name, "-") && (substr(name, 1, index(name, "-") - 1) in shared))
          packed[name] = substr(name, 1, index(name, "-") - 1)
        id = packed[name] == "" ? "skill:" name : "pack:" packed[name]
        if (want != "") {
          if (index(want, "\t" id "\t")) print name, where[name] "/SKILL.md"
          continue
        }
        if (packed[name] == "") {
          own[++o] = "skills" OFS id OFS name OFS "~/" where[name] (also[name] == "" ? "" : " · also " also[name])
          continue
        }
        p = packed[name]
        if (!(p in size)) packs[++k] = p
        size[p]++
        m = split(tools[name], list, ", ")
        for (j = 1; j <= m; j++) if (!((p, list[j]) in in_pack)) {
          in_pack[p, list[j]] = 1
          used[p] = used[p] (used[p] == "" ? "" : ", ") list[j]
        }
      }
      for (i = 1; i <= o; i++) print own[i]
      for (i = 1; i <= k; i++) print "skills", "pack:" packs[i], packs[i], size[packs[i]] " skills · " used[packs[i]]
    }
  '
}

search() {
  while [ -s "$work/queue" ]; do
    while IFS="$tab" read -r kind folder; do
      if [ -n "$folder" ] && ! { [ -r "$folder" ] && [ -x "$folder" ]; }; then
        echo "~/${folder%/}: could not be read" >&2
        continue
      fi
      for entry in "$folder"*; do
        [ -L "$entry" ] && continue
        if [ -d "$entry" ]; then
          built "$entry" && continue
          case "$kind/$entry" in
            home/Library | home/Applications | home/Downloads | home/Pictures | home/Music | home/Movies) continue ;;
          esac
          if [ -e "$entry/.git" ]; then
            repo "$entry"
          else
            case "$kind/$entry" in
              home/Documents | home/Desktop) printf 'documents\t%s/\n' "$entry" ;;
              home/*) printf 'repos\t%s/\n' "$entry" ;;
              *) printf '%s\t%s/\n' "$kind" "$entry" ;;
            esac >&3
          fi
        elif [ "$kind" != repos ] && [ -f "$entry" ]; then
          printf 'file\t%s\n' "$entry"
        fi
      done
    done <"$work/queue" 3>"$work/next"
    mv "$work/next" "$work/queue"
  done
}

resume() {
  for id in "$@"; do
    [ -e "$id/.git" ] && repo "$id"
  done
  search
}

names() {
  awk -v file="$1" '
    inside {
      if (index($0, quote)) inside = 0
      next
    }
    {
      line = $0
      sub(/^[ \t]*(export[ \t]+)?/, "", line)
      at = index(line, "=")
      if (!at) next
      name = substr(line, 1, at - 1)
      sub(/[ \t]+$/, "", name)
      first = substr(line, at + 1, 1)
      if ((first == "\"" || first == "\047") && !index(substr(line, at + 2), first)) {
        inside = 1
        quote = first
      }
      if (name ~ /^[A-Za-z_][A-Za-z0-9_]*$/) print file "\t" name
    }
  ' "$1"
}

sized() {
  late=0
  while IFS= read -r file; do
    if [ "$(date +%s)" -ge "$deadline" ]; then
      late=$((late + 1))
      printf '%s\n' "$file"
      continue
    fi
    size=$(wc -c <"$file" | tr -d ' ')
    [ -n "$size" ] || continue
    sums=""
    part=0
    while [ "$part" = 0 ] || [ $((part * 67108864)) -lt "$size" ]; do
      sum=$(dd if="$file" bs=1048576 skip=$((part * 64)) count=64 2>/dev/null | openssl dgst -sha256 -binary | base64)
      sums="$sums${sums:+,}$sum"
      part=$((part + 1))
    done
    printf '%s\t%s\t%s\n' "$file" "$size" "$sums"
  done
  [ "$late" = 0 ] || echo "stopped after $limit seconds to fit one desktop call: $late documents are listed without size and checksum, so pass them to documents again" >&2
}

timed() {
  out=$1
  shift
  left=$((deadline - $(date +%s)))
  [ "$left" -gt 0 ] || return 1
  sleep "$left" >/dev/null 2>&1 &
  timer=$!
  (
    "$@"
    kill "$timer" 2>/dev/null
  ) >>"$out" &
  job=$!
  if wait "$timer" 2>/dev/null; then
    kill "$job" 2>/dev/null
    wait "$job" 2>/dev/null
    return 1
  fi
  wait "$job" 2>/dev/null
  return 0
}

look() {
  list=$1
  shift
  timed "$work/found" "$@" || echo "stopped after $limit seconds to fit one desktop call, nearest folders first, so the lists are partial" >&2
  [ -e "$work/next" ] || : >"$work/next"
  awk -v list="$list" -v base="$(pwd -P)" "$keyrules"'
    BEGIN {
      FS = OFS = "\t"
      split("md txt pdf docx pages pptx xlsx csv", types, " ")
      for (i in types) document[types[i]] = 1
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
    function some(n, thing) {
      return n " " thing (n == 1 ? "" : "s")
    }
    function trim(text) {
      while (text != "" && index(" \t\r", substr(text, 1, 1))) text = substr(text, 2)
      while (text != "" && index(" \t\r", substr(text, length(text), 1))) text = substr(text, 1, length(text) - 1)
      return text
    }
    function origin(repo, linked,   line, main, at, inside, url, s, n, host, eq) {
      main = repo
      leads = !linked
      if (linked && (getline line <(repo "/.git")) > 0 && index(line, "gitdir:") == 1) {
        line = trim(substr(line, 8))
        if (substr(line, 1, 1) != "/") line = repo "/" line
        at = index(line, "/.git/worktrees/")
        if (at) main = substr(line, 1, at - 1)
      }
      close(repo "/.git")
      while ((getline line <(main "/.git/config")) > 0) {
        line = trim(line)
        eq = index(line, "=")
        if (substr(line, 1, 1) == "[") inside = line == "[remote \"origin\"]"
        else if (inside && url == "" && eq > 3 && trim(substr(line, 1, eq - 1)) == "url") {
          url = trim(substr(line, eq + 1))
          if ((at = index(url, "://"))) url = substr(url, at + 3)
          s = index(url, "/")
          n = split(s ? substr(url, 1, s - 1) : url, host, "@")
          url = host[n] (s ? substr(url, s) : "")
          at = index(url, ":")
          s = index(url, "/")
          if (at && (!s || at < s)) url = substr(url, 1, at - 1) "/" substr(url, at + 1)
          while (ends(url, "/")) url = substr(url, 1, length(url) - 1)
          if (ends(url, ".git")) url = substr(url, 1, length(url) - 4)
        }
      }
      close(main "/.git/config")
      if (url != "") return tolower(url)
      return substr(main, 1, 1) == "/" ? main : base "/" main
    }
    unreached {
      split($2, parts, "/")
      if (!(parts[1] in waiting)) tops[++t] = parts[1]
      waiting[parts[1]]++
      next
    }
    $1 == "open" {
      opened[++o] = $2
    }
    $1 == "repo" {
      repos[++r] = $2
      detail[$2] = home($2) ($3 == "" ? "" : " ·" $3)
      if (list) next
      key = origin($2, $4 + 0)
      if (!(key in first)) {
        same[++g] = key
        first[key] = $2
        lead[key] = leads
      } else if (leads > lead[key] || (leads == lead[key] && length($2) < length(first[key]))) {
        first[key] = $2
        lead[key] = leads
      }
      copies[key]++
      group[$2] = key
    }
    $1 == "env" && holds_key(name($3)) {
      if (list == "envs") print $3
      else envs[$2]++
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
      for (i = 1; i <= o; i++)
        if (!(opened[i] in detail)) {
          tops[++t] = opened[i]
          waiting[opened[i]] = 1
        }
      for (i = 1; i <= t; i++) folders = folders (i > 1 ? ", " : "") home(tops[i]) " (" some(waiting[tops[i]], "folder") ")"
      if (t) print "not reached: " folders > "/dev/stderr"
      if (list) exit
      if (r) print "env files: looked at each repo root and two folders below it" > "/dev/stderr"
      for (i = 1; i <= g; i++) {
        id = first[same[i]]
        print "repos", id, name(id), detail[id] (copies[same[i]] > 1 ? " · " copies[same[i]] " checkouts" : "")
      }
      for (i = 1; i <= k; i++) print "env", keys[i], name(keys[i]), home(parent(keys[i]))
      for (i = 1; i <= r; i++) {
        key = group[repos[i]]
        if (!(repos[i] in envs)) continue
        holders[key]++
        if (!(key in sample) || repos[i] == first[key]) sample[key] = repos[i]
      }
      for (i = 1; i <= g; i++) {
        if (!((key = same[i]) in sample)) continue
        id = sample[key]
        print "env", id "/.env", name(id) " env files", home(id) " · " some(envs[id], "file") (holders[key] > 1 ? " · " holders[key] " checkouts have them" : "")
      }
      for (i = 1; i <= e; i++) {
        entry = entries[i]
        if (nested[entry]) print "files", entry, name(entry), home(entry) " · " some(documents[entry], "document")
        else print "files", entry, name(entry), home(parent(entry))
      }
    }
  ' "$work/found" unreached=1 "$work/queue" "$work/next"
}

case $1 in
  documents)
    shift
    for id in "$@"; do
      case "$id" in
        Documents/* | Desktop/*) ;;
        *)
          echo "$id: not a Files row" >&2
          continue
          ;;
      esac
      if [ -e "$id/.git" ]; then
        echo "$id: not a Files row" >&2
      elif [ -d "$id" ]; then
        printf 'documents\t%s/\n' "$id" >>"$work/queue"
      else
        printf 'file\t%s\n' "$id" >>"$work/found"
      fi
    done
    look documents search | sized
    exit 0
    ;;
  skills)
    shift
    census "$(printf '\t%s' "$@")$tab"
    exit 0
    ;;
  pack | bundle)
    mode=$1
    shift
    for id in "$@"; do
      case $id in pack:?*) ;; *) echo "$id: not a pack row" >&2 && continue ;; esac
      census "$tab$id$tab" >"$work/members"
      [ -s "$work/members" ] || { echo "$id: no skills in this pack" >&2 && continue; }
      root=$(checkout)
      listing "$id" "$root" || continue
      [ "$mode" = pack ] && [ -n "$root" ] && pushed "$root" "$id" && continue
      bundle "$id" "$root"
    done
    exit 0
    ;;
  envs)
    shift
    for id in "$@"; do
      shift
      if [ "$id" != "${id%/.env}" ] && [ -e "${id%/.env}/.git" ]; then
        set -- "$@" "${id%/.env}"
      else
        case "${id##*/}" in
          .env* | *.env | *.env.*) [ -f "$id" ] && names "$id" ;;
          *) echo "$id: not an env file" >&2 ;;
        esac
      fi
    done
    look envs resume "$@" | while IFS= read -r file; do names "$file"; done
    exit 0
    ;;
  from)
    shift
    for id in "$@"; do
      [ -e "$id/.git" ] && continue
      case "$id" in
        Documents | Documents/* | Desktop | Desktop/*) printf 'documents\t%s/\n' "$id" ;;
        *) printf 'repos\t%s/\n' "$id" ;;
      esac
    done >"$work/queue"
    look "" resume "$@"
    exit 0
    ;;
esac

[ -f .claude/CLAUDE.md ] && row agents .claude/CLAUDE.md "Claude Code memory" "~/.claude/CLAUDE.md"
found .claude/projects/memory "$(count .claude/projects -mindepth 3 -maxdepth 3 -path '*/memory/*.md')" "Claude Code auto memory" "notes"
found .claude/commands "$(count .claude/commands -name '*.md')" "Claude Code commands" "commands"
found .claude/agents "$(count .claude/agents -name '*.md')" "Claude Code subagents" "subagents"
found .claude/projects "$(count .claude/projects -mindepth 2 -maxdepth 2 -name '*.jsonl')" "Claude Code past sessions" "sessions"
[ -f .codex/AGENTS.md ] && row agents .codex/AGENTS.md "Codex memory" "~/.codex/AGENTS.md"
found .codex/prompts "$(count .codex/prompts -name '*.md')" "Codex prompts" "prompts"
found .codex/sessions "$(count .codex/sessions -name '*.jsonl')" "Codex past sessions" "sessions"
found .cursor/rules "$(count .cursor/rules -name '*.md*')" "Cursor rules" "rules"
found "Library/Application Support/Cursor/User/workspaceStorage" "$(count "Library/Application Support/Cursor/User/workspaceStorage" -mindepth 2 -maxdepth 2 -name state.vscdb)" "Cursor past chats" "workspaces"
census ""

for folder in Documents Desktop; do
  [ -d "$folder" ] && ls "$folder" >/dev/null
done
for file in .env*; do [ -f "$file" ] && printf 'file\t%s\n' "$file"; done >>"$work/found"
printf 'home\t\n' >"$work/queue"
look "" search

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
