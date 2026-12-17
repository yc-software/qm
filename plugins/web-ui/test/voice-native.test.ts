import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";
import { IOS_BUNDLES, iosBundle } from "../scripts/ios-bundles.ts";

test("the iOS app ships the current shared voice bridge, and it runs without browser globals", async () => {
  const code = await readFile(IOS_BUNDLES.voice.path, "utf8");
  assert.equal(code, await iosBundle("voice"), "run node plugins/web-ui/scripts/ios-bundles.ts");
  const context = createContext({ crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000000" } });
  runInContext(code, context);
  const actions = runInContext(
    `const bridge = voice.bridge();
     bridge.receive({ type: "session.input_transcript.delta", delta: "[breath] Check my mail", start_ms: 0, end_ms: 500 }, 0);
     JSON.stringify(bridge.receive({ type: "session.delegation.created", offset_ms: 500, delegation: { id: "d1" } }, 1));`,
    context,
  );
  assert.deepEqual(JSON.parse(actions), [{ kind: "submit", text: "[breath] Check my mail", delegation: "d1" }]);
});
