# Watch an inbox

In the owner's private chat, check `GET /v1/watchers` and `GET /v1/watchers?accounts=gmail` on the self API. Reuse existing connections. If there are multiple matches or errors, confirm the intended account. If `gmail.configured` is false, tell the owner. Don't create a Loop or polling job.

`POST /v1/watchers` with `{source:{kind:"gmail",email,accountId},tasks:["..."]}` listens to an existing feed. Confirm the feed covers this inbox. To have QM register and renew a watch, include the exact `gmail.topic` from GET as `source.topic`. The OAuth client must belong to the topic's project. Registration may replace another watch. Explain this before requesting approval.

One approved list per mailbox. Read the current list before changing it and preserve unrelated tasks. Posting the complete list replaces the instructions without restarting the feed. `POST /v1/watchers/:id/disable` disables it. Submit the full setup to resume from the saved cursor. To switch connections or feeds, disable first. All changes require approval.

Check `lastReceivedAt` for actual push. `lastCheckedAt` also covers reconciliation. Check `lastError` before reporting success.
