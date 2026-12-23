import { UTTERANCE_BREAK, VOICE_PROMPTS } from "../../../chassis/src/voice-prompts.ts";
import { joinSpeech, VoiceBridge, voiceBriefing } from "./bridge.ts";

Object.assign(globalThis, {
  voice: {
    prompts: VOICE_PROMPTS,
    utteranceBreak: UTTERANCE_BREAK,
    joinSpeech,
    bridge: () => new VoiceBridge(VOICE_PROMPTS),
    briefing: (messages: ReadonlyArray<{ user: boolean; text: string }>, working: boolean) =>
      voiceBriefing(VOICE_PROMPTS, messages, working),
  },
});
