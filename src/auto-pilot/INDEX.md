# src/auto-pilot: core-run code review, risk tier, and the gate on GitHub merges

Covers: `src/auto-pilot/`

Auto-pilot lets an agent turn ship code with less human review. Core reviews a change itself, with a fresh model call against guardrails (rules a change must meet), and stores the verdict as a review record keyed by the commit SHA, or by a hash of the files for an app. Three gates read that record: the git push hook on the agent's computer, the app publish gate, and the merge gate inside the credential broker. An accepted commit review also gets a tier: `low-risk` may merge without a person; anything else needs the person's approval in chat (chat consent), which further model calls judge against a merge question recorded earlier. Auto-pilot is on for a turn only when the `auto_pilot` feature flag is enabled for the actor and core has a signing secret and an API URL (`src/core/orchestrator.ts#reviewGate`). Example: the agent sends `PUT https://api.github.com/repos/o/r/pulls/7/merge` with body `{"sha":"<head>"}` through `POST /v1/credentials/broker`. `src/auto-pilot/merge-gate.ts#autoPilotMergeCheck` requires an accepted review of that SHA for `o/r`, an open pull request at that head with passing checks, resolved threads and a clean merge state, and the reviewed base. If the tier is not `low-risk` the broker answers 403 and `src/auto-pilot/merge-consent.ts#chatMergeConsent` decides whether the person's chat reply approved this merge.

## Entry points

- Model tool `auto_pilot`, actions `review` and `waive`: `src/agent/agent-tools/auto-pilot.ts#autoPilotTools`. The tool exists only on turns where auto-pilot is on, and `waive` is declared `needsApproval` (`src/agent/agent-tools.ts#only the person can waive a finding of QM's review`).
- `src/auto-pilot/service.ts#createAutoPilot`: built per turn by `src/tools/primitives.ts#createAutoPilot`, which supplies the shell runner, the file collector and the memory readers. Methods `review`, `waive`, `contentReviewed`.
- `src/auto-pilot/service.ts#AskReviewer`: the model call behind every judgement here (review, tier, consent, revision comparison). The built app's implementation is `src/wiring.ts#auto-pilot-review`: base model, purpose `judge`, and it calls `src/auto-pilot/service.ts#assertReviewFits` first.
- Publish gate: `src/tools/primitives.ts#contentReviewed` refuses an app publish that ships files with no cleared review of exactly those files, on turns where auto-pilot is on.
- `GET /v1/auto-pilot/reviews/:id` (`src/api/routes/auto-pilot.ts#reviewStatus`): 200 when the review is cleared, 409 when not, 404 when there is none. Token audience `auto-pilot-review`, minted as `src/core/orchestrator/capability-tokens.ts#AUTO_PILOT_REVIEW_TOKEN`. Its caller is the git hook `src/sandbox/review-gate.sh#/v1/auto-pilot/reviews/`, installed by `src/sandbox/review-gate.ts#installReviewGate`.
- Merge gate: `src/api/credential-broker.ts#brokerCredentialCall` calls `src/auto-pilot/merge-gate.ts#autoPilotMergeCheck`, `src/auto-pilot/merge-gate.ts#mergeStatus` and `src/auto-pilot/merge-gate.ts#reviewedHead`, then `src/auto-pilot/github-merge.ts#enqueuePull` or `src/auto-pilot/github-merge.ts#markReady`.
- Chat consent: `src/api/routes/credentials.ts#brokerCredential` calls `src/auto-pilot/merge-consent.ts#chatMergeConsent` when the broker result carries `mergeQuestion` or `mergeConsent`.
- `src/auto-pilot/merge-questions.ts#createMergeQuestionStore`: built in `src/wiring.ts#createMergeQuestionStore(`.
- Bench: `package.json#bench:auto-pilot` runs `scripts/auto-pilot-bench.ts#readCheckout`, which replays the review and tier prompts on fixture cases with real model calls.

## Can and can't

Review and waive:

