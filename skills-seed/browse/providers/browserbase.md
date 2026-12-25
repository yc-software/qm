# Browse provider: Browserbase (browserbase.com)

Provider names for the shared flow in SKILL.md: API key `BROWSERBASE_API_KEY`, keychain
service `browserbase`. Run this before the shared profile snippets:

```bash
export PROFILE_ENV=BROWSERBASE_CONTEXT PROFILE_SERVICE=browserbase-context
```

All calls authenticate with the `X-BB-API-Key` header. `projectId` is optional
everywhere — it's inferred from the API key. `connectUrl` is a tokenized websocket — a
secret, like any CDP URL. Define the helpers once per shell: `bb METHOD PATH [JSON-BODY]`,
`bb_session [EXTRA-CONTEXT-JSON]` to create a session on the person's context, and
`bb_release SESSION-ID`:

```bash
bb() {
  curl -fsS -X "$1" "https://api.browserbase.com/v1$2" -H "X-BB-API-Key: $BROWSERBASE_API_KEY" \
    ${3:+-H 'content-type: application/json' -d "$3"}
}
bb_session() {
  bb POST /sessions "{\"keepAlive\":true,\"timeout\":1800,\"browserSettings\":{\"context\":{\"id\":\"$BROWSERBASE_CONTEXT\"$1}}}"
}
bb_release() { bb POST "/sessions/$1" '{"status":"REQUEST_RELEASE"}'; }
```

## Profiles (Browserbase calls them Contexts)

The profile value here is a provider-assigned **context id**, not a name you mint: in
SKILL.md's first-time bootstrap, REPLACE the minted `$PROFILE` with the id from a context
create, then continue with the keychain registration unchanged:

```bash
PROFILE=$(bb POST /contexts '{}' | python3 -c "import sys,json;print(json.load(sys.stdin)['id'])")
export "$PROFILE_ENV"="$PROFILE"
```

A context stores the signed-in state (cookies, localStorage, and friends). Three rules
keep sign-ins alive across runs — each one broken means the person logs in again:

- **Only sign-in sessions write.** A task session names the context WITHOUT `persist`
  (defaults false — read-only load); only the dedicated sign-in session below sets
  `persist: true`, and its state lands in the context when the session is RELEASED, not
  while it runs.
- **One session per context at a time.** Browserbase warns that concurrent sessions on
  one context can force a logout at the site — always release the running session before
  starting another on the same context.
- **Give the write-back a beat.** After releasing a `persist: true` session, wait a few
  seconds before launching the next session on that context — persistence is async.

There is no hands-free re-auth tier: when a site expires the cookies, the person signs in
again through the same live-view flow below.

## Create the browser

`keepAlive` matters everywhere here: without it the session dies as soon as a CDP client
disconnects, so a runner retry or the sign-in handoff below would find a dead browser.
(It needs the Hobby plan or above.) With the person's context:

```bash
CREATE=$(bb_session)
CDP_URL=$(printf '%s' "$CREATE" | python3 -c "import sys,json;print(json.load(sys.stdin).get('connectUrl',''))")
BB_SID=$(printf '%s' "$CREATE" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")
LIVE_VIEW=$(bb GET "/sessions/$BB_SID/debug" | python3 -c "import sys,json;print(json.load(sys.stdin).get('debuggerFullscreenUrl',''))")
```

Live-view URLs are PER-TAB: the top-level `debuggerFullscreenUrl` is tab one's, and it
goes stale once the task opens more tabs. Whenever you hand a live-view link over later,
re-fetch `/v1/sessions/$BB_SID/debug` at hand-off time and pick the right entry from
`pages[]` (each has its own `debuggerFullscreenUrl`, `url`, and `title`).

Timeout is seconds (60–21600); captcha solving is on by default. For a site behind
serious bot protection, add top-level `"proxies":true` and
`"browserSettings":{"advancedStealth":true}` (a Scale-plan feature) — billed extras,
reach for them on a block, not by default.

## Giving the browser a file

Upload via the Session Uploads API; files land at `/tmp/.uploads/<name>`:

```bash
curl -fsS -X POST "https://api.browserbase.com/v1/sessions/$BB_SID/uploads" \
  -H "X-BB-API-Key: $BROWSERBASE_API_KEY" -F "file=@/tmp/receipt.jpg"
```

Then run the task with `BROWSE_FILES="/tmp/.uploads/receipt.jpg"` per SKILL.md.

## Routing a sign-in wall

Browserbase has no hosted login page or credential store in this flow — the person signs
in THEMSELVES through the live view, and the context keeps them signed in afterwards.
Release the old task browser first and give the release a beat: it's async, the keepAlive
session is still RUNNING when the call returns, and two sessions on one context is
exactly the forced-logout case:

```bash
bb_release "$BB_SID"
sleep 5
```

Create the sign-in session — the one place `persist: true` appears:

```bash
SIGNIN=$(bb_session ',"persist":true')
SIGNIN_SID=$(printf '%s' "$SIGNIN" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")
SIGNIN_CDP=$(printf '%s' "$SIGNIN" | python3 -c "import sys,json;print(json.load(sys.stdin).get('connectUrl',''))")
```

It opens on a blank page, so steer it to the wall with the skill's
`browse-nav.py`, then fetch the live-view link
(`keepAlive` is what lets the session survive the nav script disconnecting — without it
the person would open a dead live view):

```bash
CDP_URL="$SIGNIN_CDP" /opt/browser-engine/venv/bin/python "<skill dir>/browse-nav.py"
bb GET "/sessions/$SIGNIN_SID/debug" | python3 -c "import sys,json;print(json.load(sys.stdin).get('debuggerFullscreenUrl',''))"
```

Hand them the printed URL — it's their browser: they sign in, complete any 2FA, and say
done. Expectation-setting: the context persists session cookies, it can't re-answer
challenges — a site that re-verifies each visit (SMS/email OTP) will need the person
again next time. Then RELEASE the sign-in session (this is what writes the context), give
the write-back a beat, create a fresh task browser (it launches signed in), and re-run
the task:

```bash
bb_release "$SIGNIN_SID"
sleep 5
```

A mid-session verification check on a LIVE task browser needs no persist dance — hand the
person a FRESH live-view link (re-fetch `/debug` and pick the challenged tab from
`pages[]`, per the per-tab note above), wait for done, re-run the task on the same
browser.

## Clean up

Sessions bill by the minute and `keepAlive` sessions outlive disconnects — always release:

```bash
bb_release "$BB_SID"
```

## API reference

Read these instead of guessing when a call surprises you:

- Sessions (create/update/release, keepAlive, timeout, proxies): https://docs.browserbase.com/reference/api/create-a-session
- Contexts (persistence semantics, one-session rule): https://docs.browserbase.com/features/contexts
- Live view (debug URLs, human takeover): https://docs.browserbase.com/features/session-live-view
- Uploads: https://docs.browserbase.com/features/uploads
