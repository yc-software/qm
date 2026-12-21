# Scheduled merge consent

This change deliberately replaces the blanket prohibition on using chat consent in scheduled turns. It does not make a live approval transferable. A person can instead authorize one later submission of one reviewed PR, explicitly, before CI finishes. The distinction matters: a watch can wait for CI, but neither its creation nor a successful check answers a merge question.

## What the broker verifies

- The caller is the owner's active cron run with a valid lease, matching scope, original session, PR watch key and reviewed head. A bot, approval continuation or mixed batch cannot stand in for that run.
- The latest personal reply in the originating conversation must precede arming and answer a distinct registered question for this PR. The final visible post must fall between registration and reply. The scheduled judge sees that post separately and must identify both the merge question and explicit permission to submit later. Missing evidence, ambiguous answers, ordinary live approvals and direct requests from status lists do not qualify. A later status post cannot serve as the question, even in the same turn. If the binding is lost, ask again in live chat.
- The broker rechecks the original run and visible exchange, exact reviewed head and base, approval policy and merge eligibility. Scheduled decisions require the question turn's chat messages and matching results to fit one existing chat page each. Overflow returns to live chat rather than judging a truncated exchange. It checks for interruptions in the original conversation and watch fire threads, including pending and consumed steering. A new human message after arming stops submission. Replacing the watch does not reset the original reply's evidence window.
- The single-use database claim checks the lease, recorded question, latest user message and interruption evidence together. It locks and compares the verified watch snapshot and rejects expiry at the earlier of the schedule deadline and the end of retained signal history. The existing seven-day signal pruning window bounds delayed authorization: beyond it, a withdrawal may have been erased. Steering, aborts (including bot-only and parent stops), and unknown signals all interrupt the watch; only client tool results are not control inputs. The claim precedes the upstream write; a failed write does not restore consent. GitHub protections still apply.

## Delivered question identity

Registration captures the current session and last transcript sequence. Until the personal reply there must be exactly one visible question in the conversation, belonging to the registered run. A Slack assistant entry suppressed after that question is excluded only with the same turn’s silent completion and no intervening assistant reply, forwarding marker or file delivery. A separate post or reach must have an acknowledged delivery proving a different destination. A reach can never establish the question. On web this must be the completed run's recorded assistant reply. On Slack the successful post result must reference an acknowledged delivery in this session, run and destination, with the same text and a Slack message timestamp. An enqueue is not a receipt. Treat enqueue to acknowledgment as an uncertainty interval. Overlapping posts to the same thread block consent, including pending delivery and unresolved principal aliases that could address the same DM. An explicit different thread or deletion of a different message is not a post to that thread. On web only the matching run's plain assistant mirror is exempt, with identical text and provenance and no attachments or transcript directive. Slack DM deletions addressed to a principal do not record the resolved channel, so a matching deletion timestamp in this tenant conservatively blocks a DM question. A later QM delivery targeting that Slack channel and message timestamp for edit or deletion invalidates the binding, even if initiated from a different thread or still pending. These records establish what QM sent, not whether the recipient read it or someone subsequently edited or deleted it outside QM.

Before judging delayed consent, the broker rejects expired evidence and consumed reply/PR pairs, then conditionally records the post identity and SHA-256 of its UTF-8 text. The claim reconstructs the receipt and requires equality. An absent boundary, missing receipt evidence, intervening post or changed binding requires a fresh question. No old registration is upgraded from guesswork. Live replies retain their existing checks.

The `idempotency` table is unchanged: `tenant_id uuid NOT NULL DEFAULT qm_bound_tenant()`, `id text NOT NULL`, `json jsonb NOT NULL`, primary key `(tenant_id, id)` and tenant isolation. Only `chat-pr-question:<run>` JSON gains optional `boundary` at registration and `receipt` on verification. Invented examples, abbreviated hashes:

```json
{
  "before": {
    "key": "chat-pr-question:r1",
    "threadRef": "t1",
    "actorId": "u1",
    "owner": "example",
    "repo": "app",
    "number": 1,
    "sha": "aaa…",
    "from": "bbb…",
    "at": 1800000000000
  },
  "after": {
    "key": "chat-pr-question:r1",
    "threadRef": "t1",
    "actorId": "u1",
    "owner": "example",
    "repo": "app",
    "number": 1,
    "sha": "aaa…",
    "from": "bbb…",
    "at": 1800000000000,
    "boundary": { "session": "s1", "seq": 5 },
    "receipt": {
      "seq": 7,
      "digest": "ccc…",
      "delivery": "d1",
      "ts": "1800000001.000001",
      "result": 8,
      "deliveredAt": 1800000001000
    }
  }
}
```

Optional `disclosure` and `ambiguous` retain their meaning. The boundary sequence is −1 for an empty session. For web, `delivery`, `ts`, `result` and `deliveredAt` are null. Existing binaries ignore the additional keys. Deploy the new broker before relying on delayed submission; no backfill or extra migration is required.

## Database rollout

Migration `0070-run-signal-interruptions` adds one nonunique partial B-tree on `public.run_signals (tenant_id, created_at, run_id) WHERE kind <> 'client_result'`. Previously there was no index on this time range. The existing `(tenant_id, id)` primary key, tenant foreign key and isolation policy, unique `(tenant_id, dedupe_key)` index for non-null keys, and `run_id` index for pending signals remain unchanged. The index changes no columns, enums, API or configuration.

Illustrative row, identical before and after: `tenant_id=00000000-0000-4000-8000-000000000001, id=42, run_id=r1, kind=steer, text=wait, payload={}, created_at=1800000000000, consumed_at=1800000000100, dedupe_key=NULL, replay_outcome=NULL`. Only the index gains an entry. No row backfill or data conversion is needed.

On upgrade the migration runner builds the index concurrently outside a transaction. Ordinary writes can continue; the build uses I/O and can wait behind other DDL or old transactions. A failed invalid build is retried by the runner on restart. Fresh databases load the generated schema. Old binaries can ignore the added index on rollback; leave it in place. Remove it only through a separate migration if needed.
