---
name: secret-drop
description: Request a credential nobody has saved yet (an API key, a site login) with a one-time, expiring link that saves it to the person's keychain. Use instead of asking for secrets in chat or sending people to the keychain page.
---

# Secret drop: request a new credential by link

Use this when a task needs a credential nobody has saved yet. Never ask for a secret in chat,
and never tell the person to add it on the keychain page by hand.

- A teammate's credential that is already saved: use the `request-access` skill instead.
- A CLI with a device-code or browser login (gh, aws sso, gcloud): use `interactive-login`.

## Mint the link

```sh
curl -fsS -X POST "$AGENT_API_URL/v1/keychain/drops" \
  -H "x-agent-capability: $AGENT_API_TOKEN" -H 'content-type: application/json' \
  -d '{"service":"acme","purpose":"sign in to the Acme dashboard","fields":[{"key":"ACME_EMAIL","label":"Email","secret":false},{"key":"ACME_PASSWORD","label":"Password"}]}'
```

- `service` names the credential; `purpose` is one plain sentence the person sees on the form.
- `fields` declares the form inputs (1–8). Keys are env var names; `secret:false` shows the
  input in clear text (usernames, emails). For a single token, omit `fields` and pass
  `"envKey":"ACME_API_KEY"` instead.
- Whenever the person or the API's docs name the host the key is for, pass it as
  `"host":"api.acme.com"`: the credential is then only sent to that host, and the form says so.
- In a channel or group the credential is granted to the conversation. Pass `"grantMode":"once"`
  when they want it used a single time; the default, `"standing"`, keeps it usable there until
  they revoke it. The form tells them which before they submit.
- The link belongs to the person this run acts for. If a different teammate in this
  conversation will fill it, add `"onBehalfOf":"<their id>"`.
- Send the header exactly as shown. `Authorization: Bearer` is not accepted.

The response is `{dropId, url}`. Give the person `url` exactly as returned. It carries a
link-bound token, so a rebuilt URL will not work.

## Then

- Tell them in one line what the link is for. It works once and expires.
- Stop. Don't poll.
- When they submit, the value is saved encrypted to their keychain (and, in a channel or group,
  granted to this conversation) and this conversation wakes with the new credential's handle.
  Select that handle in `execute.credentials` to get the declared env vars.
- If the link expires or they used the wrong account, mint a fresh one.

## A memory brain's client secret

When an org admin registers a memory brain (`PUT /v1/admin/memory-registry/brains/<id>`), or a
member connects their own (`PUT /v1/memory/brain`), its client secret never goes through chat or
the agent. Mint a brain link for that person instead:

```sh
curl -fsS -X POST "$AGENT_API_URL/v1/keychain/drops" \
  -H "x-agent-capability: $AGENT_API_TOKEN" -H 'content-type: application/json' \
  -d '{"memoryBrain":"acme-personal","purpose":"connect the Acme personal memory brain"}'
```

- Only `memoryBrain` and `purpose`: no `service`, `fields`, `envKey` or `onBehalfOf`.
- The form shows them where memory goes (the brain and who is bound to it) before they submit.
- The secret goes straight to core's memory registry. It never enters a keychain, can't be granted
  and is never on the agent's computer, so there is no handle to select and nothing wakes this
  conversation. Ask them to tell you when they've submitted, then check `hasClientSecret` in
  `GET /v1/admin/memory-registry` (admins) or `GET /v1/memory/brain` (a member's own brain).
- If the brain's URL changed after the link was made, the link refuses; mint a fresh one.
