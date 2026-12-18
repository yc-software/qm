# A PR watch fired

Verify Auto-pilot is on, this watch is active and unchanged, and check the latest messages in the originating session. Keep the last verified message ID in the cron note; read back to that ID, expanding only if needed. On cancellation, uncertainty or expiry stop. Recheck before acting. No wake inherits chat consent or expands the request. Only a matching keyed watch with `watchSubmitSha` equal to the reviewed head can submit. Any new user message since arming blocks submission; return to live chat.

Check the PR merge URL through the credential broker with `method: "GET"`, `mergeStatusFor: "<reviewed SHA>"` and no body.

- **Queued:** wait. Never resubmit. Only `merged` confirms delivery; then finish any remaining authorized steps per `approve.md` and `review.md`. Don't repeat a successful merge or publish.
- **Open and not queued:** read `approve.md` and recheck step 2 live, including paginated `reviewThreads` and `isResolved`. Submit only this reviewed SHA if independently eligible or the broker freshly verifies that the person explicitly authorized delayed submission of this PR before arming under step 3, never for PR-only or draft work. Use the person's own credential. If consent is missing or unclear, stop and hand back to live chat.
- **Failed CI or queue removal** (`not_queued` after enqueue): inspect the latest run including reruns. Retry only confirmed transients within the authorized retry budget; record attempts in the cron note. Otherwise fix within scope and review the new head, or stop. A new head requires handoff to live chat; never change the watch’s submission limit. Never adopt someone else's push. Repeat all gates before requeueing.
- **Still waiting:** leave the same watch armed, note queue state or progress, stay quiet if unchanged. On the final run stop; don't enqueue work you can't follow.

On completion, stop or blocker disable this watch, verify it stopped and report the result or the PR link, failed condition and smallest next step. Never reopen a closed PR.
