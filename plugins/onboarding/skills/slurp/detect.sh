#!/bin/sh
cd "$HOME" || exit 1
limit=30
once=2147483648
deadline=$(($(date +%s) + limit))
tab=$(printf '\t')
work=$(mktemp -d "${TMPDIR:-/tmp}/slurp.XXXXXX") || exit 1
trap 'rm -rf "$work"' EXIT
: >"$work/queue"
: >"$work/found"
companies=""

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

known='
  BEGIN {
    n = split("Stripe=STRIPE|OpenAI=OPENAI|Anthropic=ANTHROPIC,CLAUDE|AWS=AWS,S3,SES,SQS,DYNAMODB,COGNITO" \
      "|Google Cloud=GCP,GCLOUD,GOOGLE,VERTEX,GCS,BIGQUERY|Gemini=GEMINI|Azure=AZURE|Sentry=SENTRY|PostHog=POSTHOG" \
      "|Twilio=TWILIO|SendGrid=SENDGRID|Resend=RESEND|Postmark=POSTMARK|Mailgun=MAILGUN|Mailchimp=MAILCHIMP|Loops=LOOPS" \
      "|Supabase=SUPABASE|Firebase=FIREBASE|Clerk=CLERK|Auth0=AUTH0|WorkOS=WORKOS|Stytch=STYTCH" \
      "|Slack=SLACK|GitHub=GITHUB,GH|GitLab=GITLAB|Bitbucket=BITBUCKET|Linear=LINEAR|Notion=NOTION" \
      "|Cloudflare=CLOUDFLARE,CF,R2|Vercel=VERCEL|Netlify=NETLIFY|Fly.io=FLY|Heroku=HEROKU|Render=RENDER|Railway=RAILWAY" \
      "|DigitalOcean=DIGITALOCEAN|Datadog=DATADOG,DD|Segment=SEGMENT|Mixpanel=MIXPANEL|Amplitude=AMPLITUDE" \
      "|Intercom=INTERCOM|HubSpot=HUBSPOT|Salesforce=SALESFORCE,SFDC|Zendesk=ZENDESK|Shopify=SHOPIFY" \
      "|Plaid=PLAID|Square=SQUARE|PayPal=PAYPAL|Algolia=ALGOLIA|Pinecone=PINECONE|MongoDB=MONGODB,MONGO" \
      "|Redis=REDIS|Upstash=UPSTASH|Postgres=POSTGRES,POSTGRESQL,PG,PGHOST,PGUSER,PGPASSWORD,PGDATABASE|Neon=NEON" \
      "|Snowflake=SNOWFLAKE|ElevenLabs=ELEVENLABS,ELEVEN|Deepgram=DEEPGRAM|AssemblyAI=ASSEMBLYAI|Cartesia=CARTESIA" \
      "|Replicate=REPLICATE|Hugging Face=HUGGINGFACE,HF|Groq=GROQ|Mistral=MISTRAL|Cohere=COHERE|Together AI=TOGETHER" \
      "|Perplexity=PERPLEXITY|OpenRouter=OPENROUTER|LangSmith=LANGSMITH,LANGCHAIN|Langfuse=LANGFUSE|Modal=MODAL|E2B=E2B" \
      "|Browserbase=BROWSERBASE|Exa=EXA|Tavily=TAVILY|Firecrawl=FIRECRAWL|LiveKit=LIVEKIT|Mapbox=MAPBOX" \
      "|Cloudinary=CLOUDINARY|Sanity=SANITY|Contentful=CONTENTFUL|Inngest=INNGEST|LaunchDarkly=LAUNCHDARKLY" \
      "|Airtable=AIRTABLE|Figma=FIGMA|Jira=JIRA,ATLASSIAN,CONFLUENCE|Asana=ASANA|Dropbox=DROPBOX|Zoom=ZOOM" \
      "|Discord=DISCORD|Telegram=TELEGRAM", entries, "|")
    for (i = 1; i <= n; i++) {
      at = index(entries[i], "=")
      m = split(substr(entries[i], at + 1), heads, ",")
      for (j = 1; j <= m; j++) service[heads[j]] = substr(entries[i], 1, at - 1)
    }
    split("NEXT_PUBLIC_ EXPO_PUBLIC_ REACT_APP_ VITE_ PUBLIC_", frames, " ")
  }
'

