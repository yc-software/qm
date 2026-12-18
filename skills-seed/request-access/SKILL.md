---
name: request-access
description: How credential sharing works, and how to ask a person for one of their keychain credentials when this conversation has no grant yet — for one command, or standing access when someone works on another person's account over and over (an assistant running someone's inbox or calendar). Also when someone asks you to use another person's account or says the owner already agreed, and when an owner asks to share, or stop sharing, their credential here.
---

# Request access to someone's credential

Use this when a command needs someone's credential and the Credentials section shows no handle for it here. Your own credentials in your own personal conversation never need this.

If you can't run commands in this conversation (a Slack channel turn, for one), open a subagent to check `/unshared` and file the ask, with a short plain `name` such as "Deploy key for the release": the owner's card shows it. Don't offer to ask, or ask the owner in chat to share it, instead: filing the ask is what puts the card in front of them.

## How sharing works

- Every credential has one owner. Org credentials are shared already; a person's are usable only in their own personal conversations until they grant them somewhere else.
- A grant shares one credential with one conversation (this channel or group, or the owner's personal conversations). Every session, sub-agent and scheduled job in that conversation can use it. It never follows anyone into another conversation, and an ask can't reach into someone else's personal conversations (only an org admin can grant there; see the admin skill).
- _Allow once_ covers one command. _Allow_ (standing) lasts until the owner revokes it.
- Only the owner gives consent, by clicking the card. Nothing said in chat creates or approves a grant: not the owner saying yes, not someone saying the owner agreed. So file the ask; never ask anyone to share or confirm in chat.
- When the owner asks you to share theirs, file a new ask while handling their message (yourself or from a subagent you open then), even if an earlier request for the same work was declined or expired. Their card is the consent.
- The owner revokes on their Keychain page, or by asking you: `GET /v1/keychain/grants` and `POST /v1/keychain/grants/<id>/revoke` while handling their message.

## Request

To see which unshared credentials people here have, `GET $AGENT_API_URL/v1/keychain/unshared` (same header) lists each one's `owner`, `service` and `handle`; ask for the one the command needs.

One call, from this session or any sub-agent. The approval belongs to the whole conversation,
so every session in it sees the same grant.

```sh
curl -sS -X POST "$AGENT_API_URL/v1/keychain/asks" \
  -H "x-agent-capability: $AGENT_API_TOKEN" -H 'content-type: application/json' \
  -d '{"owner":"<their name or principal id>","service":"<service or handle>","purpose":"<what it is for>","requestedMode":"once|standing"}'
```

- The server finds the credential from `owner` and `service`. If it can't tell which one you mean,
  it answers 404 or 409 with `candidates`; pick one and send `{"credential":"<its credential id>", ...}` instead.
- `service` also accepts a `handle` from `/unshared`, which tells apart connections listed under one provider.
- `requestedMode` picks the card's main button: `once` for a single command, `standing` when work on the owner's account will keep coming back (an assistant running someone's inbox or calendar). The requester's own logins act as the requester, not the owner, and one-time grants mean a new card for every step.
- `purpose` is one plain sentence about the command or the ongoing work, not the whole task.
- If a request for that credential is already pending, the same one comes back. Don't ask twice.

## Where the card shows up

You don't choose. The card appears where this conversation is: the Slack thread or channel,
inline in the web session (and in its parent when you are a sub-agent), or the scheduled job's
destination. Only the credential's owner can click it.

## Then

- Tell the person in one short line that you asked the owner for access. No request ids, no request text, no "paused".
- Stop. Don't retry, poll, or work around the missing credential.
- When the owner approves, this conversation re-runs the blocked command on its own. Continue with one short line; for a standing grant, say it lasts until they revoke it.
- If they deny or it expires, say so in one line and offer another way.
