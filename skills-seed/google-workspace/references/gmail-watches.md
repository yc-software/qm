# Watch an inbox

`GET /v1/watchers` lists your watches here. Check `gmail.configured` and confirm the feed covers the inbox. Don't create a Loop or polling job.

- Private chat: use the exact direct account (`default` or `personal`) or active app ID from `GET /v1/composio/connections` (follow `nextCursor`). Run `gmail.py profile` with only that credential, or `gmail.py --account ca_… profile`. Use `{kind:"gmail",email,accountId}`. Only include `topic` (exact `gmail.topic` from GET) to register and renew in the OAuth client's project. Explain that this can replace another feed.
- Internal group DM: use `{kind:"gmail",email,grantId}` on an existing feed. Match the credential ID in the shared Gmail handle to an active standing grant for this group in `GET /v1/keychain/grants`. If absent, use the request-access skill for the owner's approval. Verify `gmail.py profile` with that exact handle. Never substitute a credential or use a one-time grant. The watch runs here as the person asking, not the mailbox owner. The owner can revoke in Keychain.

`POST /v1/watchers` with `{source,instruction,runtime?}`. Preserve other requests in the instruction. Omit runtime to keep it, pass `{modelId,effortLevel?,fastMode?}` to pin an available model or `null` to reset. A 202 means wait for sign-off. Use the same source and `instruction:null` to pause. Resume with the full instruction. Switching grants starts at the current mailbox position. Check `lastError` and `lastReceivedAt` before claiming push works. `lastCheckedAt` includes scheduled checks.
