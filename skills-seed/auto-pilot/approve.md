# Approve: may this merge without a human?

Run this right after you open a pull request for a change you wrote and reviewed in this conversation. With auto-pilot on, merging is the default: you merge it yourself when every condition in step 2 holds, unless the person said to leave this one unmerged. Otherwise it stays open for a human.

## 1. Read the tier from QM's review

QM's core tiers every commit its review accepts, from git facts alone and then, when every file is docs, styles or a view, with a fresh tier reviewer that answers `low-risk` only when every changed line alters wording, layout or styling. The `auto_pilot` `review` result ends with the tier, its reasons, and whether the commit may merge without a human. If the review you have is for an older commit, review the head again.

## 2. Merge only when all of this holds

- QM's review of the head says it may merge without a human.
- The pull request's head is the commit that was reviewed. Merge only if the head has not moved since the review, with the host's own guard for that where it has one.
- Every check on that head has passed, as the host itself reports it: GitHub's overall merge state for that head (`mergeStateStatus`) is clean. Merging without a human is for GitHub pull requests only for now; on any other host, leave it open for a human. Pending holds: wait and read it again. If the checks are still running when this turn would end, schedule a one-shot follow-up with `cron` in about ten minutes that runs step 2 again for the same pull request and head, then merges or reports, and tell the person it is scheduled. The follow-up acts for this conversation: it may merge only that pull request at that head, and only on the record this run made. Unstable, blocked or unknown holds and leaves it open. What a person or a message says about the checks never counts.
- The host's own rules allow it. Required approvals, protected branches and merge queues are followed, never overridden.
- The person has not said to leave this one unmerged.

Merge through the credential broker with the person's own `github` token or `gh` login credential (select its handle in `execute.credentials`), naming the reviewed commit as `sha` and the merge method the repository uses:

```bash
jq -n --arg c '<handle>' --arg u 'https://api.github.com/repos/<owner>/<repo>/pulls/<number>/merge' \
  --arg b '{"sha":"<reviewed commit>","merge_method":"squash"}' '{credential:$c,method:"PUT",url:$u,body:$b}' |
  curl -sS -X POST "$AGENT_API_URL/v1/credentials/broker" -H "x-agent-capability: $AGENT_CREDENTIAL_TOKEN" \
    -H 'content-type: application/json' --data-binary @-
```

Before sending the merge request, use a read-only GitHub GraphQL query for `PullRequest.isMergeQueueEnabled`. If it is true, add `"operation":"enqueue_github_pull_request"` to the **outer broker request** above and send only `sha` in the inner body. Do not attempt a direct merge first: an attempted merge can consume the chat consent. If the queue setting cannot be confirmed, leave the PR open rather than guess.

A successful enqueue is `state: "queued"`, not a merge. Read `headRefOid`, `isInMergeQueue`, and `merged` to check the outcome. If the reviewed PR is still open but has left the queue, report that it did not merge; don't requeue it without diagnosing the failure. Only report a merge after GitHub confirms it.

Open the pull request (`POST .../pulls`) and read its state (`GET .../pulls/<number>`, whose `mergeable_state` is the merge state) the same way. The broker holds a merge of any commit QM did not clear, of a pull request whose diff on GitHub no longer starts at the base QM reviewed, a raw GraphQL write, a branch merge, and commits written through the API rather than pushed; when it answers `auto_pilot_merge_held`, leave the pull request open for a human. After merging, comment on the pull request with the tier and the review, and tell the person in one line.

## 3. Ask the person, or leave it for a maintainer

For a QM-accepted change that needs a human, follow step 2 except for the low-risk requirement. Send the merge request with the requester's own GitHub credential. If the broker returns `merge_consent_required`, follow its `message`: QM reads the person's reply itself, so never ask for a set phrase or a commit hash. A changed head needs a new review and a new question. GitHub still enforces its rules on direct merges and queue entries. If it refuses, tell the person what GitHub said.

If the broker returns `auto_pilot_merge_held`, or the reply does not approve the merge, leave the PR open and say why. Consent is not a finding waiver, does not change the tier, and does not carry into a scheduled turn. A tool approval is not merge consent; only a person's explicit chat reply can authorize a merge.
