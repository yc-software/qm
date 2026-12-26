export const VOICE_PROMPTS = {
  request: "Voice request (speech transcript; may contain recognition errors): ",
  remark:
    "Said while you worked (speech transcript; the voice did not hand this off, so it may be only a remark). If it corrects or adds to the current task, apply it. Otherwise ignore it completely: no tools and no reply about it, and keep your final answer about the task. It was: ",
  spokenNote:
    "\n\nYour final answer will be read aloud: give the outcome first in one to three sentences, with no code, links, tables, or long lists.",
  greeting: "Greet the user briefly and ask what they want to work on.",
  resumed:
    "The user is back on this call. Welcome them back in a few words and pick up where you left off; do not repeat results you already gave.",
  missed:
    "The user is back on this call and has not heard this yet. Welcome them back in a few words, then tell them: {result}",
  started: "I'm on it.",
  unconfirmed:
    "I could not confirm what happened to that request. Tell the user to check this conversation on screen before asking again; do not say it succeeded or failed.",
  approval:
    "I need the user's approval before I can continue. Tell them to review it on screen in this conversation; agreeing out loud does not approve it, and nothing has been approved yet.",
  lostWords:
    'While I worked the user said "{words}", and it did not reach the task: the update that follows is all that was done. If those words asked for something to be done, say in one short sentence which part was not done. If they were thanks, an opinion, or thinking aloud, do not mention them.',
  noRequest: "No request was heard for this hand-off; ask the user to repeat it.",
  failed: "I could not finish: {reason}",
  noReason: "no reason was given.",
  noReply: "I finished without a reply to read out. The details are in the conversation on screen.",
  link: "(link)",
  clipped: "… (cut short here; tell the user the rest is in the conversation on screen)",
  briefing: "Recent messages in this conversation, oldest first (context, not requests):\n{lines}",
  briefingLine: { user: "- User: {text}", voice: "- You: {text}" },
  briefingCut: "…",
  briefingWorking: "You are working on a request in this conversation right now.",
};

export type VoicePrompts = typeof VOICE_PROMPTS;

export const UTTERANCE_BREAK = "\n\n";

export function spokenPrompt(words: string, remark: boolean): string {
  return remark ? VOICE_PROMPTS.remark + words : VOICE_PROMPTS.request + words + VOICE_PROMPTS.spokenNote;
}
