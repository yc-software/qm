# A PR watch fired

Verify Auto-pilot is on, this watch is active and unchanged, and check the latest messages in the originating session. Keep the last verified message ID in the cron note; read back to that ID, expanding only if needed. On cancellation, uncertainty or expiry stop. Recheck before acting. No wake inherits chat consent or expands the request. Only a matching keyed watch with `watchSubmitSha` equal to the reviewed head can submit. Any new user message since arming blocks submission; return to live chat.

Check status through the credential broker, not `gh` or a direct GitHub request. Select the person's own `github` or `gh` handle in `execute.credentials` as in `approve.md`. POST JSON to `$AGENT_API_URL/v1/credentials/broker` with `x-agent-capability: $AGENT_CREDENTIAL_TOKEN` and `content-type: application/json`:

```json
{
  "credential": "<handle>",
  "method": "GET",
  "url": "https://api.github.com/repos/<owner>/<repo>/pulls/<number>/merge",
  "mergeStatusFor": "<reviewed SHA>"
}
```

Omit `body`. Verify the broker response before proceeding. An empty or failed read is a blocker, not a merge result.

- **Queued:** wait. Never resubmit. Only `merged` confirms delivery; then finish any remaining authorized steps per `approve.md` and `review.md`. Don't repeat a successful merge or publish.
- **Open and not queued:** read `approve.md` and recheck step 2 live. **CLEAN alone is insufficient.** Before submitting, use the same credential broker for a read-only POST to `https://api.github.com/graphql`. Follow the `reviewThreads` procedure in `approve.md` on every page, sending the query and variables as a JSON string in `body`. Stop unless all threads are resolved on the reviewed head. The status GET does not return threads. Merge only this reviewed SHA if independently eligible without a human, never for PR-only or draft work. If a human is needed, stop and hand back to live chat for step 3.
- **Failed CI or queue removal** (`not_queued` after enqueue): inspect the latest run including reruns. Retry only confirmed transients within the authorized retry budget; record attempts in the cron note. Otherwise fix within scope and review the new head, or stop. A new head requires handoff to live chat; never change the watch’s submission limit. Never adopt someone else's push. Repeat all gates before requeueing.
- **Still waiting:** leave the same watch armed, note queue state or progress, stay quiet if unchanged. On the final run stop; don't enqueue work you can't follow.

On completion, stop or blocker disable this watch, verify it stopped and report the result or the PR link, failed condition and smallest next step. Never reopen a closed PR.
