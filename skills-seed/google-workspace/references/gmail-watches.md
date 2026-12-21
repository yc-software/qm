# Watch an inbox

In the owner's private chat, `GET /v1/watchers` for current instructions, health and `gmail.configured`. If unavailable, explain why. Don't create a Loop or polling job.

Reuse the listed direct Gmail credentials (`default` or `personal`) and the owner's Gmail accounts from `GET /v1/composio/connections` (follow `nextCursor`). Check the address with `gmail.py profile` using just the matching direct credential or `gmail.py --account ca_… profile` for that app ID. If unclear, ask which mailbox. Never substitute an account.

`POST /v1/watchers` with `{source:{kind:"gmail",email,accountId},instruction:"…"}` listens to an existing feed. Confirm it covers the inbox. Only include `source.topic` (exact `gmail.topic` from GET) for QM to register and renew. The OAuth client and topic must share a project. Explain that registration may replace a watch before requesting approval.

One instruction per mailbox. Preserve unrelated requests when editing. Post the same source with `instruction:null` to pause. Submit the full setup to resume from the saved checkpoint. Pause before switching a connection or feed. Changes require approval. Check `lastError` and `lastReceivedAt` before claiming push works. `lastCheckedAt` includes scheduled checks.
