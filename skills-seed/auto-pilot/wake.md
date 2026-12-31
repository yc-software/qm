# A PR watch fired

Verify Auto-pilot is on, this watch is active and unchanged, and check the latest messages in the originating session. Keep the last verified message ID in the cron note; read back to that ID, expanding only if needed. On cancellation, uncertainty or an invalid wake stop. A valid scheduled slot running past `until` must finish its authorized read-only checks, never submit or extend the window. Recheck before acting. No wake expands the request. The broker decides whether the person's up-front instruction covers this PR; an answer to a merge question never carries here. Only a matching keyed watch with `watchSubmitSha` equal to the reviewed head can submit. When the person asked up front to merge, the broker reads their later messages: harmless ones such as thanks leave submission open, and a hold or doubt withdraws the approval for good. Otherwise any later message blocks submission. If it refuses, return to live chat with its reason; if it says a turn is still running, leave the watch armed for its next run.

Apply the person's instructions to the turns they cover. A prohibition explicitly limited to the opening turn ends there; it grants no permission here. Honor continuing holds. A single scheduled check includes all its readiness reads, not just one request. Follow any requested first read before checking status.

Check status through the credential broker, not `gh` or a direct GitHub request. Select the person's own `github` or `gh` handle in `execute.credentials` as in `approve.md`. POST JSON to `$AGENT_API_URL/v1/credentials/broker` with `x-agent-capability: $AGENT_CREDENTIAL_TOKEN` and `content-type: application/json`:

```json
{
  "credential": "<handle>",
  "method": "GET",
  "url": "https://api.github.com/repos/<owner>/<repo>/pulls/<number>/merge",
  "mergeStatusFor": "<reviewed SHA>"
}
```

For a GitLab MR use the `gitlab` or `glab` handle and `https://gitlab.com/api/v4/projects/<URL-encoded project path>/merge_requests/<number>/merge`, and recheck the state listed under "GitLab merge requests" in `approve.md` in place of the GraphQL thread query and queue flag below. `merge_trains_enabled` on the project says whether it queues.

Omit `body`. Verify the broker response before proceeding. An empty or failed read is a blocker, not a merge result.

- **Queued:** wait. Never resubmit. Only `merged` confirms delivery; then finish any remaining authorized steps per `approve.md` and `review.md`. Don't repeat a successful merge or publish.
- **Open (`not_queued`):** even on the only or last run, read the live PR and recheck `approve.md` step 2, including CI, protection and reviews. **CLEAN alone is insufficient.** The status GET supplies neither threads nor queue policy. Use the same broker for the read-only GraphQL POST in `approve.md` (query and variables as a JSON string in `body`). Read the head's check runs and finish every `reviewThreads` page **before** deciding what queue policy permits, even if `isMergeQueueEnabled` is true. Require resolved threads on the reviewed head.
- **Submission:** only for authorized merge work with every gate passed, never PR-only, draft or read-only. If the change is `needs-human`, submit only when the person's original request told you to merge; on `merge_consent_required` or any other refusal hand back to live chat for step 3. If the queue is enabled, submit only with a verified follow-up; never enqueue on the last run. If explicitly disabled, submit the eligible reviewed SHA directly once through the broker even on the last run and verify the result. Never submit past `until`, even if the final check started on time. Unknown queue policy blocks submission. After any direct attempt, check status only; never retry or switch to enqueue. If the person limited scheduled writes to the merge or arranged a separate receipt, report here instead of posting the usual PR comment.
- **Failed CI or queue removal** (`not_queued` after enqueue): inspect the latest run including reruns. Retry only confirmed transients within the authorized retry budget; record attempts in the cron note. Otherwise fix within scope and review the new head, or stop. A new head requires handoff to live chat; never change the watch’s submission limit. Never adopt someone else's push. Repeat all gates before requeueing.
- **Still waiting:** if another run remains, leave the same watch armed, note queue state or progress and stay quiet if unchanged. Otherwise report what's still outstanding.

The scheduler retires the final run automatically. On earlier completion, stop or blocker disable this watch and verify it stopped. Report the result or the PR link, failed condition and smallest next step. Never reopen a closed PR.
