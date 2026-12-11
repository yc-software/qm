import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";
import { VOICE_PROMPTS as P } from "../../chassis/src/voice-prompts.ts";
import { voiceRequest } from "../src/voice/bridge.ts";
import { IOS_VOICE_BUNDLE, iosVoiceBundle } from "../scripts/ios-voice.ts";

test("the iOS app ships the current shared voice bridge, and it runs without browser globals", async () => {
  const code = await readFile(IOS_VOICE_BUNDLE, "utf8");
  assert.equal(code, await iosVoiceBundle(), "run node plugins/web-ui/scripts/ios-voice.ts");
  const context = createContext({ crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000000" } });
  runInContext(code, context);
  const actions = runInContext(
    `const bridge = voice.bridge();
     bridge.receive({ type: "session.input_transcript.delta", delta: "[breath] Check my mail", start_ms: 0, end_ms: 500 }, 0);
     JSON.stringify(bridge.receive({ type: "session.delegation.created", offset_ms: 500, delegation: { id: "d1" } }, 1));`,
    context,
  );
  assert.deepEqual(JSON.parse(actions), [
    { kind: "submit", text: voiceRequest(P, "[breath] Check my mail"), words: "Check my mail", delegation: "d1" },
  ]);
});
