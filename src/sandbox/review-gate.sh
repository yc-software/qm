#!/bin/sh
name=${0##*/}

null_oid() {
  case "$1" in
    *[!0]*) return 1 ;;
  esac
}

refuse() {
  printf 'auto-pilot: %s\n' "$1" >&2
  exit 1
}

header() {
  printf '%s\n' "$1" | tr -d '\r' | while IFS=: read -r key value; do
    [ "$(printf '%s' "$key" | tr '[:upper:]' '[:lower:]')" = "$2" ] && printf '%s' "${value# }" && break
  done
}

covered() {
  from=$2
  case "$from" in
    whole-tree) return 0 ;;
    "") refuse "Core's review of commit $1 names no starting commit, so the push is held." ;;
  esac
  ahead=$(git rev-list --max-count=1 "$from" --not --remotes="$3" 2>/dev/null) || refuse "Core reviewed commit $1 from $from, which this computer does not have, so the push is held."
  [ -z "$ahead" ] || refuse "Core reviewed commit $1 only from $from, which $3 does not have yet, so earlier commits were never reviewed. Review again against the branch this change merges into."
}

reviewed() {
  if [ -z "${AGENT_API_URL-}" ] || [ -z "${AUTO_PILOT_REVIEW_TOKEN-}" ]; then
    status="no core address or review token on this computer"
  elif answer=$(curl -sS -o /dev/null -D - -w '%{http_code}' -H "x-agent-capability: $AUTO_PILOT_REVIEW_TOKEN" "$AGENT_API_URL/v1/auto-pilot/reviews/$1"); then
    status=$(printf '%s\n' "$answer" | tail -n 1)
  else
    status="no answer"
  fi
  case "$status" in
    200) covered "$1" "$(header "$answer" x-auto-pilot-from)" "$2" ;;
    404) refuse "commit $1 has no review recorded by core. Read the auto-pilot skill and run its review before this leaves the sandbox." ;;
    409) refuse "Core's review of commit $1 has findings that are neither fixed nor waived, so the push is held." ;;
    *) refuse "could not ask core whether commit $1 was reviewed ($status), so the push is held." ;;
  esac
}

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
      unpushed=$(git rev-list --max-count=1 "$sha" --not --remotes="$1") || exit 1
      [ -z "$unpushed" ] || reviewed "$sha" "$1"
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
