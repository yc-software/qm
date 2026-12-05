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

reviewed() {
  [ -n "${AGENT_API_URL-}" ] && [ -n "${AGENT_API_TOKEN-}" ] || refuse "this computer cannot ask QM about commit $1: it has no QM address or token for this conversation, as on another scope's computer. Push it from a computer of this conversation's own scope."
  status=$(curl -sS -o /dev/null -w '%{http_code}' -H "x-agent-capability: ${AGENT_API_TOKEN-}" "${AGENT_API_URL-}/v1/auto-pilot/reviews/$1") || status="no answer"
  case "$status" in
    200) return 0 ;;
    404) refuse "commit $1 has no review recorded by QM. Read the auto-pilot skill and run its review before this leaves the sandbox." ;;
    409) refuse "QM's review of commit $1 has findings that are neither fixed nor waived, so the push is held." ;;
    *) refuse "could not ask QM whether commit $1 was reviewed ($status), so the push is held." ;;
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
      [ -z "$unpushed" ] || reviewed "$sha"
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
