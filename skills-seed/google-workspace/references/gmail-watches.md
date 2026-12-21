# Watch an inbox

In the owner's private chat, check `GET /v1/gmail/watches` and `GET /v1/gmail/watches?accounts=1` on the self API. Reuse existing connections. If there are multiple matches or errors, confirm the intended account. If push isn't configured, tell the owner. Don't create a Loop or polling job.

`POST /v1/gmail/watches` with `{email,accountId,tasks:["..."]}` listens to an existing feed. Confirm the feed covers this inbox. To have QM register and renew a watch, include the exact `topic` from GET. The OAuth client must belong to the topic's project. Registration may replace another watch. Explain this before requesting approval.

One approved list per mailbox. Read the current list before changing it and preserve unrelated tasks. Posting the complete list replaces the instructions without restarting the feed. `POST /v1/gmail/watches/:id/disable` disables it. Submit the full setup to resume from the saved cursor. To switch connections or feeds, disable first. All changes require approval.

Check `lastReceivedAt` for actual push. `lastCheckedAt` also covers reconciliation. Check `lastError` before reporting success.