- Can review the commit at `HEAD` of a git checkout (`dir`, optional `base`) or a directory about to be published as an app (`publishDir`) (`src/auto-pilot/service.ts#async review`). Uncommitted work is not reviewed: every git command reads `HEAD` (`src/auto-pilot/review.ts#readCheckout`).
- For a checkout the reviewer sees the diff from the merge base of `base` and `HEAD`; the content at `HEAD` of each changed file that still exists and of the root `AGENTS.md` and `CLAUDE.md`; and the repository's `.auto-pilot/` files as they are on `base`, not on `HEAD`. Without `base` the whole tree is diffed against the empty tree and no `.auto-pilot/` files are read.
- Can't review when `base` already contains `HEAD`, when the diff is empty, or when the computer cuts the output short (a random marker and an ASCII byte count detect it). Each throws and nothing is recorded (`src/auto-pilot/review.ts#so it was not reviewed`).
- Extra guardrails come from memory: lines containing `auto-pilot guardrail [<owner/repo>]`, in any letter case, in the turn's own notebook or found by memory search (`src/auto-pilot/review.ts#repoFacts`, `src/auto-pilot/service.ts#guardrailFacts`). If memory cannot be read the review still runs and the outcome carries `memoryProblem`.
- An app-content review uses the generic guardrails only: no repository files, no memory facts, no tier. Every file is decoded as UTF-8 for the prompt.
- A review is `accept` only when the model says `accept` and lists no findings (`src/auto-pilot/review.ts#parseReview`). It is cleared, which is what push and publish need, when it is `accept`, or when it has findings and every one has a waiver (`src/auto-pilot/review.ts#export function cleared`).
- Can't review a change that does not fit the model: system plus prompt must fit in the context window minus 16,000 tokens (`src/auto-pilot/service.ts#ANSWER_ROOM_TOKENS`). The check is skipped when the model reports no context window. It runs inside the `AskReviewer` implementation, not inside `createAutoPilot`.
- Can't waive without a reason, and each waiver must quote an existing finding exactly as `src/auto-pilot/review.ts#findingText` renders it (`src/auto-pilot/service.ts#every waiver needs a reason`, `src/auto-pilot/service.ts#reads exactly`).

Tier (commit reviews with verdict `accept` only):

- A change touching a protected path, a symbolic link or a submodule is `needs-human` with no tier model call (`src/auto-pilot/tier.ts#tierOf`). Protected means: any ancestor directory named in `src/auto-pilot/tier.ts#protectedDirectories`, a file name in `src/auto-pilot/tier.ts#protectedNames`, a name starting `dockerfile`, `compose.` or `.env`, or ending `.tf` or `.tfvars` (`src/auto-pilot/tier.ts#protectedPath`). A rename counts both paths.
- Otherwise the tier reviewer model decides. Only the exact label `low-risk` counts; any other answer is `needs-human` (`src/auto-pilot/service.ts#async function decide`).
- Memory facts starting `auto-pilot approval [<owner/repo>]` or `auto-pilot approval [*]` steer the tier reviewer. Facts from an org notebook are policy that may allow more or less; facts from any other notebook only add holds (`src/auto-pilot/service.ts#approvalRules`; which notebooks are read is `src/tools/primitives.ts#approvalFacts`). If they cannot be read the tier is `needs-human`.

Merge gate:

- Merging without a person needs verdict `accept` and tier decision `low-risk` (`src/auto-pilot/review.ts#export const mergeable`). A waived review passes push and publish but never a merge or ready call: `src/auto-pilot/merge-gate.ts#reviewedHead` requires `accept`.
- Can't merge on a review made without `base` (`src/auto-pilot/merge-gate.ts#QM reviewed this commit without a base`), on a review of app content, or on a review whose repository differs from the pull request's `owner/repo`. The review's repository is the last two path segments of `remote.origin.url` (`src/auto-pilot/review.ts#repoName`), so a checkout whose origin is a fork does not match the upstream pull request.
- The gate runs only for broker calls whose token carries the `autoPilot` claim, or on the retry after chat consent (`src/api/credential-broker.ts#claims.autoPilot || opts.approvedMerge`). The claim is set when auto-pilot is on for the turn (`src/core/orchestrator/credential-catalog.ts#autoPilot: true`). Broker calls without it are not inspected. Keeping raw GitHub tokens off the computer on those turns is `src/core/orchestrator/credential-catalog.ts#withoutGitHubTokens`.
- With the gate on, these requests to `github.com`, `gitlab.com` or their subdomains are refused (`src/auto-pilot/merge-gate.ts#function mergeRequest`): a POST to a path ending `graphql` whose body contains `mutation`; a GitLab merge-request merge (`src/auto-pilot/merge-gate.ts#auto-pilot merges only GitHub pull requests without a human`); a GitHub branch merge (`POST …/merges`); any non-GET to a repo's `contents` or `git` API. Pull request merge and ready calls are checked as below. Every other request passes untouched.
- A merge (`PUT /repos/<owner>/<repo>/pulls/<n>/merge`) or ready call (`POST …/pulls/<n>/ready`) must go to exactly `https://api.github.com` with no query string, and its JSON body must name one full commit as `sha` (`src/auto-pilot/merge-gate.ts#pullFromUrl`, `src/auto-pilot/merge-gate.ts#name the full commit QM reviewed as sha, once`).
- Before a merge GitHub must report: open at that head, a check rollup on that head, every review thread resolved, merge state `CLEAN`, and passing checks (`src/auto-pilot/github-merge.ts#readPull`). Checks pass when every status is `SUCCESS`, every check run is completed with `SUCCESS`, `SKIPPED` or `NEUTRAL`, and at least one succeeded. A failed `pull_request` run is forgiven only when a newer run of the same workflow and check name succeeded (`src/auto-pilot/github-merge.ts#checkFailure`).
- The pull request's base commit must be the commit the review started from, or its merge base with the head must be (`src/auto-pilot/merge-gate.ts#QM reviewed the diff from`).
- A ready call needs an accepted review with a base, and an open draft at that head that is not queued and has auto-merge off (`src/auto-pilot/merge-gate.ts#cannot mark pull request`). It needs no passing checks, no `low-risk` tier and no consent.
- When the repository has a merge queue the broker enqueues the pull request instead of merging and answers 202 with `state: "queued"` (`src/auto-pilot/github-merge.ts#enqueuePull`).

