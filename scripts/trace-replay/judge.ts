import { completeSimple } from "@earendil-works/pi-ai/compat";
import { contentText, type Api, type Model } from "@earendil-works/pi-ai";

const JUDGE_PROMPT = `You compare two runs of an AI agent on the same request. The ORIGINAL run is a real past run. The REPLAY run is a different model or setup, where every tool result came from a simulator: "recorded" results are real past outputs, "simulated" results were invented with the right shape. Do not count invented data as a mistake by itself. Both runs also saw the earlier conversation, which you do not see, so a fact may come from there; flag it only when it contradicts what you can see.

List the concrete mistakes the REPLAY run made, one bullet each, most serious first. Look for:
- a wrong or malformed tool call (bad arguments, wrong tool, ignored an error)
- facts in the reply that no tool result supports
- steps the request needed that it skipped, or work it did that nobody asked for
- broken instructions from the system prompt or the user
- a reply that is wrong, unclear or much longer than needed

Then one line: "Verdict: better", "Verdict: same" or "Verdict: worse" than the ORIGINAL. If there are no mistakes, write "No mistakes." before the verdict. Be short.`;

export async function judgeRun(
  model: Model<Api>,
  apiKey: string,
  request: string,
  original: string,
  replay: string,
): Promise<string> {
  const prompt = [`REQUEST:\n${request}`, `ORIGINAL RUN:\n${original}`, `REPLAY RUN:\n${replay}`].join("\n\n=====\n\n");
  const reply = await completeSimple(
    model,
    { systemPrompt: JUDGE_PROMPT, messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
    { apiKey },
  );
  if (reply.stopReason === "error") return `Judge failed: ${reply.errorMessage}`;
  return contentText(reply.content, "");
}
