#!/bin/sh
name=${0##*/}
here=${0%/*}
case "$name" in
  gate) root=$here ;;
  *) root=${here%/*} ;;
esac
reviewed=$root/reviewed

null_oid() {
  case "$1" in
    *[!0]*) return 1 ;;
  esac
}

record() {
  mkdir -p "$reviewed" && : >"$reviewed/$1" && printf 'auto-pilot: recorded review of %s\n' "$2"
}

refuse() {
  printf 'auto-pilot: %s has no recorded review. Read the auto-pilot skill and run its review before this leaves the sandbox.\n' "$1" >&2
  exit 1
}

if [ "$name" = gate ]; then
  case "${1-}:${2-}" in
    record-commit:)
      sha=$(git rev-parse --verify HEAD) || exit 1
      seen=$(git rev-parse --git-common-dir)/auto-pilot-seen
      [ -e "$seen" ] || {
        : >"$seen"
        printf 'auto-pilot: not recorded. The first record in a checkout is refused once. Record only after both: a fresh reviewer subagent, not you, read this change and returned accept (review.md step 2); and, if this repository has no guardrails of its own, a background subagent is generating them (guardrails.md). Do whichever did not happen, then run record-commit again.\n' >&2
        exit 1
      }
      record "$sha" "commit $sha"
      ;;
    record:* | check:*)
      case "$2" in
        "" | *[!0-9a-f]*)
          printf 'auto-pilot: "%s" is not a content id\n' "$2" >&2
          exit 2
          ;;
      esac
      [ "$1" = check ] && exec test -e "$reviewed/$2"
      record "$2" "content $2"
      ;;
    *)
      printf 'usage: gate record-commit | record <content id> | check <content id>\n' >&2
      exit 2
      ;;
  esac
  exit
fi

pushed=
replay() {
  [ -z "$pushed" ] || printf '%s\n' "$pushed"
}

case "$name" in
  post-checkout)
    null_oid "$1" && printf 'auto-pilot: new checkout. Read the auto-pilot skill before changing code here; a push needs its review.\n' >&2
    ;;
  pre-push)
    pushed=$(cat)
    replay | while read -r _ref sha _rest; do
      [ -n "$sha" ] || continue
      null_oid "$sha" && continue
      [ -e "$reviewed/$sha" ] && continue
      unpushed=$(git rev-list --max-count=1 "$sha" --not --remotes="$1") || exit 1
      [ -z "$unpushed" ] || refuse "commit $sha"
    done || exit 1
    ;;
esac

own=$(GIT_CONFIG_COUNT=0 git rev-parse --git-path "hooks/$name" 2>/dev/null)
if [ -n "$own" ] && [ -x "$own" ] && [ ! "$own" -ef "$0" ]; then
  set -- "$own" "$@"
else
  case "$name" in
    pre-push | post-checkout | post-commit | post-merge) ;;
    *) exit 0 ;;
  esac
  [ -d "$(git rev-parse --git-path lfs 2>/dev/null)" ] && command -v git-lfs >/dev/null 2>&1 || exit 0
  set -- git lfs "$name" "$@"
fi
if [ "$name" = pre-push ]; then
  replay | "$@"
else
  exec "$@"
fi
