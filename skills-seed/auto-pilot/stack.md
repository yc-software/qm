# Stacking oversized changes

Keep the original tip locally. Split by responsibility, keeping each part working with its tests. The reviewer reads entire touched files, so separate large files where possible. If even one part cannot fit safely, report what dominates the review and what would unblock it. Respect limits on PRs, visibility and scope throughout.

1. Start at the intended target. Test, review and push each part under `review.md`, then immediately open its PR (coding subagents hand off each part instead). Record the original target and exact parent SHA in each description, updating the SHA on restack. Put the remaining plan and saved tip SHA on the first PR from the start and update it with each new link. Link back to that plan from each child.
2. Branch each next part from the preceding reviewed tip. Use its freshly fetched remote branch as both review base and PR target. Never pick an arbitrary commit to shorten a review. Compare the final tree with the saved tip to catch missing work.
3. Land bottom up under `approve.md`. After each merge, retarget the next PR to the original target, replaying only changes after the recorded parent SHA if needed (for example, after a squash). Fetch, test and review the new range before pushing updates or seeking merge. Repeat for descendants.