Chat consent:

- Attempted only when the broker's `credential` is a handle containing `:`, the form of a personal keychain handle, and the merge question store is wired (`src/api/routes/credentials.ts#personalCredentialId`, `src/credentials/personal-git.ts#personalCredentialId`). With an org service credential a merge that needs consent ends at the 403.
- `src/auto-pilot/merge-consent.ts#chatMergeConsent` then requires: a running run whose lease matches the token; a configured model; a turn that answers the person's own chat message (claim `chatReplyRunId`, set in `src/core/orchestrator/credential-catalog.ts#chatReplyRunId`); a merge question for the same conversation, person and pull request, recorded before the reply by QM's last visible turn (or by the run that `src/sessions/session-syscalls.ts#delegatedAuthorization` resolves for that turn); a judge verdict of `true` on the reply and on later messages; and, if the head or base changed since the question, `src/auto-pilot/revision-evidence.ts#compareRevisions` calling the difference routine.
- A merge question is recorded only by a refused broker call: a merge attempt that needs consent, or a GET with body field `mergeQuestionFor`, which prepares the question without attempting the merge (`src/api/credential-broker.ts#mergeQuestionFor`, `src/auto-pilot/merge-consent.ts#askAgain`). Asking in chat without one records nothing, and the reply cannot approve.
- Refusals: `merge_consent_required` when a question is now recorded for this turn (ask the person and end the turn); `auto_pilot_merge_held` otherwise; `consent_used` (HTTP 409) when this reply already approved a merge of this pull request.
- One turn holds a question about one pull request. A second question in the same turn for a different pull request, or carrying a disclosure the recorded row does not have, marks the row `ambiguous`, and an ambiguous row never matches (`src/auto-pilot/merge-questions.ts#ambiguous`). A new head for the same pull request does not; the row keeps the first head.
- A reply approves a given pull request once. The claim row, keyed by the reply's run and the pull request, is inserted at most once, in the same statement that rechecks the chat inputs, the transcript, the run lease and the question (`src/auto-pilot/merge-questions.ts#async claim`).
- Later messages from the person are re-read until the claim. A withdrawal, a different speaker, attachments, another personal turn running, a stopped run or an unverifiable message stops the merge (`src/auto-pilot/merge-chat.ts#export async function followUps`, `src/auto-pilot/merge-consent.ts#const consent: ConsentCheck`).
- In a shared conversation the merge after consent is also refused unless the person's sharing posture toward that scope is `open` (`src/api/routes/credentials.ts#private_connections`).

## State

