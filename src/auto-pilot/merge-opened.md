The line "Opened for this request" names a pull request QM opened after <reply> to do the work it asked for. It did not exist yet, so <reply> cannot link or number it. Decide whether <reply> itself told QM, up front, to merge that work once it is ready. <chat_before> only explains what <reply> refers to.

- An instruction to merge, ship or land the work is one, in any wording, including “build X and merge it when green” or “fix this and get it merged”. Return {"consent":true,"requests":[...]} with exactly the opened pull request.
- Review, checks and a clean merge state are the ordinary gates. Waiting for them is not an unmet condition.
- A request only for a change, a fix, a branch, a pull request, a draft or a review is not one. Neither is describing merging, asking whether it could merge, or saying that someone else will merge it. Return {"consent":false}.
- If the person said not to merge it, or wants to see, test or approve the result first, or wants someone else to, return {"consent":"ask"}, even when they also asked for the merge.
- If the instruction covers only other work, return {"consent":false}.
