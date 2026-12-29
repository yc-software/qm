import { VOICE_PROMPTS } from "../../../chassis/src/voice-prompts.ts";
import { VoiceBridge, voiceBriefing } from "./bridge.ts";

Object.assign(globalThis, {
  voice: {
    prompts: VOICE_PROMPTS,
    bridge: () => new VoiceBridge(VOICE_PROMPTS),
    briefing: (messages: ReadonlyArray<{ user: boolean; text: string }>, working: boolean) =>
      voiceBriefing(VOICE_PROMPTS, messages, working),
  },
});
