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
    "") refuse "QM's review of commit $1 names no starting commit, so the push is held." ;;
  esac
  ahead=$(git rev-list --max-count=1 "$from" --not --remotes="$3" 2>/dev/null) || refuse "QM reviewed commit $1 from $from, which this computer does not have, so the push is held."
  [ -z "$ahead" ] || refuse "QM reviewed commit $1 only from $from, which $3 does not have yet, so earlier commits were never reviewed. Review again against the branch this change merges into."
}

ask_qm() {
  answer=
  if [ -z "${AGENT_API_URL-}" ] || [ -z "${AUTO_PILOT_REVIEW_TOKEN-}" ]; then
    status="no QM address or review token on this computer"
  elif answer=$(curl -sS -o /dev/null -D - -w '%{http_code}' -H "x-agent-capability: $AUTO_PILOT_REVIEW_TOKEN" "$AGENT_API_URL/v1/auto-pilot/reviews/$1${2-}"); then
    status=$(printf '%s\n' "$answer" | tail -n 1)
  else
    status="no answer"
  fi
}

reviewed() {
  ask_qm "$1"
  case "$status" in
    200) covered "$1" "$(header "$answer" x-auto-pilot-from)" "$2" ;;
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
  ask_qm "$sha" /merge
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