agents=".claude/CLAUDE.md${tab}Claude Code memory${tab}-
.claude/projects/memory${tab}Claude Code auto memory${tab}notes
.claude/commands${tab}Claude Code commands${tab}commands
.claude/agents${tab}Claude Code subagents${tab}subagents
.claude/projects${tab}Claude Code past sessions${tab}sessions${tab}heavy
.codex/AGENTS.md${tab}Codex memory${tab}-
.codex/prompts${tab}Codex prompts${tab}prompts
.codex/sessions${tab}Codex past sessions${tab}sessions${tab}heavy
.cursor/rules${tab}Cursor rules${tab}rules
Library/Application Support/Cursor/User/workspaceStorage${tab}Cursor past chats${tab}workspaces${tab}heavy"

behind() {
  case $1 in
    .claude/CLAUDE.md | .codex/AGENTS.md)
      [ ! -f "$1" ] || echo "$1"
      return 0
      ;;
    .claude/projects/memory) set -- .claude/projects -mindepth 3 -maxdepth 3 -path '*/memory/*.md' ;;
    .claude/projects) set -- "$1" -mindepth 2 -maxdepth 2 -name '*.jsonl' ;;
    .codex/sessions) set -- "$1" -name '*.jsonl' ;;
    .cursor/rules) set -- "$1" -name '*.md*' ;;
    */workspaceStorage) set -- "$1" -mindepth 2 -maxdepth 2 -name state.vscdb ;;
    *) set -- "$1" -name '*.md' ;;
  esac
  [ ! -e "$1" ] || find "$@"
}

row() {
  printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4"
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
    END { printf "%d %.0f\n", files, bytes }
  '
}

weight() {
  awk -v bytes="$1" 'BEGIN {
    if (bytes >= 1073741824) printf "%.1f GB\n", bytes / 1073741824
    else if (bytes >= 1048576) printf "%d MB\n", bytes / 1048576
    else print "under 1 MB"
  }'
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

checksum() {
  size=$(wc -c <"$1" | tr -d ' ')
  [ -n "$size" ] || return 0
  sums=""
  part=0
  while [ "$part" = 0 ] || [ $((part * 67108864)) -lt "$size" ]; do
    sum=$(dd if="$1" bs=1048576 skip=$((part * 64)) count=64 2>/dev/null | openssl dgst -sha256 -binary | base64)
    sums="$sums${sums:+,}$sum"
    part=$((part + 1))
  done
  printf '%s\t%s\t%s\n' "$1" "$size" "$sums"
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
  checksum "$out"
}

archive() {
  out="${TMPDIR:-/tmp}/slurp-from-this-mac.tar"
  stage=$work/stage/from-this-mac
  rm -rf "$work/stage" "$out" && mkdir -p "$stage"
  : >"$work/list"
  : >"$work/counts"
  taken=$tab
  for id in "$@"; do
    case $taken in *"$tab$id$tab"*) continue ;; esac
    taken=$taken$id$tab
    label=$(printf '%s\n' "$agents" | awk -F "$tab" -v id="$id" '$1 == id { print $2 }')
    [ -n "$label" ] || { echo "$id: not an agents row" >&2 && continue; }
    behind "$id" | keep "$id" "" key >"$work/part"
    cat "$work/part" >>"$work/list"
    n=$(wc -l <"$work/part" | tr -d ' ')
    printf -- '- %s (~/%s): %s file%s\n' "$label" "$id" "$n" "$([ "$n" = 1 ] || echo s)" >>"$work/counts"
  done
  [ -s "$work/list" ] || return 0
  set -- $(measure "$work/list")
  [ "$2" -le "$once" ] || { echo "$(weight "$2") in these rows, more than one desktop call can copy: archive fewer rows at a time" >&2 && return 1; }
  for top in $(cut -d / -f 2 "$work/list" | sort -u); do ln -s "$(pwd -P)/$top" "$stage/$top"; done
  {
    echo "# From this Mac"
    echo
    echo "Copied from $(hostname) on $(date '+%Y-%m-%d %H:%M %Z')."
    echo
    echo "Everything in this folder was written by other tools on that Mac (Claude Code, Codex, Cursor). None of it is QM memory, and none of the sessions in it happened in QM."
    echo
    cat "$work/counts"
  } >"$stage/README.md"
  awk 'BEGIN { print "from-this-mac/README.md" } { print "from-this-mac/" substr($0, 3) }' "$work/list" >"$work/names"
  COPYFILE_DISABLE=1
  export COPYFILE_DISABLE
  (cd "$work/stage" && tar -chf "$out" --no-recursion -T "$work/names") || { echo "could not write $out" >&2 && return 1; }
  printf 'archive\t'
  checksum "$out"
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
          if (index(want, "\t" id "\t")) print id, name, where[name] "/SKILL.md"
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