- Table `auto_pilot_reviews`, a durable map created in `src/wiring.ts#auto_pilot_reviews` (`db/migrations/0029-auto-pilot-reviews.sql#auto_pilot_reviews`): one `ReviewRecord` per tenant and commit SHA or content id, with subject, verdict, findings, waivers, tier, the model's answer, model, actor and time (`src/auto-pilot/review.ts#export interface ReviewRecord`). Written by `review` and `waive`; read by the three gates. A new review of the same id replaces the record, waivers included (`src/auto-pilot/service.ts#turn.store.put`). No code deletes records (grep of `auto_pilot_reviews` and `autoPilotReviews` in `src`).
- The content id of an app is a SHA-256 over its sorted paths and file hashes. It is computed outside this directory, in `src/sandbox/review-gate.ts#contentId`.
- Table `idempotency`, two key families written with raw SQL (`src/auto-pilot/merge-questions.ts#idempotency`). `chat-pr-question:<run id>` holds a merge question: pull request, head `sha`, review start `from`, person, thread, time `at`, optional `disclosure`, and the `ambiguous` flag. `chat-merge:<reply run id>:<owner>/<repo>` followed by `#<n>`, the pull request number, marks a reply as used for that pull request. The same table backs the idempotency store (`src/wiring.ts#createIdempotencyStore`), whose retention prune deletes any row whose JSON `at` is older than 14 days (`src/idempotency/idempotency-store.ts#DEFAULT_RETENTION_MS`); both families carry `at`.
- Read here, never written: memory facts with the two prefixes above, and `.auto-pilot/` in the reviewed repository.
- Read from disk once at import: `src/auto-pilot/reviewer.md`, `src/auto-pilot/tier-reviewer.md`, `src/auto-pilot/merge-consent.md` and `skills-seed/auto-pilot/generic-guardrails.md` (`src/auto-pilot/review.ts#GENERIC_GUARDRAILS`, `src/auto-pilot/merge-consent.ts#MERGE_CONSENT_PROMPT`).
- No env vars, timers or in-process caches.

## Already here, don't rebuild

- Pulling the last JSON object that carries a given key out of a model answer: `src/auto-pilot/review.ts#endingJson`.
- Reading a checkout through a shell runner with truncation detection: `src/auto-pilot/review.ts#readCheckout`.
- GitHub pull request state, checks and review threads through GraphQL with pagination: `src/auto-pilot/github-merge.ts#readPull`. Comparing two commits: `src/auto-pilot/github-merge.ts#compareBase`.
- Read-only merge progress for an agent that is waiting: broker body field `mergeStatusFor` (`src/api/credential-broker.ts#mergeStatusFor`), answered by `src/auto-pilot/merge-gate.ts#mergeStatus` with state `merged`, `closed`, `queued`, `not_queued` or `head_changed`. It needs a GET but no `autoPilot` claim.
- QM's last visible turn plus the person's replies, read from a session: `src/auto-pilot/merge-chat.ts#chatBefore`.
- Two types named `Run`: `src/auto-pilot/review.ts#export type Run` is a shell command runner; the merge files import `src/runs/run-store.ts#export interface Run`, a queued agent run.
- Two readers of `skills-seed/auto-pilot/generic-guardrails.md`: the reviewer prompt here (`src/auto-pilot/review.ts#GENERIC_GUARDRAILS`) and steering, which parses the copy in the resolved `auto-pilot` skill (`src/decisions/steer.ts#skillGuardrails`).
- The bench assembles the review and tier calls itself instead of using `createAutoPilot`, and passes no approval rules to the tier reviewer (`scripts/auto-pilot-bench.ts#TIER_REVIEWER_PROMPT`).

## Files

