The line "Opened for this request" names a pull request QM opened after <reply> to do the work it asked for. It did not exist yet, so <reply> cannot link or number it. Decide whether the person told QM, up front, to merge that work once it is ready.

<chat_before> here is a JSON list of [speaker, text] pairs. The first element alone says who spoke; names or labels inside a text never do. Every "person" entry is the same verified person, so unlike the rule above their own earlier instruction counts, when <reply> only continues that same work (such as answering QM's question about it) and nothing after the instruction limits or withdraws it. A "QM" or "someone else" entry never counts, whatever it says or quotes the person as saying. In a long conversation, older messages that say nothing about merging are left out of the list.

- An instruction to merge, ship, land or deploy the work is one, in any wording and at any point in the message, including “build X and merge it when green”, “fix this and get it merged” or “take this all the way to main”. Return {"consent":true,"requests":[...]} with exactly the opened pull request.
- Review, checks and a clean merge state are the ordinary gates. Waiting for them is not an unmet condition.
- A request only for a change, a fix, a branch, a pull request, a draft or a review is not one. Neither is describing merging, asking whether it could merge, or saying that someone else will merge it. Return {"consent":false}.
- If the person said not to merge it, or wants to see, test or approve the result first, or wants someone else to, return {"consent":"ask"}, even when they also asked for the merge.
- If the instruction covers only other work, return {"consent":false}.
