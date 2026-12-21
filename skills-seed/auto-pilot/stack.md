# Stacking oversized changes

Keep the original tip locally. Split by responsibility, keeping each part working with its tests. The reviewer reads entire touched files, so separate large files where possible. If even one part cannot fit safely, report what dominates the review and what would unblock it. Respect limits on PRs, visibility and scope throughout.

1. Start the first branch at the intended target. Test, review and push each part under `review.md`. For each next part, branch from the preceding reviewed tip and use its freshly fetched remote branch as both review base and PR target. Never pick an arbitrary commit to shorten a review.
2. Open and link the PRs in order. Record the original target and the exact parent SHA in each description, updating the SHA on restack (coding subagents hand off each part instead). Keep the remaining plan and saved tip SHA with the first PR. Compare the final tree with the saved tip to catch missing work.
3. Land bottom up under `approve.md`. After each merge, retarget the next PR to the original target, replaying only changes after the recorded parent SHA if needed (for example, after a squash). Fetch, test and review the new range before pushing updates or seeking merge. Repeat for descendants.