| File                                  | What it is                                                                                                                                                 |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/auto-pilot/github-merge.ts`      | GitHub calls through the broker: `readPull` (GraphQL, paginated), `compareBase`, `markReady`, `enqueuePull`, and the check-pass rule `checkFailure`.       |
| `src/auto-pilot/merge-chat.ts`        | Chat evidence for consent: `chatBefore` (question and reply text), `followUps` (verified later messages), `followUpTimeline`.                              |
| `src/auto-pilot/merge-consent.md`     | Prompt for the judge that decides whether a chat reply approves a merge.                                                                                   |
| `src/auto-pilot/merge-consent.ts`     | `chatMergeConsent`: run and question checks, judge calls, revision comparison, and the single-use `ConsentCheck`. Exports `describeMerge`.                 |
| `src/auto-pilot/merge-gate.ts`        | Classifies broker requests to GitHub and GitLab; `autoPilotMergeCheck`, `reviewedHead`, `mergeStatus`; types `MergeTarget`, `ReviewedTarget`, `ChangesAt`. |
| `src/auto-pilot/merge-questions.ts`   | `createMergeQuestionStore`: `record`, `matches`, `claim` on the `idempotency` table.                                                                       |
| `src/auto-pilot/review.ts`            | `ReviewRecord`, prompt assembly, `parseReview`, `cleared`, `mergeable`, `findingText`, `endingJson`, `repoFacts`, `readCheckout`.                          |
| `src/auto-pilot/reviewer.md`          | System prompt for the code reviewer; fixes the JSON verdict shape.                                                                                         |
| `src/auto-pilot/revision-evidence.ts` | `compareRevisions`: diffs the patches of two reviewed ranges and asks a model whether the difference is routine.                                           |
| `src/auto-pilot/service.ts`           | `createAutoPilot` (`review`, `waive`, `contentReviewed`), tier decision, memory guardrail and approval lookups, `assertReviewFits`.                        |
| `src/auto-pilot/tier-reviewer.md`     | System prompt for the `low-risk` or `needs-human` classification.                                                                                          |
| `src/auto-pilot/tier.ts`              | `tierOf`: path-based hold list applied to a raw git diff.                                                                                                  |

## Tests

- `npm test` runs `test/*.test.ts` through `scripts/run-pg-tests.mjs`, which needs a Postgres 16+ server at `DATABASE_URL` (`package.json#run-pg-tests.mjs`, `scripts/run-pg-tests.mjs#Postgres 16+`).
- `test/auto-pilot-review.test.ts`: `createAutoPilot` on temp repositories with real `git` and `sh`. Guardrails come from the base branch and this repo's memory facts; the verdict is recorded by commit; merge is allowed only on a `low-risk` tier answer; truncated output, unreadable approval rules and an oversize diff fail closed.
- `test/auto-pilot-tier.test.ts`: `tierOf` on a temp repository. Protected paths hold the whole change; a rename is judged by both paths; a symbolic link needs a human.
- `test/credential-broker.test.ts` holds the merge gate cases, from "an armed turn merges through the broker only the head core cleared" on: held merges, ready calls and the merge queue.
- `test/personal-git-proxy.test.ts`: about two thirds of the file is one test of chat merge consent through `POST /v1/credentials/broker`; it also pins the claim statement and `chatBefore`. Needs Postgres, fake Sprites and a stubbed upstream fetch.
- `test/publish-primitive.test.ts`: the publish gate holds until the exact bundle has a cleared review.

## Traps

- `src/auto-pilot/merge-gate.ts#reviewedHead` says in its refusal that the commit has no clean accept "with a low-risk tier", but it checks only `verdict === "accept"`. The tier decides consent later (`src/auto-pilot/merge-gate.ts#needsConsent: requireConsent === true`).
- The tier label `review` from `tierOf` means "let the tier reviewer judge", not approved. Only `decision: "low-risk"` counts.
- A review of app content has no tier, so `mergeable` is false for it; that function is about commits.
- Files under this directory are themselves protected paths (`auto-pilot` is in `protectedDirectories`), so a change here is `needs-human` when auto-pilot reviews it.
- The GraphQL write check is a substring test for `mutation` anywhere in the request body, so a read query containing that word is refused too (`src/auto-pilot/merge-gate.ts#graphqlWrite`).
- Request paths are percent-decoded up to four times and lower-cased before matching (`src/auto-pilot/merge-gate.ts#function segments`).
- `POST …/pulls/<n>/ready` is not forwarded to GitHub: the broker performs the GraphQL `markPullRequestReadyForReview` itself. A queued merge is also a GraphQL call made by the broker (`src/api/credential-broker.ts#merge?.readyPullId`).
- The consent claim is taken before the merge request is sent (`src/api/credential-broker.ts#opts.approvedMerge(merge.target)`). If GitHub then refuses the merge, the reply is spent: the next attempt gets `consent_used` and the person must be asked again.
- Revision evidence is unavailable when GitHub's comparison returns 300 or more files, or any file without a patch (`src/auto-pilot/merge-gate.ts#githubCompareFileLimit`). The result is a new merge question carrying that reason, not a merge.
- `src/auto-pilot/review.ts#GENERIC_GUARDRAILS` reads `../../skills-seed/auto-pilot/generic-guardrails.md` by module-relative path at import. It ignores `src/config.ts#SKILLS_SEED_DIR` and any edited copy of the skill, and moving either file breaks module load.
- `chatMergeConsent` reports a "no" as a `{ refusal }` value, not an exception; the route turns it into HTTP 403 (`src/api/routes/credentials.ts#decision.refusal`).
- Two judge prompts are inline strings, not prompt files: the follow-up judge in `src/auto-pilot/merge-consent.ts#judgeMergeConsent` and the comparison prompt in `src/auto-pilot/revision-evidence.ts#compareRevisions`.
