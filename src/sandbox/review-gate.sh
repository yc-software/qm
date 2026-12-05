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

ask_qm() {
  [ -n "${AGENT_API_URL-}" ] && [ -n "${AGENT_API_TOKEN-}" ] || refuse "this computer cannot ask QM about commit $1: it has no QM address or token for this conversation, as on another scope's computer. Do this from a computer of this conversation's own scope."
  curl -sS -o /dev/null -w '%{http_code}' -H "x-agent-capability: ${AGENT_API_TOKEN-}" "${AGENT_API_URL-}/v1/auto-pilot/reviews/$1$2" || echo "no answer"
}

reviewed() {
  status=$(ask_qm "$1") || exit 1
  case "$status" in
    200) return 0 ;;
    404) refuse "commit $1 has no review recorded by QM. Read the auto-pilot skill and run its review before this leaves the sandbox." ;;
    409) refuse "QM's review of commit $1 has findings that are neither fixed nor waived, so the push is held." ;;
    *) refuse "could not ask QM whether commit $1 was reviewed ($status), so the push is held." ;;
  esac
}

real() {
  rest=$PATH
  while [ -n "$rest" ]; do
    dir=${rest%%:*}
    case "$rest" in
      *:*) rest=${rest#*:} ;;
      *) rest= ;;
    esac
    [ -n "$dir" ] && [ -x "$dir/$1" ] && [ ! "$dir/$1" -ef "$0" ] && printf '%s\n' "$dir/$1" && return
  done
  refuse "$1 is not installed on this computer."
}

merges() {
  shift
  put= endpoint= prev=
  for arg do
    case "$prev" in
      -X | --method) case "$arg" in PUT | put) put=1 ;; esac ;;
    esac
    case "$arg" in
      -XPUT | -Xput | --method=PUT | --method=put) put=1 ;;
      */pulls/*/merge) endpoint=1 ;;
      *mergePullRequest* | *enablePullRequestAutoMerge*) return 0 ;;
      --input | --input=*) [ "${1-}" != graphql ] || return 0 ;;
    esac
    prev=$arg
  done
  [ -n "$put" ] && [ -n "$endpoint" ]
}

guard_merge() {
  case "${1-}" in
    api)
      ! merges "$@" || refuse "merge with gh pr merge and its head guard, never through gh api (a GraphQL query read from a file counts, since the gate cannot see it)."
      return
      ;;
    pr) [ "${2-}" = merge ] || return 0 ;;
    *) return 0 ;;
  esac
  sha= prev=
  for arg do
    case "$arg" in
      --admin) refuse "--admin skips the host's own rules; auto-pilot never merges with it." ;;
      --match-head-commit=*) sha=${arg#*=} ;;
    esac
    [ "$prev" = --match-head-commit ] && sha=$arg
    prev=$arg
  done
  [ -n "$sha" ] || refuse "merge only the commit QM reviewed, with the host's head guard: --match-head-commit <reviewed commit>."
  status=$(ask_qm "$sha" /merge) || exit 1
  case "$status" in
    200) ;;
    404 | 409) refuse "commit $sha may not merge without a human: QM has no clean accept with a low-risk tier for it. Leave the pull request open for a human." ;;
    *) refuse "could not ask QM whether commit $sha may merge ($status), so the merge is held." ;;
  esac
}

if [ "$name" = gh ]; then
  guard_merge "$@"
  found=$(real gh) || exit 127
  exec "$found" "$@"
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