sized() {
  late=0
  while IFS= read -r file; do
    if [ "$(date +%s)" -ge "$deadline" ]; then
      late=$((late + 1))
      printf '%s\n' "$file"
      continue
    fi
    checksum "$file"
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

tools() {
  set --
  for file in .zsh_history .bash_history .local/share/fish/fish_history; do [ -s "$file" ] && set -- "$@" "$file"; done
  [ $# -gt 0 ] || return 0
  LC_ALL=C awk '
    BEGIN {
      split("cd ls ll la l pwd clear exit logout echo printf cat less more export source . history which type man alias unalias set unset" \
        " pushd popd dirs exec eval reset jobs fg bg true false read wait sleep kill time z j mkdir rm cp mv touch ln chmod", list, " ")
      for (i in list) builtin[list[i]] = 1
    }
    FNR == 1 { fish = index(FILENAME, "fish_history"); more = 0 }
    {
      line = $0
      if (more) {
        more = substr(line, length(line)) == "\\"
        next
      }
      more = !fish && substr(line, length(line)) == "\\"
      if (fish) {
        if (index(line, "- cmd: ") != 1) next
        line = substr(line, 8)
      } else if (substr(line, 1, 2) == ": " && index(line, ";")) line = substr(line, index(line, ";") + 1)
      else if (substr(line, 1, 1) == "#") next
      n = split(line, words, " ")
      for (i = 1; i <= n && (words[i] == "sudo" || index(words[i], "=") > 1); i++) continue
      word = words[i]
      if (word == "" || (word in builtin)) next
      for (j = 1; j <= length(word); j++)
        if (!index("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._+-", substr(word, j, 1))) next
      if (!(word in runs)) names[++t] = word
      runs[word]++
    }
    END {
      for (k = 1; k <= 20; k++) {
        best = 0
        for (i = 1; i <= t; i++) if (!(names[i] in shown) && runs[names[i]] > (best ? runs[names[best]] : 1)) best = i
        if (!best) break
        shown[names[best]] = 1
        print names[best] "\t" runs[names[best]]
      }
      for (i = 1; i <= t; i++) if (!(names[i] in shown) && runs[names[i]] > 1) rest++
      if (rest) print "tools: the 20 most run are listed; " rest " more ran more than once" > "/dev/stderr"
    }
  ' "$@"
}

installed() {
  label=$1
  shift
  for path in "$@"; do
    case $path in /* | Library/*) ;; *) path=/Applications/$path.app ;; esac
    [ -e "$path" ] && printf '%s\t%s\t%s app is installed\n' "$label" "$label" "$label" && return
  done
}

signed() {
  [ -e "$3" ] || [ -e "$4" ] && printf '%s\t%s\t%s is signed in\n' "$1" "$1" "$2"
}

apps() {
  installed Slack Slack "Library/Application Support/Slack"
  installed Linear Linear "Library/Application Support/Linear"
  installed Notion Notion "Library/Application Support/Notion"
  installed Zoom zoom.us
  installed Figma Figma
  installed Dropbox Dropbox Library/CloudStorage/Dropbox
  installed "Microsoft Outlook" "Microsoft Outlook"
  installed "Microsoft Teams" "Microsoft Teams" "Microsoft Teams (work or school)"
  installed Asana Asana
  installed Discord Discord
  installed ClickUp ClickUp
  installed Airtable Airtable
  installed Telegram Telegram
  signed GitHub "GitHub CLI" .config/gh/hosts.yml
  signed GitLab "GitLab CLI" .config/glab-cli/config.yml "Library/Application Support/glab-cli/config.yml"
  signed Vercel "Vercel CLI" "Library/Application Support/com.vercel.cli/auth.json" .local/share/com.vercel.cli/auth.json
  signed Fly.io flyctl .fly/config.yml
  signed Stripe "Stripe CLI" .config/stripe/config.toml
  signed Sentry sentry-cli .sentryclirc
  signed "Google Cloud" gcloud .config/gcloud/credentials.db
  for drive in Library/CloudStorage/GoogleDrive-*; do
    [ -d "$drive" ] && printf 'Google %s\tGoogle\tGoogle Drive syncs %s\n' "${drive#*GoogleDrive-}" "${drive#*GoogleDrive-}"
  done
}

look() {
  list=$1
  timed "$work/found" search || echo "stopped after $limit seconds to fit one desktop call, nearest folders first, so the lists are partial" >&2
  [ -e "$work/next" ] || : >"$work/next"
  awk -v list="$list" -v base="$(pwd -P)" -v work="$work" -v companies="$companies" "$keyrules$known"'
    BEGIN {
      FS = OFS = "\t"
      split("md txt pdf docx pages pptx xlsx csv", types, " ")
      for (i in types) document[types[i]] = 1
      n = split(companies, given, "\t")
      for (i = 1; i <= n; i++) if (length(squash(given[i])) >= 3) company[++c] = squash(given[i])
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
    function squash(text,   i, ch, out) {
      text = tolower(text)
      for (i = 1; i <= length(text); i++) if (index("abcdefghijklmnopqrstuvwxyz0123456789", ch = substr(text, i, 1))) out = out ch
      return out
    }
    function tied(text,   i) {
      text = squash(text)
      for (i = 1; i <= c; i++) if (index(text, company[i])) return 1
      return 0
    }
    function only(text, chars,   i) {
      for (i = 1; i <= length(text); i++) if (!index(chars, substr(text, i, 1))) return 0
      return 1
    }
    function prose(line,   ch, at) {
      ch = substr(line, 1, 1)
      if (line == "" || index("#<|", ch) || only(line, "=-*_ ")) return ""
      if ((ch == "[" || ch == "!") && ends(line, ")")) return ""
      while (index(">-*+", substr(line, 1, 1)) && substr(line, 2, 1) == " ") line = trim(substr(line, 3))
      gsub("\t", " ", line)
      while ((at = index(line, "**"))) line = substr(line, 1, at - 1) substr(line, at + 2)
      return line
    }
    function purpose(repo,   files, i, line, text, fence, got, file, cut) {
      split("README.md readme.md README", files, " ")
      for (i = 1; i <= 3 && !got; i++) {
        file = repo "/" files[i]
        fence = 0
        while ((getline line <file) > 0) {
          got = 1
          line = trim(line)
          if (text != "") {
            if (line != "" && only(line, "=-")) text = ""
            else break
          }
          if (index(line, "```") == 1 || index(line, "~~~") == 1) fence = !fence
          else if (!fence) text = prose(line)
        }
        close(file)
      }
      if (length(text) <= 100) return text
      cut = substr(text, 1, 100)
      while (cut != "" && substr(cut, length(cut)) != " ") cut = substr(cut, 1, length(cut) - 1)
      return (cut == "" ? substr(text, 1, 100) : trim(cut)) "…"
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
    function uses(word, project,   i, at, s) {
      word = toupper(word)
      for (i = 1; i in frames; i++) if (index(word, frames[i]) == 1) {
        word = substr(word, length(frames[i]) + 1)
        break
      }
      at = index(word, "_")
      if (!((at ? substr(word, 1, at - 1) : word) in service)) {
        if (!(word in missed)) misses++
        missed[word] = 1
        return
      }
      s = service[at ? substr(word, 1, at - 1) : word]
      if (!(s in prefix)) {
        services[++v] = s
        prefix[s] = at ? substr(word, 1, at - 1) "_…" : word
      }
      if ((s, project) in seen) return
      seen[s, project] = 1
      if (++places[s] <= 3) where[s] = where[s] (places[s] > 1 ? ", " : "") project
    }
    function names(file, project,   line, at, word, opener, inside, quote) {
      while ((getline line <file) > 0) {
        if (inside) {
          if (index(line, quote)) inside = 0
          continue
        }
        line = trim(line)
        if (index(line, "export ") == 1) line = trim(substr(line, 8))
        at = index(line, "=")
        if (at < 2) continue
        word = trim(substr(line, 1, at - 1))
        opener = substr(line, at + 1, 1)
        if ((opener == "\"" || opener == "\047") && !index(substr(line, at + 2), opener)) {
          inside = 1
          quote = opener
        }
        if (only(word, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_") && !index("0123456789", substr(word, 1, 1))) uses(word, project)
      }
      close(file)
    }
    function snake(file,   i, ch, out) {
      for (i = 1; i <= length(file) - length(suffix(file)) - (suffix(file) != ""); i++)
        out = out (index("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", ch = substr(file, i, 1)) ? ch : "_")
      return out
    }
    function app(id, label, reason) {
      if (id in listed) return
      listed[id] = 1
      print "apps", id, label, reason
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
      envs[++f] = $3
      holder[f] = $2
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
        if (!($2 in printed)) print $2
        printed[$2] = 1
        next
      }
      n = split($2, parts, "/")
      if (n < 2) next
      entry = parts[1] "/" parts[2]
      if (!(entry in documents)) entries[++e] = entry
      documents[entry]++
      nested[entry] = n > 2
      match_ = parts[1]
      for (i = 2; i <= n; i++) {
        match_ = match_ "/" parts[i]
        if (!tied(parts[i])) continue
        if (!(match_ in picked)) chosen[++p] = match_
        picked[match_]++
        folder[match_] = i < n
        break
      }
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
      for (i = 1; i <= g; i++) {
        id = first[same[i]]
        text = purpose(id)
        print "repos", id, name(id), (text == "" ? "" : text " · ") detail[id] (copies[same[i]] > 1 ? " · " copies[same[i]] " checkouts" : "")
        if (substr(same[i], 1, 1) != "/") hosts[substr(same[i], 1, index(same[i] "/", "/") - 1)]++
      }
      while ((getline line <(work "/tools")) > 0) {
        split(line, tool, "\t")
        print "shell", "tool:" tool[1], tool[1], tool[2] " runs"
      }
      for (i = 1; i <= f; i++) names(envs[i], name(holder[i] in group ? first[group[holder[i]]] : holder[i]))
      for (i = 1; i <= k; i++) {
        if (env_named(name(keys[i]))) names(keys[i], name(keys[i]))
        else uses(snake(name(keys[i])), name(keys[i]))
      }
      if (r || k) print "env files: looked at each repo root and two folders below it; " some(misses + 0, "variable name") " matched no known service" > "/dev/stderr"
      for (i = 1; i <= v; i++) {
        s = services[i]
        print "env", "service:" squash(s), s, prefix[s] " in " where[s] (places[s] > 3 ? " +" places[s] - 3 " more" : "")
      }
      for (i = 1; i <= p; i++) {
        id = chosen[i]
        print "files", id, name(id), (folder[id] ? home(id) " · " some(picked[id], "document") : home(parent(id)))
      }
      for (i = 1; i <= e; i++) {
        entry = entries[i]
        if (entry in picked) continue
        print "files", entry, name(entry), (nested[entry] ? home(entry) " · " some(documents[entry], "document") : home(parent(entry))), "off"
      }
      while ((getline line <(work "/apps")) > 0) {
        split(line, found, "\t")
        app(found[1], found[2], found[3])
      }
      split("github.com=GitHub gitlab.com=GitLab bitbucket.org=Bitbucket", forges, " ")
      for (i = 1; i in forges; i++) {
        at = index(forges[i], "=")
        h = substr(forges[i], 1, at - 1)
        if (hosts[h]) app(substr(forges[i], at + 1), substr(forges[i], at + 1), (hosts[h] == 1 ? "1 project has a " : hosts[h] " projects have a ") h " remote")
      }
      for (i = 1; i <= v; i++) app(services[i], services[i], "your projects use it (" prefix[services[i]] ")")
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
    look documents | sized
    exit 0
    ;;
  skills)
    shift
    census "$(printf '\t%s' "$@")$tab" | cut -f 2-
    exit 0
    ;;
  pack | bundle)
    mode=$1
    shift
    census "$(printf '\t%s' "$@")$tab" >"$work/census"
    for id in "$@"; do
      case $id in pack:?*) ;; *) echo "$id: not a pack row" >&2 && continue ;; esac
      awk -F "$tab" -v id="$id" '$1 == id { print $2 FS $3 }' "$work/census" >"$work/members"
      [ -s "$work/members" ] || { echo "$id: no skills in this pack" >&2 && continue; }
      root=$(checkout)
      listing "$id" "$root" || continue
      [ "$mode" = pack ] && [ -n "$root" ] && pushed "$root" "$id" && continue
      bundle "$id" "$root"
    done
    exit 0
    ;;
  archive)
    shift
    archive "$@"
    exit 0
    ;;
  for)
    shift
    companies=$(printf '%s\t' "$@")
    ;;
esac

printf '%s\n' "$agents" | while IFS="$tab" read -r id label unit heavy; do
  behind "$id" >"$work/behind"
  n=$(wc -l <"$work/behind" | tr -d ' ')
  [ "$n" -gt 0 ] || continue
  [ "$n" = 1 ] && unit=${unit%s}
  if [ "$unit" = - ]; then
    row agents "$id" "$label" "~/$id"
  elif [ -n "$heavy" ]; then
    set -- $(measure "$work/behind")
    if [ "$2" -gt "$once" ]; then
      echo "$label: $(weight "$2"), more than one desktop call can copy, so it is not offered" >&2
    else
      printf 'agents\t%s\t%s\t%s · %s\toff\n' "$id" "$label" "$n $unit" "$(weight "$2")"
    fi
  else
    row agents "$id" "$label" "$n $unit"
  fi
done
census ""

for folder in Documents Desktop; do
  [ -d "$folder" ] && ls "$folder" >/dev/null
done
for file in .env*; do [ -f "$file" ] && printf 'file\t%s\n' "$file"; done >>"$work/found"
printf 'home\t\n' >"$work/queue"
tools >"$work/tools"
apps >"$work/apps"
look ""
exit 0
